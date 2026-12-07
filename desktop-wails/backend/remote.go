package backend

import (
	"encoding/json"
	"errors"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
)

var (
	remoteAliasPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$`)
	hostPattern        = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`)
	userPattern        = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]*$`)
	controlChars       = regexp.MustCompile(`[\x00\r\n]`)
)

// Remote is one optional SSH binding of a project: a ~/.ssh/config alias or a manual host.
type Remote struct {
	Kind         string
	Alias        string
	Host         string
	User         string
	Port         int
	IdentityFile string
	Directory    string
}

// Map keeps the key order of the Node build so project-remotes.json stays diff-friendly.
func (r Remote) Map() map[string]any {
	if r.Kind == "manual" {
		m := map[string]any{"kind": "manual", "host": r.Host, "user": r.User, "port": r.Port, "directory": r.Directory}
		if r.IdentityFile != "" {
			m["identityFile"] = r.IdentityFile
		}
		return m
	}
	return map[string]any{"kind": "alias", "alias": r.Alias, "directory": r.Directory}
}

func strField(m map[string]any, key string) string {
	s, _ := m[key].(string)
	return strings.TrimSpace(s)
}

// NormalizeRemote mirrors normalizeRemote in remote.mjs, including the error messages.
func NormalizeRemote(value any) (Remote, error) {
	m, ok := value.(map[string]any)
	if !ok || m == nil {
		return Remote{}, errors.New("远程连接配置无效。")
	}
	directory := strField(m, "directory")
	if !strings.HasPrefix(directory, "/") || controlChars.MatchString(directory) {
		return Remote{}, errors.New("远程目录必须是绝对路径，例如 /home/me/project。")
	}
	if m["kind"] == "manual" {
		host := strField(m, "host")
		if !hostPattern.MatchString(host) {
			return Remote{}, errors.New("远程主机名或 IP 无效。")
		}
		user := strField(m, "user")
		if user != "" && !userPattern.MatchString(user) {
			return Remote{}, errors.New("远程用户名无效。")
		}
		port := 22
		if raw, has := m["port"]; has && raw != nil && raw != "" {
			var f float64
			switch t := raw.(type) {
			case float64:
				f = t
			case json.Number:
				f, _ = t.Float64()
			case string:
				parsed, err := strconv.ParseFloat(strings.TrimSpace(t), 64)
				if err != nil {
					f = math.NaN()
				} else {
					f = parsed
				}
			default:
				f = math.NaN()
			}
			if math.IsNaN(f) || f != math.Trunc(f) || f < 1 || f > 65535 {
				return Remote{}, errors.New("远程端口无效。")
			}
			port = int(f)
		}
		identity := strField(m, "identityFile")
		if identity != "" && (!filepath.IsAbs(identity) || controlChars.MatchString(identity)) {
			return Remote{}, errors.New("私钥文件必须是本机绝对路径。")
		}
		return Remote{Kind: "manual", Host: host, User: user, Port: port, IdentityFile: identity, Directory: directory}, nil
	}
	alias := strField(m, "alias")
	if !remoteAliasPattern.MatchString(alias) {
		return Remote{}, errors.New("SSH 别名无效。只能使用字母、数字、点、下划线和连字符。")
	}
	return Remote{Kind: "alias", Alias: alias, Directory: directory}, nil
}

func RemoteTarget(r Remote) string {
	if r.Kind == "manual" {
		if r.User != "" {
			return r.User + "@" + r.Host
		}
		return r.Host
	}
	return r.Alias
}

func RemoteLabel(r Remote) string {
	if r.Kind == "manual" {
		label := RemoteTarget(r)
		if r.Port != 0 && r.Port != 22 {
			label += ":" + strconv.Itoa(r.Port)
		}
		return label
	}
	return r.Alias
}

// ShellQuote wraps a value in single quotes for a POSIX shell.
func ShellQuote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", `'\''`) + "'"
}

// ProjectRemotes owns project-remotes.json, keyed by the canonical local project path.
type ProjectRemotes struct {
	store *Store
	mu    sync.Mutex
}

func NewProjectRemotes(s *Store) *ProjectRemotes { return &ProjectRemotes{store: s} }

func (p *ProjectRemotes) read() map[string]any {
	data, err := os.ReadFile(p.store.File("project-remotes.json"))
	if err != nil {
		return map[string]any{}
	}
	var v map[string]any
	if decodeJSON(data, &v) != nil || v == nil {
		return map[string]any{}
	}
	return v
}

// Get returns the binding of a canonical project path, or false when it has none or it is invalid.
func (p *ProjectRemotes) Get(project string) (Remote, bool) {
	value, ok := p.read()[project]
	if !ok {
		return Remote{}, false
	}
	remote, err := NormalizeRemote(value)
	return remote, err == nil
}

func (p *ProjectRemotes) write(m map[string]any) error {
	data, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	return WriteFileAtomic(p.store.File("project-remotes.json"), data, 0o644)
}

func (p *ProjectRemotes) Set(project string, remote Remote) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	m := p.read()
	m[project] = remote.Map()
	return p.write(m)
}

func (p *ProjectRemotes) Remove(project string) (bool, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	m := p.read()
	if _, ok := m[project]; !ok {
		return false, nil
	}
	delete(m, project)
	return true, p.write(m)
}

// ProjectAgentContext is the system text that tells an agent about the project's remote binding.
// It must match the Node build word for word: Codex hashes it to decide when to re-inject it.
func (p *ProjectRemotes) ProjectAgentContext(project string) string {
	root, err := ResolveProject(project)
	if err != nil {
		return ""
	}
	remote, ok := p.Get(root)
	if !ok {
		return ""
	}
	ssh := []string{"ssh", "-T"}
	if remote.Kind == "manual" {
		if remote.Port != 0 && remote.Port != 22 {
			ssh = append(ssh, "-p", strconv.Itoa(remote.Port))
		}
		if remote.IdentityFile != "" {
			ssh = append(ssh, "-i", ShellQuote(remote.IdentityFile))
		}
	}
	ssh = append(ssh, ShellQuote(RemoteTarget(remote)))
	cd := "cd -- " + ShellQuote(remote.Directory)
	return strings.Join([]string{
		"## Remote project binding",
		"",
		"The user configured this remote binding in the app for this project. It is authoritative for every conversation in this project. If an earlier message in this conversation mentions a different remote binding, this one replaces it.",
		"",
		"This project has two working copies:",
		"- Local (where you run): " + root,
		"- Remote over SSH: " + RemoteLabel(remote) + ":" + remote.Directory,
		"",
		"When the user asks about or edits this project, operate on the remote working copy through SSH. Do not start another agent, Node process, or Claude/Codex CLI on the remote host.",
		"Run commands like:",
		"  " + strings.Join(ssh, " ") + " " + ShellQuote(cd+" && <command>"),
		"Run git in the remote directory as well (for example `git -C` inside the remote shell). The local copy is still available when the user explicitly asks for it.",
	}, "\n")
}

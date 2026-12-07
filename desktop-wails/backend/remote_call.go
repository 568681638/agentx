package backend

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
)

var sshProfileID = regexp.MustCompile(`(?i)^[a-f0-9-]{36}$`)

// ---- SSH profiles ----

func (a *App) sshProfiles() []map[string]any {
	data, err := os.ReadFile(a.Store.File("ssh-profiles.json"))
	if err != nil {
		return nil
	}
	var v struct {
		Profiles []any `json:"profiles"`
	}
	if decodeJSON(data, &v) != nil {
		return nil
	}
	out := []map[string]any{}
	for _, raw := range v.Profiles {
		if m, ok := raw.(map[string]any); ok {
			out = append(out, m)
		}
	}
	return out
}

func (a *App) writeSSHProfiles(profiles []map[string]any) error {
	list := []any{}
	for _, p := range profiles {
		list = append(list, p)
	}
	data, err := json.MarshalIndent(map[string]any{"profiles": list}, "", "  ")
	if err != nil {
		return err
	}
	return WriteFileAtomic(a.Store.File("ssh-profiles.json"), data, 0o644)
}

// NormalizeSSHProfile validates a saved connection; it has no directory, so a root is substituted.
func NormalizeSSHProfile(value map[string]any) (map[string]any, error) {
	name := strField(value, "name")
	if name == "" || jsLen(name) > 64 || controlChars.MatchString(name) {
		return nil, errors.New("请填写配置名称（不超过 64 个字符）。")
	}
	withRoot := map[string]any{}
	for k, v := range value {
		withRoot[k] = v
	}
	withRoot["directory"] = "/"
	// Profiles saved by this app always describe a host directly; an alias would depend on
	// the system ~/.ssh/config, which this app deliberately does not use.
	if strField(withRoot, "kind") != "manual" && strField(withRoot, "host") != "" {
		withRoot["kind"] = "manual"
	}
	remote, err := NormalizeRemote(withRoot)
	if err != nil {
		return nil, err
	}
	id, _ := value["id"].(string)
	if !sshProfileID.MatchString(id) {
		id = randomUUID()
	}
	out := map[string]any{"id": id, "name": name}
	for k, v := range remote.Map() {
		if k != "directory" {
			out[k] = v
		}
	}
	return out, nil
}

func sshProfileKey(p map[string]any) string {
	if argStr(p, "kind") == "alias" {
		return "alias:" + argStr(p, "alias")
	}
	port := 22
	if f, ok := p["port"].(float64); ok && f != 0 {
		port = int(f)
	}
	return strings.Join([]string{"manual", argStr(p, "user"), argStr(p, "host"), itoa(port), argStr(p, "identityFile")}, ":")
}

// parseSSHCommand accepts a pasted `ssh user@host -p 2222` and extracts only connection fields.
func parseSSHCommand(value string) (map[string]any, error) {
	text := strings.TrimSpace(value)
	if text == "" {
		return nil, errors.New("请粘贴一条 SSH 命令。")
	}
	tokens := sshCommandTokens(text)
	if len(tokens) == 0 {
		return nil, errors.New("请粘贴一条 SSH 命令。")
	}
	if strings.EqualFold(tokens[0], "ssh") {
		tokens = tokens[1:]
	}
	if len(tokens) == 0 {
		return nil, errors.New("SSH 命令里缺少主机。")
	}
	user, host, identity := "", "", ""
	port := 22
	portSet := false
	takesValue := map[string]bool{"-b": true, "-c": true, "-D": true, "-E": true, "-e": true, "-F": true, "-I": true, "-J": true, "-L": true, "-m": true, "-O": true, "-o": true, "-Q": true, "-R": true, "-S": true, "-W": true, "-w": true}
	for i := 0; i < len(tokens); i++ {
		token := tokens[i]
		if token == "--" {
			rest := []string{}
			for _, item := range tokens[i+1:] {
				if !strings.HasPrefix(item, "-") {
					rest = append(rest, item)
				}
			}
			if len(rest) != 1 {
				return nil, errors.New("SSH 命令里只能包含一个主机。")
			}
			host = rest[0]
			break
		}
		next := func() string {
			if i+1 < len(tokens) {
				i++
				return tokens[i]
			}
			return ""
		}
		switch {
		case token == "-p":
			v := next()
			port = 0
			for _, c := range v {
				if c < '0' || c > '9' {
					port = 22
					break
				}
				port = port*10 + int(c-'0')
			}
			portSet = true
			continue
		case token == "-l":
			user = next()
			continue
		case token == "-i":
			identity = next()
			continue
		case strings.HasPrefix(token, "-p") && len(token) > 2:
			port = 0
			for _, c := range token[2:] {
				if c < '0' || c > '9' {
					break
				}
				port = port*10 + int(c-'0')
			}
			portSet = true
			continue
		case strings.HasPrefix(token, "-l") && len(token) > 2:
			user = token[2:]
			continue
		case strings.HasPrefix(token, "-i") && len(token) > 2:
			identity = token[2:]
			continue
		case takesValue[token]:
			next()
			continue
		case strings.HasPrefix(token, "-"):
			continue
		}
		if host != "" {
			return nil, errors.New("SSH 命令里只能包含一个主机。")
		}
		host = token
	}
	if host == "" {
		return nil, errors.New("SSH 命令里缺少主机。")
	}
	if at := strings.LastIndexByte(host, '@'); at > 0 {
		user, host = host[:at], host[at+1:]
	}
	if strings.HasPrefix(identity, "~/") {
		home, _ := os.UserHomeDir()
		identity = filepath.Join(home, identity[2:])
	}
	out := map[string]any{"kind": "manual", "host": host}
	if user != "" {
		out["user"] = user
	}
	if portSet && port != 22 {
		out["port"] = port
	}
	if identity != "" {
		out["identityFile"] = identity
	}
	return out, nil
}

func sshCommandTokens(text string) []string {
	tokens := []string{}
	token := strings.Builder{}
	quote := byte(0)
	for i := 0; i < len(text); i++ {
		c := text[i]
		switch {
		case quote != 0 && c == quote:
			quote = 0
		case quote != 0 && c == '\\' && i+1 < len(text) && (text[i+1] == quote || text[i+1] == '\\'):
			if text[i+1] == '\\' && quote == 0 {
				token.WriteByte(c)
				continue
			}
			i++
			token.WriteByte(text[i])
		case quote != 0:
			token.WriteByte(c)
		case c == '"' || c == '\'':
			quote = c
		case c == ' ' || c == '\t':
			if token.Len() > 0 {
				tokens = append(tokens, token.String())
				token.Reset()
			}
		case c == '\\' && i+1 < len(text):
			i++
			token.WriteByte(text[i])
		default:
			token.WriteByte(c)
		}
	}
	if token.Len() > 0 {
		tokens = append(tokens, token.String())
	}
	return tokens
}

// readSSHConfigHosts offers hosts from ~/.ssh/config as suggestions.
func readSSHConfigHosts() []map[string]any {
	home, _ := os.UserHomeDir()
	data, err := os.ReadFile(filepath.Join(home, ".ssh", "config"))
	if err != nil {
		return []map[string]any{}
	}
	type block struct {
		names  []string
		values map[string]string
	}
	blocks := []block{}
	current := &block{values: map[string]string{}}
	started := false
	finish := func() {
		if started && len(current.names) > 0 {
			blocks = append(blocks, *current)
		}
	}
	keyValue := regexp.MustCompile(`^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.*)$`)
	for _, rawLine := range strings.Split(strings.ReplaceAll(string(data), "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(stripComment(rawLine))
		if line == "" {
			continue
		}
		m := keyValue.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		key := strings.ToLower(m[1])
		value := strings.TrimSpace(m[2])
		if key == "host" {
			finish()
			current = &block{values: map[string]string{}}
			for _, name := range strings.Fields(value) {
				current.names = append(current.names, name)
			}
			started = true
			continue
		}
		if started {
			if _, has := current.values[key]; !has {
				current.values[key] = value
			}
		}
	}
	finish()
	seen := map[string]bool{}
	out := []map[string]any{}
	for _, b := range blocks {
		for _, name := range b.names {
			if !remoteAliasPattern.MatchString(name) || seen[name] {
				continue
			}
			seen[name] = true
			port := 0
			for _, c := range b.values["port"] {
				if c < '0' || c > '9' {
					port = 0
					break
				}
				port = port*10 + int(c-'0')
			}
			hint := ""
			if u := b.values["user"]; u != "" {
				hint += u + "@"
			}
			hint += b.values["hostname"]
			if hint == "" {
				hint = name
			}
			if port > 0 && port != 22 {
				hint += ":" + itoa(port)
			}
			out = append(out, map[string]any{"id": "config:" + name, "name": name, "kind": "alias", "alias": name, "hint": hint, "source": "config"})
		}
	}
	return out
}

func stripComment(line string) string {
	if i := strings.IndexByte(line, '#'); i >= 0 {
		return line[:i]
	}
	return line
}

// listProfiles returns the connections saved in this app only. The app never reads or
// writes the system ~/.ssh/config, so everything the user sees here lives in AgentX's
// own data folder and travels with it.
func (a *App) listProfiles() (any, error) {
	saved := []map[string]any{}
	for _, raw := range a.sshProfiles() {
		if p, err := NormalizeSSHProfile(raw); err == nil {
			p["source"] = "app"
			saved = append(saved, p)
		}
	}
	return map[string]any{
		"profiles": saved,
		"store":    a.Store.File("ssh-profiles.json"),
	}, nil
}

func (a *App) saveProfile(value map[string]any) (any, error) {
	if value == nil {
		return nil, errors.New("SSH 配置无效。")
	}
	input := value
	if command, ok := value["command"].(string); ok && strings.TrimSpace(command) != "" {
		parsed, err := parseSSHCommand(command)
		if err != nil {
			return nil, err
		}
		if name, ok := value["name"].(string); ok {
			parsed["name"] = strings.TrimSpace(name)
		}
		input = parsed
	}
	if name := strField(input, "name"); name == "" {
		target := ""
		if argStr(input, "kind") == "alias" {
			target = argStr(input, "alias")
		} else {
			if u := strField(input, "user"); u != "" {
				target += u + "@"
			}
			target += strField(input, "host")
			if f, ok := input["port"].(float64); ok && f != 0 && f != 22 {
				target += ":" + itoa(int(f))
			}
		}
		if target == "" {
			target = "SSH"
		}
		input = copyMap(input)
		input["name"] = jsSlice(target, 64)
	}
	profile, err := NormalizeSSHProfile(input)
	if err != nil {
		return nil, err
	}
	profiles := []map[string]any{}
	for _, p := range a.sshProfiles() {
		profiles = append(profiles, p)
	}
	index := -1
	for i, item := range profiles {
		if argStr(item, "id") == argStr(profile, "id") || argStr(item, "name") == argStr(profile, "name") {
			index = i
			break
		}
	}
	if index >= 0 {
		if id := argStr(profiles[index], "id"); id != "" {
			profile["id"] = id
		}
		profiles[index] = profile
	} else {
		profiles = append(profiles, profile)
	}
	if err := a.writeSSHProfiles(profiles); err != nil {
		return nil, err
	}
	listed, _ := a.listProfiles()
	out := listed.(map[string]any)
	out["profile"] = profile
	return out, nil
}

func (a *App) deleteProfile(id string) (any, error) {
	if !sshProfileID.MatchString(id) {
		return nil, errors.New("只能删除应用里保存的 SSH 配置。")
	}
	kept := []map[string]any{}
	for _, p := range a.sshProfiles() {
		if argStr(p, "id") != id {
			kept = append(kept, p)
		}
	}
	removed := len(kept) != len(a.sshProfiles())
	if removed {
		if err := a.writeSSHProfiles(kept); err != nil {
			return nil, err
		}
	}
	listed, _ := a.listProfiles()
	out := listed.(map[string]any)
	out["deleted"] = removed
	return out, nil
}

func copyMap(m map[string]any) map[string]any {
	out := make(map[string]any, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

// ---- project remote bindings ----

func (a *App) getProjectRemote(args map[string]any) (any, error) {
	root, err := ResolveProject(argStr(args, "project"))
	if err != nil {
		return nil, err
	}
	remote, ok := a.Remotes.Get(root)
	if !ok {
		return map[string]any{"project": root, "remote": nil, "label": nil}, nil
	}
	return map[string]any{"project": root, "remote": remote.Map(), "label": RemoteLabel(remote)}, nil
}

func (a *App) setProjectRemote(args map[string]any) (any, error) {
	root, err := ResolveProject(argStr(args, "project"))
	if err != nil {
		return nil, err
	}
	remote, err := NormalizeRemote(args["remote"])
	if err != nil {
		return nil, err
	}
	if err := a.Remotes.Set(root, remote); err != nil {
		return nil, err
	}
	return map[string]any{"project": root, "remote": remote.Map(), "label": RemoteLabel(remote)}, nil
}

func (a *App) removeProjectRemote(args map[string]any) (any, error) {
	root, err := ResolveProject(argStr(args, "project"))
	if err != nil {
		return nil, err
	}
	removed, err := a.Remotes.Remove(root)
	if err != nil {
		return nil, err
	}
	return map[string]any{"removed": removed}, nil
}

func (a *App) testProjectRemote(args map[string]any) (any, error) {
	remote, err := NormalizeRemote(args["remote"])
	if err != nil {
		return nil, err
	}
	return TestRemote(remote)
}

// ---- remote file operations used by the page ----

func (a *App) remoteFor(project string) (Remote, error) {
	root, err := ResolveProject(project)
	if err != nil {
		return Remote{}, err
	}
	remote, ok := a.Remotes.Get(root)
	if !ok {
		return Remote{}, errors.New("这个项目还没有绑定远程目录。")
	}
	return remote, nil
}

// remoteRelative validates a page-supplied POSIX path and keeps it inside the bound directory.
func remoteRelative(value string, allowRoot bool) (string, error) {
	text := strings.ReplaceAll(strings.TrimSpace(value), `\`, "/")
	name := strings.TrimLeft(text, "/")
	for strings.Contains(name, "//") {
		name = strings.ReplaceAll(name, "//", "/")
	}
	if name == "" {
		if allowRoot {
			return "", nil
		}
		return "", errors.New("请选择项目里的文件。")
	}
	if controlChars.MatchString(name) {
		return "", errors.New("路径超出项目范围。")
	}
	for _, part := range strings.Split(name, "/") {
		if part == ".." || strings.EqualFold(part, ".git") {
			return "", errors.New("路径超出项目范围。")
		}
	}
	return name, nil
}

func (a *App) listDirRemote(args map[string]any) (any, error) {
	remote, err := a.remoteFor(argStr(args, "project"))
	if err != nil {
		return nil, err
	}
	name, err := remoteRelative(argStr(args, "path"), true)
	if err != nil {
		return nil, err
	}
	root, entries, truncated, err := ListRemote(remote, name)
	if err != nil {
		return nil, err
	}
	type item struct {
		name, path string
		dir        bool
	}
	list := []item{}
	for _, e := range entries {
		n, _ := e["name"].(string)
		dir, _ := e["dir"].(bool)
		if skipDirs[n] || hiddenName(n) {
			continue
		}
		child := n
		if name != "" {
			child = name + "/" + n
		}
		if dir {
			list = append(list, item{n, child + "/", true})
		} else {
			list = append(list, item{n, child, false})
		}
	}
	sort.SliceStable(list, func(i, j int) bool {
		if list[i].dir != list[j].dir {
			return list[i].dir
		}
		return naturalLess(list[i].name, list[j].name)
	})
	out := []any{}
	for i, f := range list {
		if i == 2000 {
			break
		}
		out = append(out, map[string]any{"name": f.name, "path": f.path, "dir": f.dir})
	}
	return map[string]any{"root": root, "path": name, "entries": out, "truncated": truncated || len(list) > 2000, "remote": true}, nil
}

func (a *App) readProjectFileRemote(args map[string]any) (any, error) {
	remote, err := a.remoteFor(argStr(args, "project"))
	if err != nil {
		return nil, err
	}
	name, err := remoteRelative(argStr(args, "path"), false)
	if err != nil {
		return nil, err
	}
	limit := 2_000_000
	b64, media := args["base64"] == true, args["media"] == true
	if media {
		limit = 20_000_000
	} else if b64 {
		limit = 5_000_000
	}
	buf, size, err := ReadRemote(remote, name, limit)
	if err != nil {
		var re *remoteError
		if errors.As(err, &re) && re.code == 93 {
			hint := "暂不支持预览。"
			if b64 {
				hint = "请改用 @ 引用。"
			}
			return nil, errors.New("文件超过 " + itoa(limit/1_000_000) + " MB，" + hint)
		}
		return nil, err
	}
	if b64 || media {
		return map[string]any{"path": name, "size": size, "data": encodeBase64(buf)}, nil
	}
	for _, c := range buf[:min(8000, len(buf))] {
		if c == 0 {
			return map[string]any{"path": name, "size": size, "binary": true}, nil
		}
	}
	bom := len(buf) >= 3 && buf[0] == 0xEF && buf[1] == 0xBB && buf[2] == 0xBF
	body := buf
	if bom {
		body = buf[3:]
	}
	eol := "lf"
	if strings.Contains(string(body[:min(200000, len(body))]), "\r\n") {
		eol = "crlf"
	}
	text := string(body)
	clipped := jsLen(text) > 400000
	if clipped {
		text = jsSlice(text, 400000)
	}
	return map[string]any{"path": name, "size": size, "text": text, "clipped": clipped, "editable": !clipped,
		"hash": hashHex(buf), "bom": bom, "eol": eol, "remote": true}, nil
}

func (a *App) writeProjectFileRemote(args map[string]any) (any, error) {
	remote, err := a.remoteFor(argStr(args, "project"))
	if err != nil {
		return nil, err
	}
	name, err := remoteRelative(argStr(args, "path"), false)
	if err != nil {
		return nil, err
	}
	buf := encodeEditedText(argStr(args, "text"), argStr(args, "eol"), args["bom"] == true)
	if len(buf) > 5_000_000 {
		return nil, errors.New("文件超过 5 MB，暂不支持保存。")
	}
	force := args["force"] == true
	hash, hasHash := args["hash"].(string)
	if !force && !hasHash {
		return nil, errors.New("缺少文件校验值，请重新读取文件。")
	}
	exists, current, err := HashRemote(remote, name)
	if err != nil {
		return nil, err
	}
	if !exists {
		return map[string]any{"saved": false, "missing": true}, nil
	}
	if !force && current != hash {
		return map[string]any{"saved": false, "conflict": true, "hash": current}, nil
	}
	if err := WriteRemote(remote, name, buf); err != nil {
		return nil, err
	}
	return map[string]any{"saved": true, "path": name, "size": len(buf), "hash": hashHex(buf), "remote": true}, nil
}

var _ = sync.Mutex{}

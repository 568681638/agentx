package backend

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"io"
	"os/exec"
	"regexp"
	"strings"
	"sync"
	"time"
)

// remoteError carries the remote exit code and stdout, which the untracked-file diff needs.
type remoteError struct {
	msg    string
	code   int
	stdout []byte
}

func (e *remoteError) Error() string { return e.msg }

const channelIdle = 10 * time.Minute

type remoteChannel struct {
	key    string
	remote Remote
	cmd    *exec.Cmd
	stdin  io.WriteCloser

	runMu sync.Mutex // one command at a time

	mu      sync.Mutex
	cond    *sync.Cond
	pending []byte
	dead    bool
	spawn   error
	stderr  []byte

	idleMu sync.Mutex
	idle   *time.Timer
}

var (
	channelsMu sync.Mutex
	channels   = map[string]*remoteChannel{}
)

func channelKey(r Remote) string {
	return strings.Join([]string{r.Kind, RemoteTarget(r), itoa(r.Port), r.IdentityFile}, "\x00")
}

// SSHArgs is the non-tty form used for the script channel.
func SSHArgs(r Remote) []string {
	args := []string{"-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
		"-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3"}
	if r.Kind == "manual" {
		if r.Port != 0 && r.Port != 22 {
			args = append(args, "-p", itoa(r.Port))
		}
		if r.IdentityFile != "" {
			args = append(args, "-i", r.IdentityFile)
		}
	}
	return append(args, RemoteTarget(r))
}

func channelFor(r Remote) (*remoteChannel, error) {
	key := channelKey(r)
	channelsMu.Lock()
	defer channelsMu.Unlock()
	if c, ok := channels[key]; ok && !c.dead {
		return c, nil
	}
	c := &remoteChannel{key: key, remote: r}
	c.cond = sync.NewCond(&c.mu)
	if err := c.start(); err != nil {
		return nil, err
	}
	channels[key] = c
	return c, nil
}

func (c *remoteChannel) start() error {
	cmd := exec.Command(sshExecutable(), append(SSHArgs(c.remote), "bash", "-s")...)
	hideWindow(cmd)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return errors.New("未找到 ssh 命令，请先安装 OpenSSH。")
	}
	c.cmd = cmd
	c.stdin = stdin
	go func() {
		buf := make([]byte, 32*1024)
		for {
			n, err := stdout.Read(buf)
			if n > 0 {
				c.mu.Lock()
				c.pending = append(c.pending, buf[:n]...)
				c.cond.Broadcast()
				c.mu.Unlock()
			}
			if err != nil {
				c.fail(nil)
				return
			}
		}
	}()
	go func() {
		buf := make([]byte, 8192)
		for {
			n, err := stderr.Read(buf)
			if n > 0 {
				c.mu.Lock()
				c.stderr = append(c.stderr, buf[:n]...)
				if len(c.stderr) > 65536 {
					c.stderr = c.stderr[len(c.stderr)-65536:]
				}
				c.mu.Unlock()
			}
			if err != nil {
				return
			}
		}
	}()
	go func() {
		err := cmd.Wait()
		code := 0
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			code = exit.ExitCode()
		}
		c.mu.Lock()
		message := strings.TrimSpace(string(c.stderr))
		c.mu.Unlock()
		if message == "" {
			message = "远程连接已关闭（退出码 " + itoa(code) + "）。"
		}
		c.fail(errors.New(message))
	}()
	return nil
}

// fail marks the channel dead and wakes whoever is waiting on it.
func (c *remoteChannel) fail(err error) {
	c.mu.Lock()
	if c.dead {
		c.mu.Unlock()
		return
	}
	c.dead = true
	if c.spawn == nil && err != nil {
		c.spawn = err
	}
	c.cond.Broadcast()
	c.mu.Unlock()
	c.close()
}

func (c *remoteChannel) close() {
	channelsMu.Lock()
	if channels[c.key] == c {
		delete(channels, c.key)
	}
	channelsMu.Unlock()
	c.idleMu.Lock()
	if c.idle != nil {
		c.idle.Stop()
	}
	c.idleMu.Unlock()
	if c.stdin != nil {
		_ = c.stdin.Close()
	}
	if c.cmd != nil && c.cmd.Process != nil {
		_ = c.cmd.Process.Kill()
	}
}

func (c *remoteChannel) scheduleIdle() {
	c.idleMu.Lock()
	defer c.idleMu.Unlock()
	if c.idle != nil {
		c.idle.Stop()
	}
	c.idle = time.AfterFunc(channelIdle, c.close)
}

// frame wraps a script so its stdout, stderr and exit code arrive tagged with a one-off token.
func (c *remoteChannel) frame(token, script string) string {
	quote := ShellQuote(c.remote.Directory)
	return "__cc_err_file=$(mktemp 2>/dev/null || printf \"/tmp/.cc-err-%s\" \"$$-$RANDOM\")\n" +
		"(\n" +
		"export LANG=C LC_ALL=C\n" +
		"exec 2>\"$__cc_err_file\"\n" +
		"cd -- " + quote + " || { printf \"远程目录不存在或无法进入。\\n\" >&2; exit 90; }\n" +
		script + "\n" +
		")\n" +
		"__cc_status=$?\n" +
		"if [ -s \"$__cc_err_file\" ]; then printf \"\\036" + token + ":E\\036\"; cat -- \"$__cc_err_file\"; printf \"\\036\\n\"; fi\n" +
		"rm -f -- \"$__cc_err_file\" 2>/dev/null\n" +
		"printf \"\\036" + token + ":%d\\036\\n\" \"$__cc_status\"\n"
}

func (c *remoteChannel) run(script string, timeout time.Duration, maxBuffer int) ([]byte, string, int, error) {
	c.runMu.Lock()
	defer c.runMu.Unlock()
	c.mu.Lock()
	if c.spawn != nil {
		err := c.spawn
		c.mu.Unlock()
		return nil, "", 0, err
	}
	if c.dead {
		c.mu.Unlock()
		return nil, "", 0, errors.New("远程连接已关闭。")
	}
	c.pending = nil
	c.stderr = nil
	c.mu.Unlock()
	c.idleMu.Lock()
	if c.idle != nil {
		c.idle.Stop()
	}
	c.idleMu.Unlock()

	token := randomToken(8)
	frame := c.frame(token, script)
	if _, err := io.WriteString(c.stdin, frame); err != nil {
		c.close()
		return nil, "", 0, errors.New("远程连接已断开。")
	}

	deadline := time.Now().Add(timeout)
	marker := []byte("\x1e" + token + ":")
	for {
		c.mu.Lock()
		idx := bytes.LastIndex(c.pending, marker)
		if idx >= 0 {
			rest := c.pending[idx+len(marker):]
			if end := bytes.IndexByte(rest, 0x1e); end >= 0 {
				kind := string(rest[:end])
				if ok, _ := regexp.MatchString(`^\d+$`, kind); ok {
					out := append([]byte{}, c.pending[:idx]...)
					c.pending = c.pending[end+1:]
					if len(c.pending) > 0 && c.pending[0] == '\n' {
						c.pending = c.pending[1:]
					}
					c.mu.Unlock()
					c.scheduleIdle()
					code := 0
					for _, b := range []byte(kind) {
						code = code*10 + int(b-'0')
					}
					var stderr []byte
					errMarker := []byte("\x1e" + token + ":E\x1e")
					if at := bytes.LastIndex(out, errMarker); at >= 0 {
						if end2 := bytes.IndexByte(out[at+len(errMarker):], 0x1e); end2 >= 0 {
							stderr = out[at+len(errMarker) : at+len(errMarker)+end2]
							out = out[:at]
						}
					}
					if code != 0 {
						message := strings.TrimSpace(string(stderr))
						if message == "" {
							message = "远程命令执行失败（退出码 " + itoa(code) + "）。"
						}
						return nil, strings.TrimSpace(string(stderr)), code, &remoteError{msg: message, code: code, stdout: out}
					}
					return out, strings.TrimSpace(string(stderr)), code, nil
				}
			}
		}
		if len(c.pending) > maxBuffer+65536 {
			c.mu.Unlock()
			c.close()
			return nil, "", 0, errors.New("远程返回的内容过大。")
		}
		if c.dead {
			err := c.spawn
			c.mu.Unlock()
			if err == nil {
				err = errors.New("远程连接已关闭。")
			}
			return nil, "", 0, err
		}
		if time.Now().After(deadline) {
			c.mu.Unlock()
			c.close()
			return nil, "", 0, errors.New("远程操作超时，请检查网络或远程主机。")
		}
		// Wait briefly for more output, then re-check the marker.
		c.mu.Unlock()
		time.Sleep(5 * time.Millisecond)
	}
}

func randomToken(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hexOf(b)
}

func hexOf(b []byte) string {
	const digits = "0123456789abcdef"
	out := make([]byte, len(b)*2)
	for i, v := range b {
		out[i*2] = digits[v>>4]
		out[i*2+1] = digits[v&0x0f]
	}
	return string(out)
}

// runRemote executes a POSIX shell script over SSH from the bound directory.
func runRemote(r Remote, script string, timeout time.Duration, maxBuffer int) ([]byte, string, int, error) {
	c, err := channelFor(r)
	if err != nil {
		return nil, "", 0, err
	}
	return c.run(script, timeout, maxBuffer)
}

func closeRemoteChannels() {
	channelsMu.Lock()
	all := make([]*remoteChannel, 0, len(channels))
	for _, c := range channels {
		all = append(all, c)
	}
	channels = map[string]*remoteChannel{}
	channelsMu.Unlock()
	for _, c := range all {
		c.close()
	}
}

// TestRemote checks the connection and returns the directory the shell lands in.
func TestRemote(r Remote) (map[string]any, error) {
	out, _, _, err := runRemote(r, "printf \"OK\\n\"; pwd -P", 15*time.Second, 8_000_000)
	if err != nil {
		return nil, err
	}
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	if len(lines) == 0 || strings.TrimSpace(lines[0]) != "OK" {
		return nil, errors.New("远程主机没有按预期返回结果。")
	}
	dir := strings.Join(lines[1:], "\n")
	if dir == "" {
		dir = r.Directory
	}
	return map[string]any{"remote": r.Map(), "label": RemoteLabel(r), "directory": dir}, nil
}

// ---- remote file system: everything runs through bash over ssh ----

func enterScript(p string) string {
	if p == "" {
		return ""
	}
	return "cd -- " + ShellQuote(p) + " || { printf \"远程子目录不存在或无法进入。\\n\" >&2; exit 90; }\n"
}

const hardlinkScript = "n=$(stat -c %h -- \"$f\" 2>/dev/null || stat -f %l -- \"$f\" 2>/dev/null || echo 1)\n"

func ListRemote(r Remote, p string) (string, []map[string]any, bool, error) {
	script := enterScript(p) +
		"printf \"ROOT\\t%s\\0\" \"$PWD\"\n" +
		"shopt -s nullglob dotglob\n" +
		"i=0\n" +
		"for f in ./*; do\n" +
		"  if [ -L \"$f\" ]; then continue; fi\n" +
		"  if [ -d \"$f\" ]; then t=d; elif [ -f \"$f\" ]; then t=f; else continue; fi\n" +
		"  i=$((i+1))\n" +
		"  if [ \"$i\" -gt 2001 ]; then printf \"TRUNC\\0\"; break; fi\n" +
		"  printf \"%s\\t%s\\0\" \"$t\" \"${f#./}\"\n" +
		"done\n"
	out, _, _, err := runRemote(r, script, 20*time.Second, 8_000_000)
	if err != nil {
		return "", nil, false, err
	}
	root := ""
	entries := []map[string]any{}
	for _, part := range strings.Split(string(out), "\x00") {
		if part == "" {
			continue
		}
		tab := strings.IndexByte(part, '\t')
		kind, value := part, ""
		if tab >= 0 {
			kind, value = part[:tab], part[tab+1:]
		}
		switch kind {
		case "ROOT":
			root = value
		case "TRUNC":
		case "d", "f":
			entries = append(entries, map[string]any{"name": value, "dir": kind == "d"})
		}
	}
	truncated := len(entries) > 2000
	if truncated {
		entries = entries[:2000]
	}
	return root, entries, truncated, nil
}

func ReadRemote(r Remote, p string, limit int) ([]byte, int, error) {
	script := "f=" + ShellQuote(p) + "\n" +
		"if [ -L \"$f\" ]; then printf \"文件是符号链接，已拒绝读取。\\n\" >&2; exit 91; fi\n" +
		"if [ ! -e \"$f\" ]; then printf \"文件不存在。\\n\" >&2; exit 92; fi\n" +
		"if [ ! -f \"$f\" ]; then printf \"这不是普通文件。\\n\" >&2; exit 92; fi\n" +
		hardlinkScript +
		"[ \"$n\" = 1 ] || { printf \"文件存在硬链接，已拒绝读取。\\n\" >&2; exit 94; }\n" +
		"size=$(wc -c < \"$f\")\n" +
		"printf \"SIZE\\t%s\\n\" \"$size\"\n" +
		"[ \"$size\" -le " + itoa(limit) + " ] || { printf \"TOOBIG\\n\" >&2; exit 93; }\n" +
		"printf \"DATA\\n\"\n" +
		"base64 < \"$f\"\n"
	out, _, _, err := runRemote(r, script, 30*time.Second, max(8_000_000, limit*2))
	if err != nil {
		return nil, 0, err
	}
	text := string(out)
	lineEnd := strings.IndexByte(text, '\n')
	if lineEnd < 0 || !strings.HasPrefix(text[:lineEnd], "SIZE\t") {
		return nil, 0, errors.New("远程主机返回的文件内容无效。")
	}
	size := 0
	for _, b := range []byte(strings.TrimPrefix(text[:lineEnd], "SIZE\t")) {
		if b < '0' || b > '9' {
			break
		}
		size = size*10 + int(b-'0')
	}
	dataAt := strings.Index(text[lineEnd+1:], "DATA\n")
	if dataAt < 0 {
		return nil, 0, errors.New("远程主机返回的文件内容无效。")
	}
	encoded := strings.Join(strings.Fields(text[lineEnd+1+dataAt+5:]), "")
	buf, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return nil, 0, errors.New("远程主机返回的文件内容无效。")
	}
	return buf, size, nil
}

func HashRemote(r Remote, p string) (bool, string, error) {
	script := "f=" + ShellQuote(p) + "\n" +
		"if [ -L \"$f\" ]; then printf \"LINK\\n\" >&2; exit 91; fi\n" +
		"if [ ! -e \"$f\" ]; then printf \"MISSING\\n\"; exit 0; fi\n" +
		"if [ ! -f \"$f\" ]; then printf \"NOTFILE\\n\" >&2; exit 92; fi\n" +
		hardlinkScript +
		"[ \"$n\" = 1 ] || { printf \"HARDLINK\\n\" >&2; exit 94; }\n" +
		"if command -v sha256sum >/dev/null 2>&1; then h=$(sha256sum -- \"$f\" | cut -d\" \" -f1)\n" +
		"elif command -v shasum >/dev/null 2>&1; then h=$(shasum -a 256 -- \"$f\" | cut -d\" \" -f1)\n" +
		"else printf \"远程主机缺少 sha256sum。\\n\" >&2; exit 95; fi\n" +
		"printf \"HASH\\t%s\\n\" \"$h\"\n"
	out, _, _, err := runRemote(r, script, 30*time.Second, 8_000_000)
	if err != nil {
		return false, "", err
	}
	value := strings.TrimSpace(string(out))
	if value == "MISSING" {
		return false, "", nil
	}
	if !strings.HasPrefix(value, "HASH\t") {
		return false, "", errors.New("远程主机没有返回文件校验值。")
	}
	return true, value[5:], nil
}

func CreateRemoteFile(r Remote, p string) error {
	_, _, _, err := runRemote(r, "f="+ShellQuote(p)+"\n"+
		"p=$(dirname -- \"$f\")\n"+
		"[ -d \"$p\" ] || { printf \"上级文件夹不存在。\\n\" >&2; exit 97; }\n"+
		"if [ -e \"$f\" ] || [ -L \"$f\" ]; then printf \"已存在同名文件或文件夹。\\n\" >&2; exit 96; fi\n"+
		"(set -C; : > \"$f\") || { printf \"创建文件失败。\\n\" >&2; exit 98; }\n"+
		"printf \"OK\\n\"\n", 20*time.Second, 8_000_000)
	return err
}

func CreateRemoteDir(r Remote, p string) error {
	_, _, _, err := runRemote(r, "f="+ShellQuote(p)+"\n"+
		"p=$(dirname -- \"$f\")\n"+
		"[ -d \"$p\" ] || { printf \"上级文件夹不存在。\\n\" >&2; exit 97; }\n"+
		"if [ -e \"$f\" ] || [ -L \"$f\" ]; then printf \"已存在同名文件或文件夹。\\n\" >&2; exit 96; fi\n"+
		"mkdir -- \"$f\" || { printf \"创建文件夹失败。\\n\" >&2; exit 98; }\n"+
		"printf \"OK\\n\"\n", 20*time.Second, 8_000_000)
	return err
}

func RemoveRemotePath(r Remote, p string) error {
	_, _, _, err := runRemote(r, "f="+ShellQuote(p)+"\n"+
		"if [ -L \"$f\" ]; then printf \"无法删除符号链接。\\n\" >&2; exit 94; fi\n"+
		"if [ ! -e \"$f\" ]; then printf \"文件或文件夹不存在。\\n\" >&2; exit 92; fi\n"+
		"rm -rf -- \"$f\" || { printf \"删除失败。\\n\" >&2; exit 98; }\n"+
		"printf \"OK\\n\"\n", 30*time.Second, 8_000_000)
	return err
}

func RenameRemotePath(r Remote, from, to string) error {
	_, _, _, err := runRemote(r, "src="+ShellQuote(from)+"\n"+
		"dst="+ShellQuote(to)+"\n"+
		"if [ -L \"$src\" ]; then printf \"无法重命名符号链接。\\n\" >&2; exit 94; fi\n"+
		"[ -e \"$src\" ] || { printf \"文件或文件夹不存在。\\n\" >&2; exit 92; }\n"+
		"if [ -e \"$dst\" ] || [ -L \"$dst\" ]; then printf \"已存在同名文件或文件夹。\\n\" >&2; exit 96; fi\n"+
		"dp=$(dirname -- \"$dst\")\n"+
		"[ -d \"$dp\" ] || { printf \"上级文件夹不存在。\\n\" >&2; exit 97; }\n"+
		"case \"$dst\" in \"$src\"/*) printf \"不能移动到自己的子目录。\\n\" >&2; exit 99;; esac\n"+
		"mv -- \"$src\" \"$dst\" || { printf \"重命名失败。\\n\" >&2; exit 98; }\n"+
		"printf \"OK\\n\"\n", 30*time.Second, 8_000_000)
	return err
}

func WriteRemote(r Remote, p string, data []byte) error {
	encoded := base64.StdEncoding.EncodeToString(data)
	suffix := randomToken(4)
	check := ""
	if len(data) > 0 {
		check = "[ -s \"$tmp\" ] || { printf \"base64 解码失败。\\n\" >&2; exit 98; }\n"
	}
	script := "f=" + ShellQuote(p) + "\n" +
		"d=$(dirname -- \"$f\")\n" +
		"[ -d \"$d\" ] || { printf \"目标文件夹不存在。\\n\" >&2; exit 97; }\n" +
		"if [ -e \"$f\" ] || [ -L \"$f\" ]; then\n" +
		"  if [ -L \"$f\" ]; then printf \"文件是符号链接，已拒绝写入。\\n\" >&2; exit 91; fi\n" +
		"  [ -f \"$f\" ] || { printf \"这不是普通文件。\\n\" >&2; exit 92; }\n" +
		hardlinkScript +
		"  [ \"$n\" = 1 ] || { printf \"文件存在硬链接，已拒绝写入。\\n\" >&2; exit 94; }\n" +
		"  mode=$(stat -c %a -- \"$f\" 2>/dev/null || stat -f %Lp -- \"$f\" 2>/dev/null || true)\n" +
		"fi\n" +
		"tmp=\"$f.cc-" + suffix + ".tmp\"\n" +
		"trap 'rm -f -- \"$tmp\"' EXIT\n" +
		"if printf aGk= | base64 -d >/dev/null 2>&1; then b64=\"base64 -d\"\n" +
		"elif printf aGk= | base64 -D >/dev/null 2>&1; then b64=\"base64 -D\"\n" +
		"else b64=\"openssl base64 -d\"; fi\n" +
		"printf \"%s\" \"" + encoded + "\" | $b64 > \"$tmp\" || { printf \"写入临时文件失败。\\n\" >&2; exit 98; }\n" +
		check +
		"[ -n \"${mode:-}\" ] && chmod \"$mode\" \"$tmp\"\n" +
		"mv -f -- \"$tmp\" \"$f\" || { printf \"替换文件失败。\\n\" >&2; exit 98; }\n" +
		"trap - EXIT\n" +
		"printf \"OK\\n\"\n"
	_, _, _, err := runRemote(r, script, 60*time.Second, 1_000_000)
	return err
}

func GitRemoteStatus(r Remote) (string, []gitFile, error) {
	script := "root=$(git rev-parse --show-toplevel 2>/dev/null) || { printf \"当前项目没有可用的 Git 仓库，请确认远程主机已安装 Git。\\n\" >&2; exit 96; }\n" +
		"printf \"ROOT\\t%s\\n\" \"$root\"\n" +
		"git -C \"$root\" --no-optional-locks --literal-pathspecs -c core.fsmonitor=false status --porcelain=v1 -z --untracked-files=all --no-renames\n"
	out, _, _, err := runRemote(r, script, 30*time.Second, 8_000_000)
	if err != nil {
		return "", nil, err
	}
	newline := bytes.IndexByte(out, '\n')
	if newline < 0 || !bytes.HasPrefix(out, []byte("ROOT\t")) {
		return "", nil, errors.New("远程 Git 没有返回仓库路径。")
	}
	root := string(out[:newline])[5:]
	files := []gitFile{}
	for _, entry := range strings.Split(string(out[newline+1:]), "\x00") {
		if len(entry) >= 3 {
			files = append(files, gitFile{Name: entry[3:], Status: entry[:2]})
		}
	}
	return root, files, nil
}

func GitRemoteDiff(r Remote, file, kind string) ([]byte, error) {
	base := "git --no-optional-locks --literal-pathspecs -c core.fsmonitor=false diff --no-ext-diff --no-textconv --no-color"
	target := ShellQuote(file)
	command := ""
	if kind == "untracked" {
		command = base + " --no-index -- /dev/null " + target + " || code=$?\n" +
			"[ \"${code:-0}\" -le 1 ] || exit \"${code:-1}\"\n"
	} else {
		cached := ""
		if kind == "staged" {
			cached = "--cached "
		}
		command = base + " " + cached + "-- " + target + "\n"
	}
	script := "root=$(git rev-parse --show-toplevel 2>/dev/null) || { printf \"当前项目没有可用的 Git 仓库。\\n\" >&2; exit 96; }\n" +
		"cd -- \"$root\" || exit 90\n" + command
	out, _, _, err := runRemote(r, script, 30*time.Second, 4_000_000)
	if err != nil {
		return nil, err
	}
	return out, nil
}

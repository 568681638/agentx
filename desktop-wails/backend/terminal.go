package backend

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/aymanbagabas/go-pty"
)

const (
	maxOutput    = 1_200_000
	keepOutput   = 1_000_000
	terminalName = "xterm-256color"
)

type Terminal struct {
	mu      sync.Mutex
	id      string
	root    string
	remote  *Remote
	title   string
	output  string
	start   int64
	version int64
	waiters []chan struct{}
	alive   bool
	closed  bool
	destroy bool
	exit    *int
	signal  string
	cwd     string
	cols    int
	rows    int
	pty     pty.Pty
	cmd     *pty.Cmd
}

// Terminals owns the open pseudo-terminals; the page renders the raw ANSI stream.
type Terminals struct {
	mu sync.Mutex
	m  map[string]*Terminal
}

func NewTerminals() *Terminals { return &Terminals{m: map[string]*Terminal{}} }

func termToken() string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func clampInt(v any, min, max, fallback int) int {
	f, ok := v.(float64)
	if !ok || f != f {
		return fallback
	}
	n := int(f + 0.5)
	if n < min {
		return min
	}
	if n > max {
		return max
	}
	return n
}

// terminalEnv inherits the current environment with a colour-capable TERM.
func terminalEnv() []string {
	out := []string{}
	for _, kv := range os.Environ() {
		name := kv
		if i := strings.IndexByte(kv, '='); i > 0 {
			name = kv[:i]
		}
		if strings.EqualFold(name, "TERM") || strings.EqualFold(name, "COLORTERM") {
			continue
		}
		out = append(out, kv)
	}
	return append(out, "TERM="+terminalName, "COLORTERM=truecolor")
}

func sshExecutable() string {
	if runtime.GOOS == "windows" {
		root := os.Getenv("SystemRoot")
		if root == "" {
			root = `C:\Windows`
		}
		candidate := filepath.Join(root, "System32", "OpenSSH", "ssh.exe")
		if _, err := os.Stat(candidate); err == nil {
			return candidate
		}
	}
	return "ssh"
}

// SSHTerminalArgs is `ssh -tt` with the same hardening the Node build uses.
func SSHTerminalArgs(r Remote) []string {
	args := []string{"-tt", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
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

func (t *Terminal) notify() {
	t.version++
	waiters := t.waiters
	t.waiters = nil
	for _, wake := range waiters {
		close(wake)
	}
}

func (t *Terminal) push(text string) {
	if text == "" {
		return
	}
	t.output += text
	if len(t.output) > maxOutput {
		drop := len(t.output) - keepOutput
		t.output = t.output[drop:]
		t.start += int64(drop)
	}
	t.notify()
}

func (t *Terminal) end(code *int, signal string) {
	if t.closed || t.destroy {
		return
	}
	t.alive = false
	t.closed = true
	t.exit = code
	t.signal = signal
	// Let the last shell output (including the prompt) settle before the notice.
	time.AfterFunc(30*time.Millisecond, func() {
		t.mu.Lock()
		defer t.mu.Unlock()
		if t.destroy {
			return
		}
		note := ""
		if code != nil {
			note = "，退出码 " + itoa(*code)
		}
		t.push("\r\n\x1b[90m[进程已退出" + note + "]\x1b[0m\r\n")
	})
}

func (t *Terminal) kill(force bool) {
	if force && runtime.GOOS == "windows" && t.cmd != nil && t.cmd.Process != nil {
		cmd := exec.Command("taskkill", "/pid", itoa(t.cmd.Process.Pid), "/T", "/F")
		hideWindow(cmd)
		_ = cmd.Start()
	}
	if t.pty != nil {
		_ = t.pty.Close()
	}
	if t.cmd != nil && t.cmd.Process != nil {
		_ = t.cmd.Process.Kill()
	}
}

func (t *Terminal) openLocal() error {
	p, err := pty.New()
	if err != nil {
		return err
	}
	t.pty = p
	// go-pty resolves the command against the working directory on Windows, so use the absolute path.
	shell, err := exec.LookPath("powershell.exe")
	if err != nil {
		_ = p.Close()
		return errors.New("找不到 PowerShell")
	}
	cmd := p.Command(shell, "-NoLogo")
	cmd.Dir = t.cwd
	cmd.Env = terminalEnv()
	if err := cmd.Start(); err != nil {
		_ = p.Close()
		return err
	}
	t.cmd = cmd
	t.title = "PowerShell"
	return nil
}

func (t *Terminal) openRemote() error {
	p, err := pty.New()
	if err != nil {
		return err
	}
	t.pty = p
	command := "cd -- " + ShellQuote(t.remote.Directory) + ` && exec "${SHELL:-/bin/bash}" -l`
	cmd := p.Command(sshExecutable(), append(SSHTerminalArgs(*t.remote), command)...)
	cwd := os.Getenv("USERPROFILE")
	if cwd == "" {
		cwd = os.Getenv("HOME")
	}
	cmd.Dir = cwd
	cmd.Env = terminalEnv()
	if err := cmd.Start(); err != nil {
		_ = p.Close()
		return err
	}
	t.cmd = cmd
	t.title = RemoteLabel(*t.remote)
	return nil
}

func (tm *Terminals) attach(t *Terminal) {
	go func() {
		buf := make([]byte, 32*1024)
		for {
			n, err := t.pty.Read(buf)
			if n > 0 {
				t.mu.Lock()
				if !t.destroy {
					t.push(string(buf[:n]))
				}
				t.mu.Unlock()
			}
			if err != nil {
				return
			}
		}
	}()
	go func() {
		err := t.cmd.Wait()
		var code *int
		if err == nil {
			zero := 0
			code = &zero
		} else {
			var exit *exec.ExitError
			if errors.As(err, &exit) {
				c := exit.ExitCode()
				code = &c
			}
		}
		t.mu.Lock()
		t.end(code, "")
		t.mu.Unlock()
	}()
}

func (tm *Terminals) Open(root string, remote *Remote, cwd string, cols, rows any) (any, error) {
	width := clampInt(cols, 20, 500, 100)
	height := clampInt(rows, 8, 200, 24)
	t := &Terminal{id: termToken(), cols: width, rows: height, root: root}
	if root == "remote" {
		if remote == nil {
			return nil, errors.New("这个项目还没有绑定远程目录。")
		}
		t.remote = remote
	} else {
		t.cwd = cwd
		if t.cwd == "" {
			return nil, errors.New("终端目录无效。")
		}
	}
	tm.mu.Lock()
	tm.m[t.id] = t
	tm.mu.Unlock()
	t.mu.Lock()
	var err error
	if t.root == "remote" {
		err = t.openRemote()
	} else {
		err = t.openLocal()
	}
	if err != nil {
		tm.mu.Lock()
		delete(tm.m, t.id)
		tm.mu.Unlock()
		t.mu.Unlock()
		return nil, errors.New("无法启动终端：" + err.Error())
	}
	t.alive = true
	title := t.title
	label := t.cwd
	if t.root == "remote" {
		label = t.remote.Directory
	}
	t.mu.Unlock()
	tm.attach(t)
	if title == "" {
		title = "终端"
	}
	return map[string]any{"id": t.id, "root": t.root, "title": title, "label": label,
		"cwd": t.cwd, "cols": width, "rows": height}, nil
}

func (tm *Terminals) get(id string) (*Terminal, error) {
	tm.mu.Lock()
	t := tm.m[id]
	tm.mu.Unlock()
	if t == nil {
		return nil, errors.New("终端已关闭，请重新打开。")
	}
	return t, nil
}

func (tm *Terminals) Input(id, data string) (any, error) {
	t, err := tm.get(id)
	if err != nil {
		return nil, err
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if !t.alive || t.closed {
		return nil, errors.New("终端进程已结束，请重新打开。")
	}
	if _, err := t.pty.Write([]byte(data)); err != nil {
		return nil, errors.New("终端进程已结束，请重新打开。")
	}
	return map[string]any{"written": len([]rune(data))}, nil
}

func (tm *Terminals) Run(id, command string) (any, error) {
	if strings.TrimSpace(command) == "" {
		return nil, errors.New("请输入命令。")
	}
	return tm.Input(id, command+"\r")
}

func (tm *Terminals) Resize(id string, cols, rows any) (any, error) {
	t, err := tm.get(id)
	if err != nil {
		return nil, err
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	width := clampInt(cols, 20, 500, t.cols)
	height := clampInt(rows, 8, 200, t.rows)
	if width == t.cols && height == t.rows {
		return map[string]any{"cols": width, "rows": height}, nil
	}
	t.cols, t.rows = width, height
	if t.alive && !t.closed {
		_ = t.pty.Resize(width, height)
	}
	return map[string]any{"cols": width, "rows": height}, nil
}

func (tm *Terminals) Poll(id string, offset any, wait any) (any, error) {
	t, err := tm.get(id)
	if err != nil {
		return nil, err
	}
	position := int64(0)
	if f, ok := offset.(float64); ok && f > 0 {
		position = int64(f)
	}
	t.mu.Lock()
	snapshot := func() map[string]any {
		from := max(position, t.start)
		skip := from - t.start
		data := ""
		if skip < int64(len(t.output)) {
			data = t.output[skip:]
		}
		out := map[string]any{"data": data, "offset": t.start + int64(len(t.output)), "start": t.start,
			"cwd": t.cwd, "running": t.alive && !t.closed, "title": t.title, "cols": t.cols, "rows": t.rows}
		if from > position {
			out["truncated"] = true
		}
		if t.closed {
			out["closed"] = true
			if t.exit != nil {
				out["exitCode"] = *t.exit
			} else {
				out["exitCode"] = nil
			}
			out["signal"] = t.signal
		}
		return out
	}
	if t.start+int64(len(t.output)) > position || t.closed {
		out := snapshot()
		t.mu.Unlock()
		return out, nil
	}
	wake := make(chan struct{})
	t.waiters = append(t.waiters, wake)
	t.mu.Unlock()

	ms := 25000
	if f, ok := wait.(float64); ok {
		ms = int(f)
	}
	if ms < 1000 {
		ms = 1000
	}
	if ms > 25000 {
		ms = 25000
	}
	select {
	case <-wake:
	case <-time.After(time.Duration(ms) * time.Millisecond):
	}

	t.mu.Lock()
	out := snapshot()
	t.mu.Unlock()
	return out, nil
}

func (tm *Terminals) Interrupt(id string) (any, error) {
	t, err := tm.get(id)
	if err != nil {
		return nil, err
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	running := t.alive && !t.closed
	if running {
		_, _ = t.pty.Write([]byte{0x03})
	}
	return map[string]any{"interrupted": running}, nil
}

func (tm *Terminals) destroy(t *Terminal) {
	t.mu.Lock()
	running := t.alive && !t.closed
	t.destroy = true
	t.closed = true
	t.alive = false
	t.kill(running)
	waiters := t.waiters
	t.waiters = nil
	for _, wake := range waiters {
		close(wake)
	}
	t.mu.Unlock()
}

func (tm *Terminals) Close(id string) (any, error) {
	tm.mu.Lock()
	t := tm.m[id]
	delete(tm.m, id)
	tm.mu.Unlock()
	if t == nil {
		return map[string]any{"closed": false}, nil
	}
	tm.destroy(t)
	return map[string]any{"closed": true}, nil
}

func (tm *Terminals) CloseAll() {
	tm.mu.Lock()
	all := make([]*Terminal, 0, len(tm.m))
	for _, t := range tm.m {
		all = append(all, t)
	}
	tm.m = map[string]*Terminal{}
	tm.mu.Unlock()
	for _, t := range all {
		tm.destroy(t)
	}
}

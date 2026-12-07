package backend

import (
	"bufio"
	"bytes"
	"errors"
	"io"
	"os"
	"os/exec"
	"sync"
	"time"
)

const claudeIdleTimeout = 10 * time.Minute

// claudeProc is one long-lived `claude -p` stream-json process, owned by one session.
type claudeProc struct {
	cmd     *exec.Cmd
	stdin   io.WriteCloser
	wmu     sync.Mutex // serialises stdin writes
	id      string     // Claude session id passed to the CLI
	key     string     // mode|model|effort the process was started with
	context string     // remote-binding text appended to the system prompt

	run  *Run        // guarded by ClaudeAgent.mu
	idle *time.Timer // guarded by ClaudeAgent.mu
	cost float64     // total cost reported so far; only touched while a run owns the proc

	cmu      sync.Mutex // guards controls and stderr
	controls map[string]func(error, map[string]any)
	stderr   string

	closeOnce sync.Once
}

// write sends one JSON line to the CLI.
func (p *claudeProc) write(v any) error {
	data, err := marshalJSON(v)
	if err != nil {
		return err
	}
	p.wmu.Lock()
	defer p.wmu.Unlock()
	_, err = p.stdin.Write(append(data, '\n'))
	return err
}

func (p *claudeProc) stderrTail() string {
	p.cmu.Lock()
	defer p.cmu.Unlock()
	return p.stderr
}

// ClaudeAgent runs Claude Code as the Agent behind a session.
type ClaudeAgent struct {
	eng            *Engine
	uploads        string
	projectContext func(project string) string

	mu    sync.Mutex
	procs map[string]*claudeProc // by app session id
}

func NewClaudeAgent(eng *Engine, uploads string, projectContext func(string) string) *ClaudeAgent {
	return &ClaudeAgent{eng: eng, uploads: uploads, projectContext: projectContext, procs: map[string]*claudeProc{}}
}

func claudeConfigKey(s Session) string {
	return argStr(s, "mode") + "|" + argStr(s, "model") + "|" + argStr(s, "effort")
}

// claudeID is the Claude Code session that holds this conversation; sessions created by the app reuse their own id.
func claudeID(s Session) string {
	native, _ := s["native"].(map[string]any)
	entry, _ := native["claude"].(map[string]any)
	if id, ok := entry["id"].(string); ok && id != "" {
		return id
	}
	return argStr(s, "id")
}

func (a *ClaudeAgent) proc(sessionID string) *claudeProc {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.procs[sessionID]
}

func (a *ClaudeAgent) scheduleIdle(p *claudeProc) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if p.idle != nil {
		p.idle.Stop()
	}
	p.idle = time.AfterFunc(claudeIdleTimeout, func() { _ = p.cmd.Process.Kill() })
}

func (a *ClaudeAgent) cancelIdle(p *claudeProc) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if p != nil && p.idle != nil {
		p.idle.Stop()
	}
}

// sendControl issues a control_request and waits for the matching control_response.
func (a *ClaudeAgent) sendControl(p *claudeProc, request map[string]any, timeout time.Duration) (map[string]any, error) {
	rid := randomUUID()
	type result struct {
		resp map[string]any
		err  error
	}
	ch := make(chan result, 1)
	p.cmu.Lock()
	p.controls[rid] = func(err error, resp map[string]any) {
		select {
		case ch <- result{resp, err}:
		default:
		}
	}
	p.cmu.Unlock()
	defer func() {
		p.cmu.Lock()
		delete(p.controls, rid)
		p.cmu.Unlock()
	}()
	if err := p.write(map[string]any{"type": "control_request", "request_id": rid, "request": request}); err != nil {
		return nil, errors.New("无法向 Claude Code 发送请求。")
	}
	select {
	case r := <-ch:
		return r.resp, r.err
	case <-time.After(timeout):
		return nil, errors.New("Claude Code 未确认请求。")
	}
}

// onClose runs once when the process ends: it fails open control requests and finishes the run it was serving.
func (a *ClaudeAgent) onClose(p *claudeProc, sessionID string, code int, spawnError string) {
	p.closeOnce.Do(func() {
		a.mu.Lock()
		if p.idle != nil {
			p.idle.Stop()
		}
		if a.procs[sessionID] == p {
			delete(a.procs, sessionID)
		}
		run := p.run
		p.run = nil
		a.mu.Unlock()

		p.cmu.Lock()
		pending := p.controls
		p.controls = map[string]func(error, map[string]any){}
		p.cmu.Unlock()
		for _, finish := range pending {
			finish(errors.New("Claude Code 已退出，设置变更未确认。"), nil)
		}

		if run == nil {
			return
		}
		run.mu.Lock()
		done := run.Done
		if !done && spawnError != "" {
			run.SpawnError = spawnError
		}
		run.mu.Unlock()
		if !done {
			if code < 0 {
				code = 1 // killed: Node reports a null exit code as 1
			}
			go a.eng.FinishRun(run, code)
		}
	})
}

// launch starts the CLI for a session. resume continues an existing Claude session instead of creating one.
func (a *ClaudeAgent) launch(session Session, resume bool, id, context string) (*claudeProc, error) {
	if err := os.MkdirAll(a.uploads, 0o755); err != nil {
		return nil, err
	}
	if id == "" {
		id = claudeID(session)
	}
	mode := argStr(session, "mode")
	if !ClaudeValidate("mode", mode) {
		mode = "manual"
	}
	args := []string{
		"-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
		"--permission-prompt-tool", "stdio", "--permission-mode", mode, "--allow-dangerously-skip-permissions", "--replay-user-messages",
		// The system prompt snapshot would pin an old remote binding; turn it off so every start uses the current one.
		"--system-prompt-snapshot", "off",
	}
	if model := argStr(session, "model"); model != "" && claudeModelValid(model) {
		args = append(args, "--model", model)
	}
	if effort := argStr(session, "effort"); effort != "" && ClaudeValidate("effort", effort) {
		args = append(args, "--effort", effort)
	}
	if resume {
		args = append(args, "--resume", id)
	} else {
		args = append(args, "--session-id", id)
	}
	args = append(args, "--add-dir", a.uploads)
	if context != "" {
		args = append(args, "--append-system-prompt", context)
	}

	exe, err := FindClaudeExecutable()
	if err != nil {
		return nil, err
	}
	cmd := exec.Command(exe, args...)
	cmd.Dir = argStr(session, "project")
	cmd.Env = SDKCheckpointEnvironment()
	hideWindow(cmd)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, errors.New("无法启动本机 Claude Code CLI。")
	}
	p := &claudeProc{cmd: cmd, stdin: stdin, id: id, key: claudeConfigKey(session), context: context,
		controls: map[string]func(error, map[string]any){}}
	sessionID := argStr(session, "id")

	var readers sync.WaitGroup
	readers.Add(1)
	go func() { // keep the last 4000 characters of stderr for error messages
		defer readers.Done()
		buf := make([]byte, 4096)
		for {
			n, err := stderr.Read(buf)
			if n > 0 {
				p.cmu.Lock()
				text := p.stderr + string(buf[:n])
				if len(text) > 4000 {
					text = text[len(text)-4000:]
				}
				p.stderr = text
				p.cmu.Unlock()
			}
			if err != nil {
				return
			}
		}
	}()
	go func() {
		reader := bufio.NewReaderSize(stdout, 1<<20)
		for {
			line, err := reader.ReadBytes('\n')
			if line = bytes.TrimSpace(line); len(line) > 0 {
				a.dispatch(p, line)
			}
			if err != nil {
				break
			}
		}
		readers.Wait()
		code := 0
		if err := cmd.Wait(); err != nil {
			code = 1
			var exit *exec.ExitError
			if errors.As(err, &exit) {
				code = exit.ExitCode()
			}
		}
		a.onClose(p, sessionID, code, "")
	}()

	a.mu.Lock()
	a.procs[sessionID] = p
	a.mu.Unlock()
	return p, nil
}

// dispatch routes one stdout line: control responses go to their waiter, everything else to the run.
func (a *ClaudeAgent) dispatch(p *claudeProc, line []byte) {
	var event map[string]any
	if decodeJSON(line, &event) != nil || event == nil {
		return
	}
	if event["type"] == "control_response" {
		response, _ := event["response"].(map[string]any)
		rid := argStr(response, "request_id")
		p.cmu.Lock()
		finish := p.controls[rid]
		p.cmu.Unlock()
		if finish == nil {
			return
		}
		if argStr(response, "subtype") == "success" {
			body, _ := response["response"].(map[string]any)
			finish(nil, body)
		} else {
			message := argStr(response, "error")
			if message == "" {
				message = "Claude Code 拒绝了设置变更。"
			}
			finish(errors.New(message), nil)
		}
		return
	}
	a.mu.Lock()
	run := p.run
	a.mu.Unlock()
	if run != nil {
		a.ingest(p, event)
	}
}

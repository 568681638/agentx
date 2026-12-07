package backend

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

var (
	codexModes        = []string{"manual", "auto", "bypassPermissions"}
	codexOptionShape  = map[string]*regexp.Regexp{"model": regexp.MustCompile(`^[\w.:/-]{0,80}$`), "effort": regexp.MustCompile(`^[a-z]{0,16}$`)}
	codexContextLimit = 280_000
)

type codexPolicy struct {
	approvalPolicy string
	sandbox        string
	sandboxPolicy  map[string]any
}

func codexPolicyOf(s Session) codexPolicy {
	switch argStr(s, "mode") {
	case "auto":
		return codexPolicy{"never", "workspace-write", map[string]any{"type": "workspaceWrite"}}
	case "bypassPermissions":
		return codexPolicy{"never", "danger-full-access", map[string]any{"type": "dangerFullAccess"}}
	}
	return codexPolicy{"on-request", "workspace-write", map[string]any{"type": "workspaceWrite"}}
}

type codexResult struct {
	result map[string]any
	err    error
}

// codexProc is one `codex app-server` JSON-RPC process for a session.
type codexProc struct {
	cmd   *exec.Cmd
	stdin io.WriteCloser
	wmu   sync.Mutex

	mu      sync.Mutex
	next    int
	calls   map[int]chan codexResult
	run     *Run
	key     string
	stderr  string
	threads map[string]bool

	closeOnce sync.Once
}

func (p *codexProc) send(v any) error {
	data, err := marshalJSON(v)
	if err != nil {
		return err
	}
	p.wmu.Lock()
	defer p.wmu.Unlock()
	_, err = p.stdin.Write(append(data, '\n'))
	return err
}

func (p *codexProc) reply(id any, payload map[string]any) {
	out := map[string]any{"id": id}
	for k, v := range payload {
		out[k] = v
	}
	_ = p.send(out)
}

func (p *codexProc) stderrTail() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.stderr
}

type CodexAgent struct {
	eng            *Engine
	uploads        string
	projectContext func(string) string

	mu    sync.Mutex
	procs map[string]*codexProc

	cacheMu sync.Mutex
	cache   *codexModels
}

type codexModels struct {
	at   int64
	data []any
}

func NewCodexAgent(eng *Engine, uploads string, projectContext func(string) string) *CodexAgent {
	return &CodexAgent{eng: eng, uploads: uploads, projectContext: projectContext, procs: map[string]*codexProc{}}
}

func (a *CodexAgent) ID() string    { return "codex" }
func (a *CodexAgent) Label() string { return "Codex" }

func (a *CodexAgent) Validate(option, value string) bool {
	if option == "mode" {
		for _, m := range codexModes {
			if m == value {
				return true
			}
		}
		return false
	}
	pattern := codexOptionShape[option]
	return pattern != nil && pattern.MatchString(value)
}

func findCodexExecutable() (string, error) {
	if configured := os.Getenv("CC_SIDEBAR_CODEX_EXECUTABLE"); configured != "" {
		if !filepath.IsAbs(configured) {
			return "", errors.New("Codex CLI 的配置路径必须是绝对路径。")
		}
		if _, err := os.Stat(configured); err != nil {
			return "", err
		}
		return configured, nil
	}
	type candidate struct {
		path string
		time int64
	}
	found := []candidate{}
	root := filepath.Join(os.Getenv("LOCALAPPDATA"), "OpenAI", "Codex", "bin")
	if entries, err := os.ReadDir(root); err == nil {
		for _, e := range entries {
			if !e.IsDir() {
				continue
			}
			path := filepath.Join(root, e.Name(), "codex.exe")
			if info, err := os.Stat(path); err == nil {
				found = append(found, candidate{path, info.ModTime().UnixMilli()})
			}
		}
	}
	for i := 0; i < len(found); i++ {
		for j := i + 1; j < len(found); j++ {
			if found[j].time > found[i].time {
				found[i], found[j] = found[j], found[i]
			}
		}
	}
	if len(found) > 0 {
		return found[0].path, nil
	}
	if path, err := exec.LookPath("codex.exe"); err == nil {
		return path, nil
	}
	return "codex.exe", nil
}

func (a *CodexAgent) proc(sessionID string) *codexProc {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.procs[sessionID]
}

func (a *CodexAgent) rpc(p *codexProc, method string, params map[string]any, timeout time.Duration) (map[string]any, error) {
	p.mu.Lock()
	id := p.next
	p.next++
	ch := make(chan codexResult, 1)
	p.calls[id] = ch
	p.mu.Unlock()
	if err := p.send(map[string]any{"id": id, "method": method, "params": params}); err != nil {
		p.mu.Lock()
		delete(p.calls, id)
		p.mu.Unlock()
		return nil, errors.New("无法向 Codex 发送请求。")
	}
	select {
	case r := <-ch:
		return r.result, r.err
	case <-time.After(timeout):
		p.mu.Lock()
		delete(p.calls, id)
		p.mu.Unlock()
		return nil, errors.New("Codex 没有响应 " + method + "。")
	}
}

func (a *CodexAgent) start(cwd, key string) (*codexProc, error) {
	exe, err := findCodexExecutable()
	if err != nil {
		return nil, err
	}
	cmd := exec.Command(exe, "app-server")
	cmd.Dir = cwd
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
		return nil, errors.New("无法启动本机 Codex CLI。")
	}
	p := &codexProc{cmd: cmd, stdin: stdin, next: 1, calls: map[int]chan codexResult{}, key: key, threads: map[string]bool{}}
	go func() {
		buf := make([]byte, 8192)
		for {
			n, err := stderr.Read(buf)
			if n > 0 {
				p.mu.Lock()
				text := p.stderr + string(buf[:n])
				if len(text) > 4000 {
					text = text[len(text)-4000:]
				}
				p.stderr = text
				p.mu.Unlock()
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
		code := 0
		if err := cmd.Wait(); err != nil {
			code = 1
			var exit *exec.ExitError
			if errors.As(err, &exit) {
				code = exit.ExitCode()
			}
		}
		a.onClose(p, code)
	}()
	if _, err := a.rpc(p, "initialize", map[string]any{
		"clientInfo":   map[string]any{"name": "codex-cc", "title": "codex-cc", "version": "0.5.0"},
		"capabilities": map[string]any{"experimentalApi": true},
	}, 30*time.Second); err != nil {
		_ = cmd.Process.Kill()
		return nil, err
	}
	_ = p.send(map[string]any{"method": "initialized"})
	a.mu.Lock()
	a.procs[key] = p
	a.mu.Unlock()
	return p, nil
}

func (a *CodexAgent) onClose(p *codexProc, code int) {
	p.closeOnce.Do(func() {
		a.mu.Lock()
		for key, current := range a.procs {
			if current == p {
				delete(a.procs, key)
			}
		}
		run := p.run
		p.run = nil
		a.mu.Unlock()
		p.mu.Lock()
		calls := p.calls
		p.calls = map[int]chan codexResult{}
		p.mu.Unlock()
		for _, ch := range calls {
			select {
			case ch <- codexResult{err: errors.New("Codex 已退出。")}:
			default:
			}
		}
		if run != nil {
			run.mu.Lock()
			done := run.Done
			run.mu.Unlock()
			if !done {
				if code < 0 {
					code = 1
				}
				go a.eng.FinishRun(run, code)
			}
		}
	})
}

// dispatch routes one stdout line: responses resolve rpc calls, requests become cards, notifications update the run.
func (a *CodexAgent) dispatch(p *codexProc, line []byte) {
	var message map[string]any
	if decodeJSON(line, &message) != nil || message == nil {
		return
	}
	_, hasMethod := message["method"]
	if !hasMethod {
		id, _ := number(message["id"]), 0.0
		p.mu.Lock()
		ch := p.calls[int(id)]
		delete(p.calls, int(id))
		p.mu.Unlock()
		if ch == nil {
			return
		}
		var err error
		if e, ok := message["error"].(map[string]any); ok {
			err = errors.New(firstNonEmpty(argStr(e, "message"), "Codex 拒绝了请求。"))
		}
		result, _ := message["result"].(map[string]any)
		ch <- codexResult{result: result, err: err}
		return
	}
	if _, hasID := message["id"]; hasID {
		a.request(p, message)
		return
	}
	a.notify(p, message)
}

func codexOwnEvent(run *Run, params map[string]any) bool {
	if run == nil {
		return false
	}
	run.mu.Lock()
	defer run.mu.Unlock()
	if argStr(params, "threadId") != run.ThreadID {
		return false
	}
	if run.CodexTurn != "" && argStr(params, "turnId") != "" && argStr(params, "turnId") != run.CodexTurn {
		return false
	}
	return true
}

func codexStreamed(run *Run, itemID, kind string) *Item {
	if run.StreamItems == nil {
		run.StreamItems = map[string]*Item{}
	}
	item := run.StreamItems[itemID]
	if item == nil {
		m := map[string]any{"type": kind, "text": ""}
		if kind == "thinking" {
			m["id"] = randomUUID()
		}
		item = NewItem(m)
		run.StreamItems[itemID] = item
		run.Items = append(run.Items, item)
	}
	return item
}

func codexToolItemFrom(item map[string]any) (map[string]any, any) {
	fullInput := any("")
	switch argStr(item, "type") {
	case "commandExecution":
		command := argStr(item, "command")
		if actions, ok := item["commandActions"].([]any); ok && len(actions) > 0 {
			if am, ok := actions[0].(map[string]any); ok && argStr(am, "command") != "" {
				command = argStr(am, "command")
			}
		}
		fullInput = argStr(item, "command")
		return map[string]any{"name": "Shell", "detail": clip(firstLine(command), 200), "input": clip(argStr(item, "command"), 4000)}, fullInput
	case "fileChange":
		paths := []string{}
		if changes, ok := item["changes"].([]any); ok {
			for _, c := range changes {
				if cm, ok := c.(map[string]any); ok {
					paths = append(paths, argStr(cm, "path"))
				}
			}
		}
		return map[string]any{"name": "Edit", "detail": clip(strings.Join(paths, ", "), 200),
			"input": clip(changeSummary(item), 4000)}, changeSummary(item)
	case "mcpToolCall":
		args := item["arguments"]
		pretty, _ := indentJSON(args)
		return map[string]any{"name": argStr(item, "server") + "." + argStr(item, "tool"),
			"detail": clipAny(args, 200), "input": clip(pretty, 4000)}, args
	case "dynamicToolCall":
		args := item["arguments"]
		pretty, _ := indentJSON(args)
		return map[string]any{"name": argStr(item, "tool"), "detail": clipAny(args, 200), "input": clip(pretty, 4000)}, args
	case "webSearch":
		return map[string]any{"name": "WebSearch", "detail": clip(argStr(item, "query"), 200)}, argStr(item, "query")
	case "collabAgentToolCall":
		return map[string]any{"name": "Agent", "detail": clip(firstLine(argStr(item, "prompt")), 200), "input": clip(argStr(item, "prompt"), 4000)}, argStr(item, "prompt")
	case "imageView":
		return map[string]any{"name": "ImageView", "detail": clip(argStr(item, "path"), 200)}, argStr(item, "path")
	case "imageGeneration":
		return map[string]any{"name": "ImageGeneration", "detail": clip(argStr(item, "revisedPrompt"), 200)}, argStr(item, "revisedPrompt")
	}
	return nil, nil
}

func changeSummary(item map[string]any) string {
	out := []string{}
	if changes, ok := item["changes"].([]any); ok {
		for _, c := range changes {
			if cm, ok := c.(map[string]any); ok {
				out = append(out, argStr(cm, "path")+"\n"+argStr(cm, "diff"))
			}
		}
	}
	return strings.Join(out, "\n\n")
}

func codexFullResult(item map[string]any) string {
	switch argStr(item, "type") {
	case "commandExecution":
		parts := []string{}
		if output := argStr(item, "aggregatedOutput"); output != "" {
			parts = append(parts, output)
		} else if argStr(item, "status") == "declined" {
			parts = append(parts, "已拒绝。")
		}
		if _, ok := item["exitCode"]; ok {
			parts = append(parts, "退出码："+strings.TrimSuffix(asString(item["exitCode"]), ".0"))
		}
		return strings.Join(parts, "\n")
	case "fileChange":
		switch argStr(item, "status") {
		case "completed":
			return "已应用改动。"
		case "declined":
			return "已拒绝。"
		}
		return "未能应用改动。"
	case "mcpToolCall":
		if e, ok := item["error"].(map[string]any); ok {
			return argStr(e, "message")
		}
		return contentText(item["result"].(map[string]any)["content"])
	case "dynamicToolCall":
		return contentText(item["contentItems"])
	case "webSearch":
		out := []string{}
		if results, ok := item["results"].([]any); ok {
			for _, r := range results {
				rm, _ := r.(map[string]any)
				out = append(out, strings.Join(nonEmpty(argStr(rm, "title"), argStr(rm, "url"), argStr(rm, "snippet")), "\n"))
			}
		}
		return strings.Join(out, "\n\n")
	case "imageGeneration":
		if v, ok := item["failure"]; ok && v != nil {
			return asString(v)
		}
		return argStr(item, "savedPath")
	}
	return ""
}

func nonEmpty(values ...string) []string {
	out := []string{}
	for _, v := range values {
		if v != "" {
			out = append(out, v)
		}
	}
	return out
}

func contentText(v any) string {
	arr, _ := v.([]any)
	out := []string{}
	for _, p := range arr {
		pm, _ := p.(map[string]any)
		if t, ok := pm["text"].(string); ok && t != "" {
			out = append(out, t)
		} else if typ := argStr(pm, "type"); typ != "" {
			out = append(out, "["+typ+"]")
		}
	}
	return strings.Join(out, "\n")
}

func codexFinishTool(tool *Item, item map[string]any) {
	if tool.Raw != nil {
		tool.Raw["result"] = codexFullResult(item)
	}
	switch argStr(item, "type") {
	case "commandExecution":
		tool.M["result"] = clip(firstNonEmpty(argStr(item, "aggregatedOutput"), declinedText(item, "已拒绝。")), 20000)
		tool.M["isError"] = argStr(item, "status") == "failed" || argStr(item, "status") == "declined" || (item["exitCode"] != nil && number(item["exitCode"]) != 0)
	case "fileChange":
		ok := argStr(item, "status") == "completed"
		tool.M["isError"] = !ok
		tool.M["result"] = declinedText(item, "已应用改动。")
		if ok {
			tool.M["hideResult"] = true
		}
	case "mcpToolCall":
		isError := item["error"] != nil || argStr(item, "status") == "failed"
		tool.M["isError"] = isError
		tool.M["result"] = clip(firstNonEmpty(argStrOf(item, "error", "message"), contentText(nested(item, "result", "content"))), 20000)
	case "dynamicToolCall":
		tool.M["isError"] = item["success"] == false
		tool.M["result"] = clip(contentText(item["contentItems"]), 20000)
	case "webSearch":
		out := []string{}
		if results, ok := item["results"].([]any); ok {
			for _, r := range results {
				rm, _ := r.(map[string]any)
				out = append(out, strings.Join(nonEmpty(argStr(rm, "title"), argStr(rm, "url")), " "))
			}
		}
		tool.M["result"] = clip(strings.Join(out, "\n"), 4000)
	case "imageGeneration":
		failure := item["failure"] != nil
		tool.M["isError"] = failure
		if failure {
			tool.M["result"] = asString(item["failure"])
		} else {
			tool.M["result"] = argStr(item, "savedPath")
		}
	}
}

func declinedText(item map[string]any, completed string) string {
	switch argStr(item, "status") {
	case "declined":
		return "已拒绝。"
	case "completed":
		return completed
	}
	return "未能应用改动。"
}

func argStrOf(m map[string]any, key, field string) string {
	if inner, ok := m[key].(map[string]any); ok {
		return argStr(inner, field)
	}
	return ""
}

func nested(m map[string]any, key, field string) any {
	if inner, ok := m[key].(map[string]any); ok {
		return inner[field]
	}
	return nil
}

func (a *CodexAgent) notify(p *codexProc, message map[string]any) {
	method := argStr(message, "method")
	params, _ := message["params"].(map[string]any)
	p.mu.Lock()
	run := p.run
	p.mu.Unlock()
	if run == nil || !codexOwnEvent(run, params) {
		return
	}
	run.mu.Lock()
	defer run.mu.Unlock()
	switch method {
	case "item/agentMessage/delta":
		item := codexStreamed(run, argStr(params, "itemId"), "text")
		item.M["text"] = item.Text() + argStr(params, "delta")
	case "item/reasoning/summaryTextDelta", "item/reasoning/textDelta":
		item := codexStreamed(run, argStr(params, "itemId"), "thinking")
		item.M["text"] = item.Text() + argStr(params, "delta")
	case "item/reasoning/summaryPartAdded":
		if item := run.StreamItems[argStr(params, "itemId")]; item != nil && item.Text() != "" {
			item.M["text"] = item.Text() + "\n\n"
		}
	case "item/started":
		item, _ := params["item"].(map[string]any)
		built, fullInput := codexToolItemFrom(item)
		if built == nil {
			return
		}
		entry := NewItem(map[string]any{"type": "tool", "id": argStr(item, "id")})
		for k, v := range built {
			entry.M[k] = v
		}
		entry.Raw = map[string]any{"input": fullInput}
		run.Items = append(run.Items, entry)
	case "item/completed":
		item, _ := params["item"].(map[string]any)
		switch argStr(item, "type") {
		case "agentMessage":
			if text := argStr(item, "text"); text != "" {
				codexStreamed(run, argStr(item, "id"), "text").M["text"] = text
			}
		case "reasoning":
			texts := []string{}
			if summary, ok := item["summary"].([]any); ok {
				for _, s := range summary {
					if str, ok := s.(string); ok {
						texts = append(texts, str)
					}
				}
			}
			if _, streaming := run.StreamItems[argStr(item, "id")]; !streaming {
				if content, ok := item["content"].([]any); ok {
					for _, s := range content {
						if str, ok := s.(string); ok {
							texts = append(texts, str)
						}
					}
				}
			}
			text := strings.TrimSpace(strings.Join(texts, "\n\n"))
			if text != "" && (run.StreamItems[argStr(item, "id")] == nil || run.StreamItems[argStr(item, "id")].Text() == "") {
				codexStreamed(run, argStr(item, "id"), "thinking").M["text"] = text
			}
		case "plan":
			if text := argStr(item, "text"); text != "" {
				run.Items = append(run.Items, NewItem(map[string]any{"type": "note", "text": text}))
			}
		case "contextCompaction":
			run.Items = append(run.Items, NewItem(map[string]any{"type": "note", "text": "已压缩上下文"}))
		default:
			id := argStr(item, "id")
			var tool *Item
			for _, entry := range run.Items {
				if entry.Kind() == "tool" && entry.ID() == id {
					tool = entry
					break
				}
			}
			if tool == nil {
				return
			}
			codexFinishTool(tool, item)
		}
	case "thread/tokenUsage/updated":
		usage, _ := params["tokenUsage"].(map[string]any)
		if last, ok := usage["last"].(map[string]any); ok {
			run.Context = number(last["inputTokens"]) + number(last["outputTokens"])
		}
		if w, ok := usage["modelContextWindow"]; ok {
			run.Window = w
		}
	case "serverRequest/resolved":
		run.DeleteRequest(asString(params["requestId"]))
	case "error":
		if truthy(params["willRetry"]) {
			e, _ := params["error"].(map[string]any)
			run.Status = "重试中：" + clip(argStr(e, "message"), 120)
		} else {
			run.ErrorText = argStrOf(params, "error", "message")
		}
	case "model/rerouted":
		run.Model = firstNonEmpty(argStr(params, "toModel"), argStr(params, "model"), run.Model)
		return
	case "turn/completed":
		turn, _ := params["turn"].(map[string]any)
		if run.CodexTurn != "" && argStr(turn, "id") != run.CodexTurn {
			return
		}
		run.Failed = argStr(turn, "status") == "failed"
		if run.Failed {
			final := firstNonEmpty(argStrOf(turn, "error", "message"), run.ErrorText, "Codex 回复失败。")
			run.Final = &final
		}
		if d, ok := turn["durationMs"]; ok {
			ms := number(d)
			run.DurationMs = &ms
		}
		p.mu.Lock()
		p.run = nil
		p.mu.Unlock()
		go a.eng.FinishRun(run, 0)
		return
	default:
		return
	}
	if method != "error" {
		run.Status = ""
	}
	run.Bump()
}

// request turns Codex approval and question requests into permission cards.
func (a *CodexAgent) request(p *codexProc, message map[string]any) {
	p.mu.Lock()
	run := p.run
	p.mu.Unlock()
	method := argStr(message, "method")
	params, _ := message["params"].(map[string]any)
	id := asString(message["id"])
	var view map[string]any
	switch method {
	case "item/commandExecution/requestApproval":
		lines := nonEmpty(argStr(params, "command"), "")
		if cwd := argStr(params, "cwd"); cwd != "" {
			lines = append(lines, "目录："+cwd)
		}
		if reason := argStr(params, "reason"); reason != "" {
			lines = append(lines, "原因："+reason)
		}
		view = map[string]any{"kind": "tool", "tool": "Shell", "detail": clip(argStr(params, "command"), 300),
			"input": clip(strings.Join(lines, "\n"), 1500), "canAlways": true}
	case "item/fileChange/requestApproval":
		detail := argStr(params, "grantRoot")
		input := []string{}
		if reason := argStr(params, "reason"); reason != "" {
			input = append(input, reason)
		}
		if run != nil {
			for _, entry := range run.Items {
				if entry.Kind() == "tool" && entry.ID() == argStr(params, "itemId") {
					if d := argStr(entry.M, "detail"); d != "" {
						detail = d
					}
					if d := argStr(entry.M, "input"); d != "" {
						input = append(input, d)
					}
					break
				}
			}
		}
		view = map[string]any{"kind": "tool", "tool": "Edit", "detail": detail, "input": clip(strings.Join(input, "\n\n"), 1500), "canAlways": true}
	case "item/tool/requestUserInput":
		questions := []any{}
		if list, ok := params["questions"].([]any); ok {
			for i, q := range list {
				if i == 4 {
					break
				}
				qm, _ := q.(map[string]any)
				options := []any{}
				if opts, ok := qm["options"].([]any); ok {
					for j, o := range opts {
						if j == 8 {
							break
						}
						om, _ := o.(map[string]any)
						options = append(options, map[string]any{"label": clip(argStr(om, "label"), 120), "description": clip(argStr(om, "description"), 300)})
					}
				}
				questions = append(questions, map[string]any{"id": argStr(qm, "id"), "header": clip(argStr(qm, "header"), 40),
					"question": clip(argStr(qm, "question"), 400), "multiSelect": false, "options": options})
			}
		}
		view = map[string]any{"kind": "question", "questions": questions}
	}
	if view == nil || !codexOwnEvent(run, params) {
		switch method {
		case "item/commandExecution/requestApproval", "item/fileChange/requestApproval":
			p.reply(message["id"], map[string]any{"result": map[string]any{"decision": "decline"}})
		default:
			p.reply(message["id"], map[string]any{"error": map[string]any{"code": -32601, "message": "codex-cc 不支持这个请求。"}})
		}
		return
	}
	run.mu.Lock()
	run.Requests = append(run.Requests, &Request{ID: id, Method: method, RPCID: message["id"], View: view})
	run.mu.Unlock()
	run.Bump()
}

func (a *CodexAgent) Pending(req *Request) map[string]any {
	out := map[string]any{"id": req.ID}
	for k, v := range req.View {
		out[k] = v
	}
	return out
}

func (a *CodexAgent) Respond(run *Run, req *Request, args map[string]any) {
	p := procOfCodex(run)
	if p == nil {
		return
	}
	allow, hasAllow := args["allow"].(bool)
	always, _ := args["always"].(bool)
	if req.Method == "item/tool/requestUserInput" {
		answers := map[string]any{}
		questions, _ := req.View["questions"].([]any)
		raw, _ := args["answers"].(map[string]any)
		for _, q := range questions {
			qm, _ := q.(map[string]any)
			value := raw[argStr(qm, "question")]
			list := []string{}
			if hasAllow && !allow {
				list = []string{}
			} else if arr, ok := value.([]any); ok {
				for _, v := range arr {
					list = append(list, asString(v))
				}
			} else if value != nil {
				list = append(list, asString(value))
			}
			answers[argStr(qm, "id")] = map[string]any{"answers": list}
		}
		p.reply(req.RPCID, map[string]any{"result": map[string]any{"answers": answers}})
		return
	}
	decision := "decline"
	if hasAllow && allow {
		decision = "accept"
		if always {
			decision = "acceptForSession"
		}
	}
	p.reply(req.RPCID, map[string]any{"result": map[string]any{"decision": decision}})
}

func procOfCodex(r *Run) *codexProc {
	r.mu.Lock()
	defer r.mu.Unlock()
	p, _ := r.Proc.(*codexProc)
	return p
}

func (a *CodexAgent) Interrupt(r *Run) {
	p := procOfCodex(r)
	if p == nil {
		return
	}
	r.mu.Lock()
	threadID, turnID := r.ThreadID, r.CodexTurn
	r.mu.Unlock()
	if threadID != "" && turnID != "" {
		go func() {
			_, _ = a.rpc(p, "turn/interrupt", map[string]any{"threadId": threadID, "turnId": turnID}, 5*time.Second)
		}()
	}
	time.AfterFunc(3*time.Second, func() {
		r.mu.Lock()
		done := r.Done
		r.mu.Unlock()
		if !done && p.cmd.Process != nil {
			_ = p.cmd.Process.Kill()
		}
	})
}

func (a *CodexAgent) ensureThread(session Session, p *codexProc, r *Run) (map[string]any, error) {
	native, _ := session["native"].(map[string]any)
	entry, _ := native["codex"].(map[string]any)
	policy := codexPolicyOf(session)
	params := map[string]any{"cwd": argStr(session, "project"), "approvalPolicy": policy.approvalPolicy, "sandbox": policy.sandbox}
	if model := argStr(session, "model"); model != "" {
		params["model"] = model
	} else {
		params["model"] = nil
	}
	context := ""
	if a.projectContext != nil {
		context = a.projectContext(argStr(session, "project"))
	}
	contextState := "none"
	if context != "" {
		sum := sha256.Sum256([]byte(context))
		contextState = hex.EncodeToString(sum[:])
	}
	if entry == nil {
		full := copyMap(params)
		if context != "" {
			full["developerInstructions"] = context
		}
		started, err := a.rpc(p, "thread/start", full, 60*time.Second)
		if err != nil {
			return nil, err
		}
		thread, _ := started["thread"].(map[string]any)
		threadID := argStr(thread, "id")
		if native == nil {
			native = map[string]any{}
			session["native"] = native
		}
		native["codex"] = map[string]any{"id": threadID, "synced": 0, "context": contextState}
		p.threads[threadID] = true
		if model := argStr(started, "model"); model != "" {
			session["resolved"] = model
		}
		return native["codex"].(map[string]any), nil
	}
	threadID := argStr(entry, "id")
	if !p.threads[threadID] {
		full := copyMap(params)
		full["threadId"] = threadID
		full["excludeTurns"] = true
		resumed, err := a.rpc(p, "thread/resume", full, 60*time.Second)
		if err != nil {
			return nil, err
		}
		p.threads[threadID] = true
		if model := argStr(resumed, "model"); model != "" {
			session["resolved"] = model
		}
	}
	if _, has := entry["context"]; !has && context == "" {
		entry["context"] = contextState
	}
	if argStr(entry, "context") != contextState {
		update := context
		if update == "" {
			update = strings.Join([]string{
				"## Remote project binding",
				"",
				"This project no longer has a remote directory binding. Use the local working copy at " + argStr(session, "project") + ".",
			}, "\n")
		}
		_, err := a.rpc(p, "thread/inject_items", map[string]any{"threadId": threadID,
			"items": []any{map[string]any{"type": "message", "role": "developer", "content": []any{map[string]any{"type": "input_text", "text": update}}}}}, 60*time.Second)
		if err != nil {
			return nil, err
		}
		entry["context"] = contextState
	}
	return entry, nil
}

func (a *CodexAgent) catchUp(session Session, p *codexProc, native map[string]any, upto int) error {
	synced := int(number(native["synced"]))
	if synced >= upto {
		return nil
	}
	messages := messagesOf(session)
	end := upto
	if end > len(messages) {
		end = len(messages)
	}
	turns := a.eng.transcriptTurns(argStr(session, "id"), messages[synced:end], "codex", synced == 0, codexContextLimit)
	items := []any{}
	for _, turn := range turns {
		if argStr(turn, "role") == "user" {
			content := []any{}
			if images, ok := turn["images"].([]any); ok {
				for _, im := range images {
					imMap, _ := im.(map[string]any)
					content = append(content, map[string]any{"type": "input_image",
						"image_url": "data:" + argStr(imMap, "media_type") + ";base64," + argStr(imMap, "data")})
				}
			}
			text := argStr(turn, "text")
			if text == "" {
				text = "[图片]"
			}
			content = append(content, map[string]any{"type": "input_text", "text": text})
			items = append(items, map[string]any{"type": "message", "role": "user", "content": content})
		} else {
			items = append(items, map[string]any{"type": "message", "role": "assistant",
				"content": []any{map[string]any{"type": "output_text", "text": argStr(turn, "text")}}})
		}
	}
	if len(items) > 0 {
		if _, err := a.rpc(p, "thread/inject_items", map[string]any{"threadId": argStr(native, "id"), "items": items}, 60*time.Second); err != nil {
			return err
		}
	}
	native["synced"] = upto
	return nil
}

func (a *CodexAgent) StartTurn(r *Run, message Session) error {
	session := r.Session
	sessionID := argStr(session, "id")
	p := a.proc(sessionID)
	if p == nil {
		var err error
		p, err = a.start(argStr(session, "project"), sessionID)
		if err != nil {
			return err
		}
	}
	a.mu.Lock()
	p.run = r
	a.mu.Unlock()
	r.mu.Lock()
	r.Proc = p
	r.StreamItems = map[string]*Item{}
	r.mu.Unlock()

	native, err := a.ensureThread(session, p, r)
	if err != nil {
		return err
	}
	r.mu.Lock()
	r.ThreadID = argStr(native, "id")
	r.Model, _ = session["resolved"].(string)
	turn := r.Turn
	r.mu.Unlock()
	if err := a.catchUp(session, p, native, turn); err != nil {
		return err
	}
	r.mu.Lock()
	stopped := r.Stopped
	r.mu.Unlock()
	if stopped {
		go a.eng.FinishRun(r, 0)
		return nil
	}
	input := []any{}
	if images, ok := message["images"].([]any); ok && len(images) > 0 {
		folder := filepath.Join(a.uploads, sessionID, "codex-images")
		if err := os.MkdirAll(folder, 0o755); err != nil {
			return err
		}
		for _, raw := range images {
			im, _ := raw.(map[string]any)
			ext := imageTypesList[argStr(im, "media_type")]
			if ext == "" {
				ext = "png"
			}
			data, err := decodeBase64(argStr(im, "data"))
			if err != nil {
				continue
			}
			path := filepath.Join(folder, randomUUID()+"."+ext)
			if err := os.WriteFile(path, data, 0o644); err != nil {
				continue
			}
			input = append(input, map[string]any{"type": "localImage", "path": path})
		}
	}
	body := []string{}
	if t := argStr(message, "text"); t != "" {
		body = append(body, t)
	}
	if files, ok := message["files"].([]any); ok {
		for _, f := range files {
			if fm, ok := f.(map[string]any); ok {
				body = append(body, "[附件] "+argStr(fm, "path"))
			}
		}
	}
	if len(body) > 0 {
		input = append(input, map[string]any{"type": "text", "text": strings.Join(body, "\n"), "text_elements": []any{}})
	}
	policy := codexPolicyOf(session)
	params := map[string]any{"threadId": argStr(native, "id"), "input": input,
		"approvalPolicy": policy.approvalPolicy, "sandboxPolicy": policy.sandboxPolicy}
	if model := argStr(session, "model"); model != "" {
		params["model"] = model
	}
	if effort := argStr(session, "effort"); effort != "" {
		params["effort"] = effort
	}
	started, err := a.rpc(p, "turn/start", params, 60*time.Second)
	if err != nil {
		return err
	}
	r.mu.Lock()
	if r.CodexTurn == "" {
		if t, ok := started["turn"].(map[string]any); ok {
			r.CodexTurn = argStr(t, "id")
		}
	}
	r.mu.Unlock()
	return nil
}

// SendInput reports false: Codex has no mid-turn input in this app.
func (a *CodexAgent) SendInput(r *Run, message Session) bool { return false }

func (a *CodexAgent) Release(r *Run) {
	p := procOfCodex(r)
	if p == nil {
		return
	}
	sessionID := argStr(r.Session, "id")
	a.mu.Lock()
	p.run = nil
	current := a.procs[sessionID] == p
	a.mu.Unlock()
	if current {
		time.AfterFunc(claudeIdleTimeout, func() {
			if p.cmd.Process != nil {
				_ = p.cmd.Process.Kill()
			}
		})
	}
}

// SetOption only records the value: Codex reads its settings at the start of every turn.
func (a *CodexAgent) SetOption(s Session, option, value string, active bool) (string, error) {
	s[option] = value
	return value, nil
}

func (a *CodexAgent) Dispose(sessionID string) {
	if p := a.proc(sessionID); p != nil && p.cmd.Process != nil {
		_ = p.cmd.Process.Kill()
	}
}

func (a *CodexAgent) DisposeAll() {
	a.mu.Lock()
	all := make([]*codexProc, 0, len(a.procs))
	for _, p := range a.procs {
		all = append(all, p)
	}
	a.mu.Unlock()
	for _, p := range all {
		if p.cmd.Process != nil {
			_ = p.cmd.Process.Kill()
		}
	}
}

// Options lists modes, models and reasoning efforts from the Codex CLI.
func (a *CodexAgent) Options() map[string]any {
	a.cacheMu.Lock()
	cache := a.cache
	expired := cache == nil || timeNowMillis()-cache.at > 600_000
	a.cacheMu.Unlock()
	if expired {
		home, _ := os.UserHomeDir()
		if p, err := a.start(home, ""); err == nil {
			if result, err := a.rpc(p, "model/list", map[string]any{}, 30*time.Second); err == nil {
				list, _ := result["data"].([]any)
				filtered := []any{}
				for _, m := range list {
					if mm, ok := m.(map[string]any); ok && !truthy(mm["hidden"]) {
						filtered = append(filtered, mm)
					}
				}
				a.cacheMu.Lock()
				a.cache = &codexModels{at: timeNowMillis(), data: filtered}
				a.cacheMu.Unlock()
			}
			if p.cmd.Process != nil {
				_ = p.cmd.Process.Kill()
			}
		}
		a.cacheMu.Lock()
		cache = a.cache
		a.cacheMu.Unlock()
	}
	models := []any{map[string]any{"value": ""}}
	efforts := []string{""}
	seenEffort := map[string]bool{"": true}
	if cache != nil {
		for _, raw := range cache.data {
			m, _ := raw.(map[string]any)
			id := argStr(m, "id")
			label := firstNonEmpty(argStr(m, "displayName"), id)
			models = append(models, map[string]any{"value": id, "label": label, "hint": clip(argStr(m, "description"), 120)})
			if list, ok := m["supportedReasoningEfforts"].([]any); ok {
				for _, e := range list {
					em, _ := e.(map[string]any)
					v := argStr(em, "reasoningEffort")
					if v != "" && !seenEffort[v] {
						seenEffort[v] = true
						efforts = append(efforts, v)
					}
				}
			}
		}
	}
	return map[string]any{"modes": codexModes, "models": models, "efforts": efforts}
}

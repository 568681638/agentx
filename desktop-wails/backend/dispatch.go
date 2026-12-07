package backend

import (
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode/utf16"
)

var (
	imageTypes   = map[string]bool{"image/png": true, "image/jpeg": true, "image/gif": true, "image/webp": true}
	unsafeName   = regexp.MustCompile(`[^\p{L}\p{N}._-]`)
	fallbackOpts = map[string]string{"mode": "manual", "model": "", "effort": ""}
)

// agentOf returns the adapter for an id; unknown ids fall back to Claude like the Node build.
func (a *App) agentOf(id string) Agent {
	if id == "codex" {
		return a.Codex
	}
	return a.Claude
}

func (a *App) hasAgent(id string) bool { return id == "claude" || id == "codex" }

func safeName(name string) string {
	base := filepath.Base(name)
	base = unsafeName.ReplaceAllString(base, "_")
	if u := utf16.Encode([]rune(base)); len(u) > 80 {
		base = string(utf16.Decode(u[:80]))
	}
	if base == "" {
		return "file"
	}
	return base
}

// agentDefaultsFor starts a session from the agent's own configuration; the app only supplies a fallback.
func (a *App) agentDefaultsFor(agent, project string) map[string]string {
	out := map[string]string{}
	for k, v := range fallbackOpts {
		out[k] = v
	}
	if agent == "claude" {
		if mode := ClaudePermissionDefault(project); ClaudeValidate("mode", mode) {
			out["mode"] = mode
		}
	}
	return out
}

// switchAgent keeps each agent's settings in the session, so switching back restores them.
func (a *App) switchAgent(session Session, agent string) error {
	if !a.hasAgent(agent) {
		return errors.New("不支持的 agent。")
	}
	current := argStr(session, "agent")
	if current == agent {
		return nil
	}
	options, _ := session["options"].(map[string]any)
	if options == nil {
		options = map[string]any{}
		session["options"] = options
	}
	saved := map[string]any{"mode": session["mode"], "model": session["model"], "effort": session["effort"]}
	if v, ok := session["resolved"]; ok {
		saved["resolved"] = v
	}
	options[current] = saved
	prev, _ := options[agent].(map[string]any)
	defaults := a.agentDefaultsFor(agent, argStr(session, "project"))
	target := a.agentOf(agent)
	for option := range fallbackOpts {
		if v, ok := prev[option].(string); ok && target.Validate(option, v) {
			session[option] = v
		} else {
			session[option] = defaults[option]
		}
	}
	session["agent"] = agent
	if v, ok := prev["resolved"]; ok && truthy(v) {
		session["resolved"] = v
	} else {
		delete(session, "resolved")
	}
	return nil
}

// isSubmitting reports whether a send_message is still running for the session. The per-session
// lock is kept between calls, so its state, not its presence, is the answer.
func (a *App) isSubmitting(id string) bool {
	a.subMu.Lock()
	l := a.submissions[id]
	a.subMu.Unlock()
	if l == nil {
		return false
	}
	if l.TryLock() {
		l.Unlock()
		return false
	}
	return true
}

// submit serialises work per session, like submitMessage in server.mjs.
func (a *App) submit(id string, action func() (any, error)) (any, error) {
	a.subMu.Lock()
	l := a.submissions[id]
	if l == nil {
		l = &sync.Mutex{}
		a.submissions[id] = l
	}
	a.subMu.Unlock()
	l.Lock()
	defer l.Unlock()
	return action()
}

// startRun appends the user message and hands the turn to the agent; a failure to start ends the run with an error note.
func (a *App) startRun(session, message Session, queue []Session, version int64) {
	adapter := a.agentOf(argStr(session, "agent"))
	messages := append(messagesOf(session), message)
	session["messages"] = messages
	session["updated"] = time.Now().UnixMilli()
	run := NewRun(session, adapter, len(messages)-1, queue, version)
	a.Engine.Runs.Set(argStr(session, "id"), run)
	if err := a.Sessions.Save(session); err != nil {
		run.mu.Lock()
		run.SpawnError = err.Error()
		run.mu.Unlock()
		go a.Engine.FinishRun(run, 1)
		return
	}
	if err := adapter.StartTurn(run, message); err != nil {
		run.mu.Lock()
		run.SpawnError = err.Error()
		run.mu.Unlock()
		go a.Engine.FinishRun(run, 1)
	}
}

func (a *App) sendMessage(args map[string]any) (any, error) {
	text := strings.TrimSpace(argStr(args, "message"))
	images, _ := args["images"].([]any)
	files, _ := args["files"].([]any)
	if len(images) > 5 {
		return nil, errors.New("一次最多 5 个文件，单个不超过约 5 MB。")
	}
	for _, im := range images {
		m, _ := im.(map[string]any)
		data, ok := m["data"].(string)
		if !imageTypes[argStr(m, "media_type")] || !ok || len(data) > 8_000_000 {
			return nil, errors.New("一次最多 5 个文件，单个不超过约 5 MB。")
		}
	}
	if len(files) > 5 {
		return nil, errors.New("一次最多 5 个文件，每个不超过约 5 MB。")
	}
	for _, f := range files {
		m, _ := f.(map[string]any)
		name, ok1 := m["name"].(string)
		data, ok2 := m["data"].(string)
		if !ok1 || !ok2 || name == "" || len(data) > 7_000_000 {
			return nil, errors.New("一次最多 5 个文件，每个不超过约 5 MB。")
		}
	}
	if (text == "" && len(images) == 0 && len(files) == 0) || len(utf16.Encode([]rune(text))) > 32000 {
		return nil, errors.New("请输入 1 到 32000 字的消息。")
	}
	id := argStr(args, "id")
	newSession := id == ""
	if newSession {
		id = randomUUID()
	}
	if agent := argStr(args, "agent"); agent != "" && !a.hasAgent(agent) {
		return nil, errors.New("不支持的 agent。")
	}

	return a.submit(id, func() (any, error) {
		a.subMu.Lock()
		busy := a.settings[id]
		a.subMu.Unlock()
		if busy {
			return nil, errors.New("会话设置正在更新。")
		}
		var loaded Session
		if !newSession {
			s, err := a.Sessions.Load(id)
			if err != nil {
				return nil, err
			}
			loaded = s
		} else {
			project, err := ResolveProject(argStr(args, "project"))
			if err != nil {
				return nil, err
			}
			agent := argStr(args, "agent")
			if agent == "" {
				agent = "claude"
			}
			title := jsSlice(text, 60)
			if title == "" {
				title = "[文件]"
			}
			defaults := a.agentDefaultsFor(agent, project)
			loaded = Session{"version": 2, "id": id, "project": project, "title": title, "agent": agent,
				"mode": defaults["mode"], "model": defaults["model"], "effort": defaults["effort"],
				"options": map[string]any{}, "native": map[string]any{}, "messages": []any{}}
		}
		target := a.agentOf(firstNonEmpty(argStr(args, "agent"), argStr(loaded, "agent")))
		for _, opt := range []string{"mode", "model", "effort"} {
			if v, ok := args[opt].(string); ok && !target.Validate(opt, v) {
				return nil, errors.New(map[string]string{"mode": "不支持的权限模式。", "model": "不支持的模型。", "effort": "不支持的思考强度。"}[opt])
			}
		}
		saved := []any{}
		if len(files) > 0 {
			folder := filepath.Join(a.Store.Uploads(), id)
			if err := os.MkdirAll(folder, 0o755); err != nil {
				return nil, err
			}
			for _, f := range files {
				m, _ := f.(map[string]any)
				raw, err := base64.StdEncoding.DecodeString(argStr(m, "data"))
				if err != nil {
					return nil, errors.New("附件内容无效。")
				}
				path := filepath.Join(folder, randomUUID()+"-"+safeName(argStr(m, "name")))
				if err := os.WriteFile(path, raw, 0o644); err != nil {
					return nil, err
				}
				saved = append(saved, map[string]any{"name": jsSlice(argStr(m, "name"), 120), "path": path})
			}
		}
		turn := Session{"role": "user", "text": text}
		if len(images) > 0 {
			turn["images"] = images
		}
		if len(saved) > 0 {
			turn["files"] = saved
		}

		// A reply may be in progress; its in-memory session is newer than the file.
		run := a.Engine.Runs.Get(id)
		session := loaded
		if run != nil {
			run.mu.Lock()
			newer := !run.Done || len(messagesOf(run.Session)) > len(messagesOf(loaded))
			run.mu.Unlock()
			if newer {
				session = run.Session
			}
		}
		a.subMu.Lock()
		busy = a.settings[id]
		a.subMu.Unlock()
		if busy {
			return nil, errors.New("会话设置正在更新。")
		}
		if run != nil {
			run.mu.Lock()
			running := !run.Done
			run.mu.Unlock()
			if running {
				if run.Adapter.SendInput(run, turn) {
					run.mu.Lock()
					snapshot := run.Session
					run.mu.Unlock()
					_ = a.Sessions.Save(snapshot)
					run.Bump()
					return map[string]any{"id": id, "queued": false, "steered": true}, nil
				}
				run.mu.Lock()
				run.Queue = append(run.Queue, turn)
				run.mu.Unlock()
				run.Bump()
				return map[string]any{"id": id, "queued": true}, nil
			}
		}
		if v := argStr(args, "agent"); v != "" {
			if err := a.switchAgent(session, v); err != nil {
				return nil, err
			}
		}
		for _, opt := range []string{"mode", "effort"} {
			if v, ok := args[opt].(string); ok {
				session[opt] = v
			}
		}
		if v, ok := args["model"].(string); ok {
			if v != argStr(session, "model") {
				session["model"] = v
				delete(session, "resolved")
			}
		}
		var version int64
		if run != nil {
			version = run.Version.Load() + 1
		}
		a.startRun(session, turn, nil, version)
		return map[string]any{"id": id, "queued": false}, nil
	})
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

func (a *App) answerPermission(args map[string]any) (any, error) {
	run := a.Engine.Runs.Get(argStr(args, "id"))
	if run == nil {
		return nil, errors.New("这个请求已失效。")
	}
	run.mu.Lock()
	req := run.FindRequest(argStr(args, "request"))
	done := run.Done
	run.mu.Unlock()
	if done || req == nil {
		return nil, errors.New("这个请求已失效。")
	}
	run.Adapter.Respond(run, req, args)
	run.mu.Lock()
	run.DeleteRequest(req.ID)
	run.mu.Unlock()
	run.Bump()
	return map[string]any{}, nil
}

func (a *App) stop(name string, args map[string]any) (any, error) {
	turn, hasTurn := argInt(args, "turn")
	if name == "stop_turn" && (!hasTurn || turn < 0) {
		return nil, errors.New("无法识别要停止的回复。")
	}
	run := a.Engine.Runs.Get(argStr(args, "id"))
	if run == nil {
		return map[string]any{"stopped": false}, nil
	}
	run.mu.Lock()
	if run.Finishing || (name == "stop_turn" && run.Turn != turn) {
		run.mu.Unlock()
		return map[string]any{"stopped": false}, nil
	}
	if run.Stopped {
		run.mu.Unlock()
		return map[string]any{"stopped": true}, nil
	}
	run.Stopped = true
	run.Requests = nil
	run.mu.Unlock()
	run.Bump()
	run.Adapter.Interrupt(run)
	return map[string]any{"stopped": true}, nil
}

func (a *App) setSessionOption(args map[string]any) (any, error) {
	id, option, value := argStr(args, "id"), argStr(args, "option"), argStr(args, "value")
	if option != "agent" && option != "mode" && option != "model" && option != "effort" {
		return nil, errors.New("不支持的会话设置。")
	}
	a.subMu.Lock()
	if a.settings[id] {
		a.subMu.Unlock()
		return nil, errors.New("会话设置正在更新。")
	}
	a.settings[id] = true
	a.subMu.Unlock()
	defer func() {
		a.subMu.Lock()
		delete(a.settings, id)
		a.subMu.Unlock()
	}()

	run := a.Engine.Runs.Get(id)
	active := false
	if run != nil {
		run.mu.Lock()
		active = !run.Done
		run.mu.Unlock()
	}
	var session Session
	if active {
		session = run.Session
	} else {
		s, err := a.Sessions.Load(id)
		if err != nil {
			return nil, err
		}
		session = s
	}
	if option == "agent" {
		if active {
			return nil, errors.New("回复进行中，暂时不能切换 agent。")
		}
		if err := a.switchAgent(session, value); err != nil {
			return nil, err
		}
	} else {
		adapter := a.agentOf(argStr(session, "agent"))
		if !adapter.Validate(option, value) {
			return nil, errors.New("不支持的会话设置。")
		}
		if _, err := adapter.SetOption(session, option, value, active); err != nil {
			return nil, err
		}
		if option == "model" {
			delete(session, "resolved")
		}
	}
	if err := a.Sessions.Save(session); err != nil {
		return nil, err
	}
	out := map[string]any{"agent": session["agent"], "mode": session["mode"], "model": session["model"], "effort": session["effort"]}
	if v, ok := session["resolved"]; ok {
		out["resolved"] = v
	}
	return out, nil
}

func (a *App) listAgents() (any, error) {
	claude := map[string]any{"id": "claude", "label": "Claude Code", "modes": claudeModes, "models": ClaudeModelChoices(),
		"efforts": claudeEfforts, "steer": true, "defaults": map[string]any{"mode": ClaudePermissionDefault("")}}
	out := []any{claude}
	// The Codex model list comes from its CLI; a failure there must not hide the agent.
	func() {
		defer func() { _ = recover() }()
		opts := a.Codex.Options()
		codex := map[string]any{"id": "codex", "label": "Codex", "modes": opts["modes"], "models": opts["models"], "efforts": opts["efforts"]}
		out = append(out, codex)
	}()
	return map[string]any{"agents": out}, nil
}

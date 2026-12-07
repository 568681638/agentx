package backend

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"
)

func (a *ClaudeAgent) ID() string    { return "claude" }
func (a *ClaudeAgent) Label() string { return "Claude Code" }

func (a *ClaudeAgent) Validate(option, value string) bool { return ClaudeValidate(option, value) }

// StartTurn writes the user message to the session's CLI process, starting or restarting it when needed.
// TODO: catchUp (append turns Claude has not seen to its native transcript) before resuming.
// catchUp appends the turns Claude has not seen to its native transcript, so --resume continues with them.
func (a *ClaudeAgent) catchUp(session Session, upto int) error {
	native, _ := session["native"].(map[string]any)
	entry, _ := native["claude"].(map[string]any)
	synced := 0
	if entry != nil {
		synced = int(number(entry["synced"]))
	}
	if synced >= upto {
		return nil
	}
	fresh := entry == nil
	messages := messagesOf(session)
	end := upto
	if end > len(messages) {
		end = len(messages)
	}
	turns := a.eng.transcriptTurns(argStr(session, "id"), messages[synced:end], "claude", fresh, 600_000)
	id := argStr(session, "id")
	if entry != nil {
		if v := argStr(entry, "id"); v != "" {
			id = v
		}
	}
	if fresh {
		for _, f := range claudeNativeFiles() {
			if f.ID == id {
				id = randomUUID()
				break
			}
		}
	}
	if len(turns) > 0 {
		a.stopProc(argStr(session, "id"))
		path := claudeTranscriptFile(argStr(session, "project"), id)
		parent := ""
		if !fresh {
			parent = lastTranscriptUUID(path)
		}
		lines := []string{}
		if fresh {
			title, _ := marshalJSON(map[string]any{"type": "custom-title", "customTitle": argStr(session, "title"), "sessionId": id})
			lines = append(lines, string(title))
		}
		for _, turn := range turns {
			uuid := randomUUID()
			text := argStr(turn, "text")
			if text == "" {
				text = "[图片]"
			}
			var content any = text
			if argStr(turn, "role") == "user" {
				if images, ok := turn["images"].([]any); ok && len(images) > 0 {
					blocks := []any{}
					for _, im := range images {
						imMap, _ := im.(map[string]any)
						blocks = append(blocks, map[string]any{"type": "image", "source": map[string]any{
							"type": "base64", "media_type": argStr(imMap, "media_type"), "data": argStr(imMap, "data")}})
					}
					content = append(blocks, map[string]any{"type": "text", "text": text})
				}
			}
			var message map[string]any
			if argStr(turn, "role") == "user" {
				message = map[string]any{"role": "user", "content": content}
			} else {
				message = map[string]any{"id": "msg_" + strings.ReplaceAll(randomUUID(), "-", ""), "type": "message",
					"role": "assistant", "model": "<synthetic>",
					"content":     []any{map[string]any{"type": "text", "text": text}},
					"stop_reason": "end_turn", "stop_sequence": nil,
					"usage": map[string]any{"input_tokens": 0, "output_tokens": 0, "cache_creation_input_tokens": 0, "cache_read_input_tokens": 0}}
			}
			line, _ := marshalJSON(map[string]any{"parentUuid": parent, "isSidechain": false, "type": argStr(turn, "role"),
				"message": message, "uuid": uuid, "timestamp": time.Now().UTC().Format(time.RFC3339Nano),
				"userType": "external", "entrypoint": "sdk-cli", "cwd": argStr(session, "project"), "sessionId": id})
			lines = append(lines, string(line))
			parent = uuid
		}
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return err
		}
		f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
		if err != nil {
			return err
		}
		if _, err := f.WriteString(strings.Join(lines, "\n") + "\n"); err != nil {
			f.Close()
			return err
		}
		f.Close()
	} else if fresh {
		return nil
	}
	if native == nil {
		native = map[string]any{}
		session["native"] = native
	}
	native["claude"] = map[string]any{"id": id, "synced": upto}
	return nil
}

// claudeTranscriptFile is the native transcript path for a project and session id.
func claudeTranscriptFile(project, id string) string {
	escaped := strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') {
			return r
		}
		return '-'
	}, project)
	return filepath.Join(claudeHome(), "projects", escaped, id+".jsonl")
}

// lastTranscriptUUID returns the uuid of the last ordinary entry, used as the parent of appended turns.
func lastTranscriptUUID(path string) string {
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	lines := strings.Split(string(data), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		var entry map[string]any
		if decodeJSON([]byte(lines[i]), &entry) == nil && entry != nil {
			if uuid := argStr(entry, "uuid"); uuid != "" && !truthy(entry["isSidechain"]) {
				return uuid
			}
		}
	}
	return ""
}

// stopProc kills and forgets a session's CLI process.
func (a *ClaudeAgent) stopProc(sessionID string) {
	a.mu.Lock()
	p := a.procs[sessionID]
	delete(a.procs, sessionID)
	a.mu.Unlock()
	if p != nil && p.cmd.Process != nil {
		_ = p.cmd.Process.Kill()
	}
}

func (a *ClaudeAgent) StartTurn(r *Run, message Session) error {
	session := r.Session
	sessionID := argStr(session, "id")
	r.mu.Lock()
	turn := r.Turn
	r.mu.Unlock()
	if err := a.catchUp(session, turn); err != nil {
		return err
	}
	context := ""
	if a.projectContext != nil {
		context = a.projectContext(argStr(session, "project"))
	}
	// The CLI reads --append-system-prompt only at start, so a changed remote binding restarts the process.
	p := a.proc(sessionID)
	if p != nil && (p.key != claudeConfigKey(session) || p.context != context) {
		a.mu.Lock()
		p.run = nil
		delete(a.procs, sessionID)
		a.mu.Unlock()
		_ = p.cmd.Process.Kill()
		p = nil
	}
	a.cancelIdle(p)
	if p == nil {
		native, _ := session["native"].(map[string]any)
		var err error
		p, err = a.launch(session, native["claude"] != nil, "", context)
		if err != nil {
			return err
		}
	}
	a.mu.Lock()
	p.run = r
	a.mu.Unlock()
	r.mu.Lock()
	r.Proc = p
	stopped := r.Stopped
	if !stopped {
		r.Inputs = append(r.Inputs, runInput{Message: message})
	}
	r.mu.Unlock()
	if stopped {
		go a.eng.FinishRun(r, 0)
		return nil
	}
	if err := p.write(map[string]any{"type": "user", "message": map[string]any{"role": "user", "content": claudeUserContent(message)}}); err != nil {
		a.mu.Lock()
		if a.procs[sessionID] == p {
			delete(a.procs, sessionID)
		}
		a.mu.Unlock()
		_ = p.cmd.Process.Kill()
		r.mu.Lock()
		r.SpawnError = "无法向 Claude Code 发送消息。"
		r.mu.Unlock()
		go a.eng.FinishRun(r, 1)
	}
	return nil
}

func procOf(r *Run) *claudeProc {
	r.mu.Lock()
	defer r.mu.Unlock()
	p, _ := r.Proc.(*claudeProc)
	return p
}

// SendInput steers a running turn: the message is written now and shown in the queue until the CLI replays it.
func (a *ClaudeAgent) SendInput(r *Run, message Session) bool {
	p := procOf(r)
	r.mu.Lock()
	busy := r.Done || r.Finishing
	r.mu.Unlock()
	if p == nil || busy {
		return false
	}
	if err := p.write(map[string]any{"type": "user", "message": map[string]any{"role": "user", "content": claudeUserContent(message)}}); err != nil {
		return false
	}
	r.mu.Lock()
	r.Inputs = append(r.Inputs, runInput{Message: message, Steered: true})
	r.Steered = append(r.Steered, message)
	r.mu.Unlock()
	return true
}

// Release detaches the finished run from the process and lets the process idle out.
func (a *ClaudeAgent) Release(r *Run) {
	p := procOf(r)
	if p == nil {
		return
	}
	sessionID := argStr(r.Session, "id")
	a.mu.Lock()
	p.run = nil
	current := a.procs[sessionID] == p
	a.mu.Unlock()
	if current {
		a.scheduleIdle(p)
	}
}

func clipMap(m map[string]any, key string, limit int) string { return clipAny(m[key], limit) }

// Pending builds the permission card for a request, like pending in claude.mjs.
func (a *ClaudeAgent) Pending(req *Request) map[string]any {
	input, _ := req.Input["input"].(map[string]any)
	if input == nil {
		input = map[string]any{}
	}
	tool := argStr(req.Input, "display_name")
	if tool == "" {
		tool = argStr(req.Input, "tool_name")
	}
	suggestions, _ := req.Input["permission_suggestions"].([]any)
	card := map[string]any{"id": req.ID, "toolUseId": req.Input["tool_use_id"], "tool": tool, "canAlways": len(suggestions) > 0}
	switch argStr(req.Input, "tool_name") {
	case "AskUserQuestion":
		card["kind"] = "question"
		questions := []any{}
		list, _ := input["questions"].([]any)
		for i, q := range list {
			if i == 4 {
				break
			}
			qm, _ := q.(map[string]any)
			options := []any{}
			opts, _ := qm["options"].([]any)
			for j, o := range opts {
				if j == 8 {
					break
				}
				om, _ := o.(map[string]any)
				options = append(options, map[string]any{"label": clipMap(om, "label", 120), "description": clipMap(om, "description", 300)})
			}
			questions = append(questions, map[string]any{"header": clipMap(qm, "header", 40), "question": clipMap(qm, "question", 400),
				"multiSelect": truthy(qm["multiSelect"]), "options": options})
		}
		card["questions"] = questions
	case "ExitPlanMode":
		card["kind"] = "plan"
		card["plan"] = clipMap(input, "plan", 8000)
	default:
		card["kind"] = "tool"
		detail := firstSet(input, "command", "file_path", "pattern", "path", "url")
		card["detail"] = clipAny(detail, 300)
		pretty, _ := indentJSON(input)
		card["input"] = clip(pretty, 1500)
	}
	return card
}

// Respond answers a permission or question card by writing a control_response.
func (a *ClaudeAgent) Respond(r *Run, req *Request, args map[string]any) {
	p := procOf(r)
	if p == nil {
		return
	}
	allow, hasAllow := args["allow"].(bool)
	always, _ := args["always"].(bool)
	input := req.Input["input"]
	suggestions, _ := req.Input["permission_suggestions"].([]any)
	var response map[string]any
	if argStr(req.Input, "tool_name") == "AskUserQuestion" {
		given := map[string]any{}
		answers, _ := args["answers"].(map[string]any)
		for question, value := range answers {
			if list, ok := value.([]any); ok {
				texts := []string{}
				for _, v := range list {
					texts = append(texts, asString(v))
				}
				given[question] = strings.Join(texts, ", ")
			} else {
				given[question] = asString(value)
			}
		}
		if hasAllow && !allow {
			response = map[string]any{"behavior": "deny", "message": "用户没有回答这个问题。"}
		} else {
			updated := map[string]any{}
			if im, ok := input.(map[string]any); ok {
				for k, v := range im {
					updated[k] = v
				}
			}
			updated["answers"] = given
			response = map[string]any{"behavior": "allow", "updatedInput": updated}
		}
	} else if hasAllow && allow {
		response = map[string]any{"behavior": "allow", "updatedInput": input}
		if always && len(suggestions) > 0 {
			response["updatedPermissions"] = suggestions
		}
	} else {
		response = map[string]any{"behavior": "deny", "message": "用户拒绝了这次操作。"}
	}
	_ = p.write(map[string]any{"type": "control_response", "response": map[string]any{"subtype": "success", "request_id": req.ID, "response": response}})
}

// Interrupt asks the CLI to stop the turn and kills the process if it has not finished after 3 seconds.
func (a *ClaudeAgent) Interrupt(r *Run) {
	p := procOf(r)
	if p == nil {
		return
	}
	_ = p.write(map[string]any{"type": "control_request", "request_id": randomUUID(), "request": map[string]any{"subtype": "interrupt"}})
	time.AfterFunc(3*time.Second, func() {
		r.mu.Lock()
		done := r.Done
		r.mu.Unlock()
		if !done {
			_ = p.cmd.Process.Kill()
		}
	})
}

// SetOption applies a session setting to the running CLI when it was started with the current settings.
func (a *ClaudeAgent) SetOption(s Session, option, value string, active bool) (string, error) {
	p := a.proc(argStr(s, "id"))
	if active && p == nil {
		return "", errors.New("Claude Code 进程已结束，请稍后重试。")
	}
	if p != nil && p.key == claudeConfigKey(s) {
		var request map[string]any
		switch option {
		case "mode":
			mode := value
			if value == "manual" {
				mode = "default"
			}
			request = map[string]any{"subtype": "set_permission_mode", "mode": mode}
		case "model":
			model := value
			if model == "" {
				model = "default"
			}
			request = map[string]any{"subtype": "set_model", "model": model}
		case "effort":
			var level any = value
			if value == "" {
				level = nil
			}
			request = map[string]any{"subtype": "apply_flag_settings", "settings": map[string]any{"effortLevel": level}}
		}
		applied, err := a.sendControl(p, request, 8*time.Second)
		if err != nil {
			return "", err
		}
		previous := claudeConfigKey(s)
		actual := value
		if option == "mode" {
			if m, ok := applied["mode"].(string); ok {
				actual = m
				if m == "default" {
					actual = "manual"
				}
			}
		}
		s[option] = actual
		if p.key == previous {
			p.key = claudeConfigKey(s)
		}
		return actual, nil
	}
	if active {
		return "", errors.New("Claude Code 进程正在启动，请稍后重试。")
	}
	s[option] = value
	return value, nil
}

func (a *ClaudeAgent) Dispose(sessionID string) {
	if p := a.proc(sessionID); p != nil {
		_ = p.cmd.Process.Kill()
	}
}

func (a *ClaudeAgent) DisposeAll() {
	a.mu.Lock()
	procs := make([]*claudeProc, 0, len(a.procs))
	for _, p := range a.procs {
		procs = append(procs, p)
	}
	a.mu.Unlock()
	for _, p := range procs {
		_ = p.cmd.Process.Kill()
	}
}

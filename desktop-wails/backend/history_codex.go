package backend

import (
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

func codexHome() string {
	if dir := os.Getenv("CODEX_HOME"); dir != "" {
		return dir
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".codex")
}

var codexInjected = regexp.MustCompile(`^(?:<(?:environment_context|user_instructions|permissions instructions|turn_aborted|collaboration_mode|skill|subagent_notification|user_shell_command)\b|# AGENTS\.md instructions)`)
var codexIDPattern = regexp.MustCompile(`(?i)([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.jsonl$`)

// codexSessionFiles walks sessions/ and archived_sessions/, newest first.
func codexSessionFiles() []nativeFile {
	out := []nativeFile{}
	var walk func(dir string)
	walk = func(dir string) {
		entries, err := os.ReadDir(dir)
		if err != nil {
			return
		}
		for _, e := range entries {
			p := filepath.Join(dir, e.Name())
			if e.IsDir() {
				walk(p)
				continue
			}
			m := codexIDPattern.FindStringSubmatch(e.Name())
			if m == nil {
				continue
			}
			info, err := e.Info()
			if err != nil || info.Size() == 0 {
				continue
			}
			out = append(out, nativeFile{ID: strings.ToLower(m[1]), Path: p, Updated: info.ModTime().UnixMilli()})
		}
	}
	walk(filepath.Join(codexHome(), "sessions"))
	walk(filepath.Join(codexHome(), "archived_sessions"))
	sort.SliceStable(out, func(i, j int) bool { return out[i].Updated > out[j].Updated })
	return out
}

func codexThreadNames() map[string]string {
	names := map[string]string{}
	data, err := os.ReadFile(filepath.Join(codexHome(), "session_index.jsonl"))
	if err != nil {
		return names
	}
	for _, line := range strings.Split(string(data), "\n") {
		var entry struct {
			ID   string `json:"id"`
			Name string `json:"thread_name"`
		}
		if decodeJSON([]byte(line), &entry) == nil && entry.ID != "" && strings.TrimSpace(entry.Name) != "" {
			names[strings.ToLower(entry.ID)] = strings.TrimSpace(entry.Name)
		}
	}
	return names
}

func codexTextOf(content any) string {
	parts, _ := content.([]any)
	texts := []string{}
	for _, p := range parts {
		if pm, ok := p.(map[string]any); ok {
			if t, ok := pm["text"].(string); ok {
				texts = append(texts, t)
			}
		}
	}
	return strings.TrimSpace(strings.Join(texts, "\n\n"))
}

// codexOutput splits a tool output into text and image URLs.
func codexOutput(output any) (string, []string) {
	parts := output
	if m, ok := parts.(map[string]any); ok {
		if v, has := m["content"]; has {
			parts = v
		} else if v, has := m["output"]; has {
			parts = v
		}
	}
	if s, ok := parts.(string); ok {
		var parsed []any
		if decodeJSON([]byte(s), &parsed) == nil {
			parts = parsed
		}
	}
	if arr, ok := parts.([]any); ok {
		texts := []string{}
		images := []string{}
		for _, p := range arr {
			pm, _ := p.(map[string]any)
			if t, ok := pm["text"].(string); ok {
				texts = append(texts, t)
			}
			if argStr(pm, "type") == "image" || argStr(pm, "type") == "input_image" {
				if u, ok := pm["image_url"].(string); ok {
					images = append(images, u)
				} else if u, ok := pm["url"].(string); ok {
					images = append(images, u)
				}
			}
		}
		return strings.TrimSpace(strings.Join(texts, "\n")), images
	}
	if s, ok := parts.(string); ok {
		return s, nil
	}
	return "", nil
}

func codexToolInput(item map[string]any) any {
	if argStr(item, "type") == "local_shell_call" {
		action, _ := item["action"].(map[string]any)
		if cmd, ok := action["command"]; ok {
			return cmd
		}
		return action
	}
	if v, ok := item["arguments"]; ok {
		return v
	}
	if v, ok := item["input"]; ok {
		return v
	}
	action, _ := item["action"].(map[string]any)
	return action["command"]
}

func parsedInput(input any) any {
	s, ok := input.(string)
	if !ok {
		return input
	}
	var v any
	if decodeJSON([]byte(s), &v) == nil {
		return v
	}
	return s
}

func codexToolDetail(input any) string {
	value, _ := parsedInput(input).(map[string]any)
	for _, key := range []string{"command", "cmd", "file_path", "path", "query", "prompt"} {
		if s, ok := value[key].(string); ok && s != "" {
			return clip(firstLine(s), 200)
		}
	}
	if s, ok := input.(string); ok {
		return clip(firstLine(s), 200)
	}
	data, _ := marshalJSON(input)
	return clip(firstLine(string(data)), 200)
}

// readCodexChat reads a native rollout into unified messages.
func readCodexChat(file nativeFile, names map[string]string, summary bool) *importedChat {
	messages := []any{}
	tools := map[string]*Item{}
	var current map[string]any
	project, firstPrompt, model := "", "", ""
	flush := func() {
		if current == nil {
			return
		}
		items := itemsOfMessage(current)
		texts := []string{}
		for _, it := range items {
			if it.Kind() == "text" {
				texts = append(texts, it.Text())
			}
		}
		current["text"] = strings.TrimSpace(strings.Join(texts, "\n\n"))
		if len(items) > 0 || current["text"] != "" {
			messages = append(messages, current)
		}
		current = nil
	}
	assistant := func() map[string]any {
		if current == nil {
			current = map[string]any{"role": "assistant", "agent": "codex", "items": []*Item{}, "text": ""}
			if model != "" {
				current["model"] = model
			}
		}
		return current
	}
	_ = eachJSONL(file.Path, func(entry map[string]any) {
		item, _ := entry["payload"].(map[string]any)
		if item == nil {
			return
		}
		switch argStr(entry, "type") {
		case "session_meta":
			if cwd, ok := item["cwd"].(string); ok && filepath.IsAbs(cwd) {
				if len(cwd) > 1 && cwd[0] >= 'a' && cwd[0] <= 'z' && cwd[1] == ':' {
					cwd = strings.ToUpper(cwd[:1]) + cwd[1:]
				}
				project = cwd
			}
			return
		case "turn_context":
			if m, ok := item["model"].(string); ok {
				model = m
			}
			return
		case "response_item":
		default:
			return
		}
		kind := argStr(item, "type")
		if kind == "message" && argStr(item, "role") == "user" {
			text := codexTextOf(item["content"])
			images := []any{}
			if arr, ok := item["content"].([]any); ok {
				for _, p := range arr {
					pm, _ := p.(map[string]any)
					if t := argStr(pm, "type"); t == "input_image" || t == "local_image" {
						images = append(images, pm)
					}
				}
			}
			if text == "" && len(images) == 0 {
				return
			}
			if codexInjected.MatchString(text) {
				return
			}
			if firstPrompt == "" {
				label := text
				if label == "" {
					label = "[图片]"
				}
				firstPrompt = jsSlice(strings.Join(strings.Fields(label), " "), 80)
			}
			if summary && project != "" {
				return
			}
			parsed := []any{}
			for _, raw := range images {
				pm, _ := raw.(map[string]any)
				url := argStr(pm, "image_url")
				m := regexp.MustCompile(`^data:([^;,]+);base64,(.+)$`).FindStringSubmatch(url)
				if m != nil && jsLen(m[2]) <= 8_000_000 {
					parsed = append(parsed, map[string]any{"media_type": m[1], "data": m[2]})
				}
			}
			if summary {
				return
			}
			flush()
			msg := map[string]any{"role": "user", "text": text}
			if len(parsed) > 0 {
				msg["images"] = parsed
			}
			messages = append(messages, msg)
			return
		}
		if summary || len(messages) == 0 {
			return
		}
		switch kind {
		case "message":
			if argStr(item, "role") != "assistant" {
				return
			}
			if text := codexTextOf(item["content"]); text != "" {
				a := assistant()
				a["items"] = append(itemsOfMessage(a), NewItem(map[string]any{"type": "text", "text": text}))
			}
		case "reasoning":
			parts, _ := item["summary"].([]any)
			if len(parts) == 0 {
				parts, _ = item["content"].([]any)
			}
			texts := []string{}
			for _, p := range parts {
				if pm, ok := p.(map[string]any); ok {
					if t, ok := pm["text"].(string); ok {
						texts = append(texts, t)
					}
				}
			}
			if text := strings.TrimSpace(strings.Join(texts, "\n\n")); text != "" {
				a := assistant()
				a["items"] = append(itemsOfMessage(a), NewItem(map[string]any{"type": "thinking", "text": text, "id": randomUUID()}))
			}
		case "function_call", "custom_tool_call", "local_shell_call", "mcp_tool_call", "web_search_call":
			rawInput := codexToolInput(item)
			if kind == "web_search_call" {
				if v, ok := item["action"]; ok {
					rawInput = v
				} else if v, ok := item["query"]; ok {
					rawInput = v
				}
			}
			name, _ := item["name"].(string)
			if name == "" {
				switch kind {
				case "local_shell_call":
					name = "shell"
				case "web_search_call":
					name = "WebSearch"
				default:
					name = "tool"
				}
			}
			id := argStr(item, "call_id")
			if id == "" {
				id = argStr(item, "id")
			}
			if id == "" {
				id = randomUUID()
			}
			m := map[string]any{"type": "tool", "id": id, "name": name, "detail": codexToolDetail(rawInput)}
			if s, ok := rawInput.(string); ok {
				m["input"] = clip(s, 4000)
			} else {
				data, _ := indentJSON(rawInput)
				m["input"] = clip(data, 4000)
			}
			item2 := NewItem(m)
			item2.Raw = map[string]any{"input": parsedInput(rawInput)}
			tools[id] = item2
			a := assistant()
			a["items"] = append(itemsOfMessage(a), item2)
		case "function_call_output", "custom_tool_call_output":
			tool := tools[argStr(item, "call_id")]
			if tool == nil {
				return
			}
			text, images := codexOutput(item["output"])
			tool.M["result"] = clip(text, 20000)
			isError := false
			if m := regexp.MustCompile(`"exit_code"\s*:\s*(-?\d+)`).FindStringSubmatch(text); m != nil && m[1] != "0" {
				isError = true
			}
			tool.M["isError"] = isError
			if tool.Raw != nil {
				result := text
				if len(images) > 0 {
					result += "\n[" + itoa(len(images)) + " 张图片]"
				}
				tool.Raw["result"] = result
				tool.Raw["isError"] = isError
			}
			if !isError && len(images) > 0 {
				tool.M["hideResult"] = true
			}
			sources := []map[string]any{}
			for _, url := range images {
				m := regexp.MustCompile(`^data:([^;,]+);base64,(.+)$`).FindStringSubmatch(url)
				if m != nil {
					sources = append(sources, map[string]any{"source": map[string]any{"type": "base64", "media_type": m[1], "data": m[2]}})
				}
			}
			if len(sources) > 0 {
				tool.M["toolImages"] = sources
			}
		}
	})
	flush()
	if firstPrompt == "" || project == "" {
		return nil
	}
	title := names[file.ID]
	if title == "" {
		title = firstPrompt
	}
	title = jsSlice(title, 80)
	return &importedChat{ID: file.ID, Title: title, Project: project, Updated: file.Updated, Messages: messages}
}

func (a *App) listHistoryCodex(query string) (any, error) {
	names := codexThreadNames()
	term := jsSlice(strings.ToLower(strings.TrimSpace(query)), 200)
	owned := a.ownedNativeIDs("codex")
	sessions := []any{}
	for _, file := range codexSessionFiles() {
		if owned[file.ID] {
			continue
		}
		chat := readCodexChat(file, names, true)
		if chat == nil {
			continue
		}
		if term != "" && !strings.Contains(strings.ToLower(chat.Title), term) &&
			!strings.Contains(strings.ToLower(chat.Project), term) && !strings.Contains(strings.ToLower(chat.ID), term) {
			continue
		}
		if len(sessions) == 80 {
			return map[string]any{"sessions": sessions, "hasMore": true}, nil
		}
		sessions = append(sessions, map[string]any{"id": chat.ID, "title": chat.Title, "project": chat.Project, "updated": chat.Updated})
	}
	return map[string]any{"sessions": sessions, "hasMore": false}, nil
}

func (a *App) importCodexSession(id string) (any, error) {
	if !nativeIDPattern.MatchString(id) {
		return nil, errors.New("无效的会话 ID。")
	}
	id = strings.ToLower(id)
	if _, err := a.Sessions.Load(id); err == nil {
		return map[string]any{"id": id, "imported": false}, nil
	}
	if a.ownedNativeIDs("codex")[id] {
		return map[string]any{"id": id, "imported": false}, nil
	}
	var file *nativeFile
	for _, f := range codexSessionFiles() {
		if f.ID == id {
			copy := f
			file = &copy
			break
		}
	}
	if file == nil {
		return nil, errors.New("找不到这条 Codex 会话。")
	}
	chat := readCodexChat(*file, codexThreadNames(), false)
	if chat == nil || len(chat.Messages) == 0 {
		return nil, errors.New("这条 Codex 会话没有可导入的对话。")
	}
	project, err := ResolveProject(chat.Project)
	if err != nil {
		return nil, errors.New("会话的项目目录已不存在：" + chat.Project)
	}
	a.saveImportedImages(id, chat.Messages)
	items := []*Item{}
	for _, raw := range chat.Messages {
		if msg, ok := raw.(map[string]any); ok {
			items = append(items, itemsOfMessage(msg)...)
		}
	}
	_ = a.Engine.Raw.Save(id, items)
	session := Session{"version": 2, "id": id, "title": chat.Title, "project": project, "updated": chat.Updated,
		"agent": "codex", "mode": "manual", "model": "", "effort": "",
		"options": map[string]any{}, "native": map[string]any{"codex": map[string]any{"id": id, "synced": len(chat.Messages)}},
		"messages": chat.Messages, "importedFrom": map[string]any{"agent": "codex", "id": id}}
	if err := a.Sessions.Save(session); err != nil {
		return nil, err
	}
	return map[string]any{"id": id, "imported": true}, nil
}

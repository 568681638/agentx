package backend

import (
	"bufio"
	"errors"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

var nativeIDPattern = regexp.MustCompile(`(?i)^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$`)

type nativeFile struct {
	ID      string
	Path    string
	Updated int64
}

type importedChat struct {
	ID       string
	Title    string
	Project  string
	Updated  int64
	Messages []any
	Native   map[string]any
}

// claudeNativeFiles lists ~/.claude/projects/**/*.jsonl, newest first.
func claudeNativeFiles() []nativeFile {
	root := filepath.Join(claudeHome(), "projects")
	dirs, err := os.ReadDir(root)
	if err != nil {
		return nil
	}
	out := []nativeFile{}
	for _, d := range dirs {
		if !d.IsDir() {
			continue
		}
		folder := filepath.Join(root, d.Name())
		entries, err := os.ReadDir(folder)
		if err != nil {
			continue
		}
		for _, e := range entries {
			if e.IsDir() || !strings.HasSuffix(e.Name(), ".jsonl") {
				continue
			}
			id := strings.TrimSuffix(e.Name(), ".jsonl")
			if !nativeIDPattern.MatchString(id) {
				continue
			}
			info, err := e.Info()
			if err != nil || info.Size() == 0 {
				continue
			}
			out = append(out, nativeFile{ID: id, Path: filepath.Join(folder, e.Name()), Updated: info.ModTime().UnixMilli()})
		}
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Updated > out[j].Updated })
	return out
}

// eachJSONL calls fn for every JSON object in a .jsonl file.
func eachJSONL(path string, fn func(map[string]any)) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	reader := bufio.NewReaderSize(f, 1<<20)
	for {
		line, err := reader.ReadBytes('\n')
		if len(line) > 1 {
			var entry map[string]any
			if decodeJSON(line, &entry) == nil && entry != nil {
				fn(entry)
			}
		}
		if err != nil {
			return nil
		}
	}
}

var claudeInjected = regexp.MustCompile(`^(?:<(?:local-command-|command-name>|command-message>|system-reminder>)|\[Request interrupted by user)`)

func claudeBlockToolItem(block map[string]any) *Item {
	item := claudeToolItem(block)
	return item
}

// readClaudeChat turns a native transcript into unified messages, keeping every block.
func readClaudeChat(file nativeFile, summary bool) *importedChat {
	messages := []any{}
	tools := map[string]*Item{}
	var current map[string]any
	firstPrompt, title, project := "", "", ""
	flush := func() {
		if current == nil {
			return
		}
		items, _ := current["items"].([]*Item)
		texts := []string{}
		for _, it := range items {
			if it.Kind() == "text" {
				texts = append(texts, it.Text())
			}
		}
		current["text"] = strings.TrimSpace(strings.Join(texts, "\n\n"))
		messages = append(messages, current)
		current = nil
	}
	assistant := func(model string) map[string]any {
		if current == nil {
			current = map[string]any{"role": "assistant", "agent": "claude", "items": []*Item{}, "text": ""}
		}
		if _, has := current["model"]; !has && model != "" && model != "<synthetic>" {
			current["model"] = model
		}
		return current
	}
	_ = eachJSONL(file.Path, func(entry map[string]any) {
		if truthy(entry["isSidechain"]) || argStr(entry, "sessionId") != file.ID {
			return
		}
		if argStr(entry, "type") == "custom-title" {
			if t, ok := entry["customTitle"].(string); ok {
				title = t
			}
		}
		kind := argStr(entry, "type")
		if kind != "user" && kind != "assistant" {
			return
		}
		message, _ := entry["message"].(map[string]any)
		if truthy(entry["isMeta"]) || truthy(entry["isVisibleInTranscriptOnly"]) || argStr(message, "role") != kind {
			return
		}
		if project == "" {
			if cwd, ok := entry["cwd"].(string); ok && filepath.IsAbs(cwd) {
				project = cwd
			}
		}
		if summary && firstPrompt != "" && project != "" {
			return
		}
		blocks := blocksOf(message["content"])
		if s, ok := message["content"].(string); ok {
			blocks = []map[string]any{{"type": "text", "text": s}}
		}
		if summary {
			if kind == "user" && firstPrompt == "" {
				texts := []string{}
				for _, b := range blocks {
					if argStr(b, "type") == "text" {
						texts = append(texts, argStr(b, "text"))
					}
				}
				text := strings.TrimSpace(strings.Join(texts, "\n\n"))
				if text != "" && !claudeInjected.MatchString(text) {
					firstPrompt = jsSlice(strings.Join(strings.Fields(text), " "), 80)
				}
			}
			return
		}
		if kind == "assistant" {
			model := argStr(message, "model")
			for _, b := range blocks {
				bt := argStr(b, "type")
				switch {
				case bt == "text":
					if text := strings.TrimSpace(argStr(b, "text")); text != "" {
						items, _ := assistant(model)["items"].([]*Item)
						assistant(model)["items"] = append(items, NewItem(map[string]any{"type": "text", "text": text}))
					}
				case bt == "thinking":
					if text := strings.TrimSpace(argStr(b, "thinking")); text != "" {
						items, _ := assistant(model)["items"].([]*Item)
						assistant(model)["items"] = append(items, NewItem(map[string]any{"type": "thinking", "text": text, "id": randomUUID()}))
					}
				case bt == "tool_use":
					if id := argStr(b, "id"); id != "" {
						item := claudeBlockToolItem(b)
						tools[id] = item
						items, _ := assistant(model)["items"].([]*Item)
						assistant(model)["items"] = append(items, item)
					}
				}
			}
			return
		}
		text := ""
		images := []any{}
		for _, b := range blocks {
			switch argStr(b, "type") {
			case "tool_result":
				tool := tools[argStr(b, "tool_use_id")]
				if tool == nil {
					continue
				}
				parts := ""
				if s, ok := b["content"].(string); ok {
					parts = s
				} else {
					texts := []string{}
					for _, part := range blocksOf(b["content"]) {
						if argStr(part, "type") == "text" {
							texts = append(texts, argStr(part, "text"))
						}
					}
					parts = strings.Join(texts, "\n")
				}
				isError := truthy(b["is_error"])
				tool.M["result"] = clip(parts, 20000)
				tool.M["isError"] = isError
				if tool.Raw != nil {
					tool.Raw["result"] = parts
					tool.Raw["isError"] = isError
				}
				_, hasContent := tool.M["content"]
				_, hasDiff := tool.M["diff"]
				if !isError && (hasContent || hasDiff) {
					tool.M["hideResult"] = true
				}
				if imgs := toolImagesOf(b["content"]); len(imgs) > 0 {
					tool.M["toolImages"] = imgs
				}
			case "text":
				value := strings.TrimSpace(argStr(b, "text"))
				if value != "" && !claudeInjected.MatchString(value) {
					if text != "" {
						text += "\n\n"
					}
					text += value
				}
			case "image":
				source, _ := b["source"].(map[string]any)
				if argStr(source, "type") == "base64" {
					if data := argStr(source, "data"); data != "" && jsLen(data) <= 8_000_000 {
						images = append(images, map[string]any{"media_type": argStr(source, "media_type"), "data": data})
					}
				}
			}
		}
		if text == "" && len(images) == 0 {
			return
		}
		if _, has := entry["toolUseResult"]; has {
			return
		}
		if firstPrompt == "" {
			label := text
			if label == "" {
				label = "[图片]"
			}
			firstPrompt = jsSlice(strings.Join(strings.Fields(label), " "), 80)
		}
		flush()
		msg := map[string]any{"role": "user", "text": text}
		if len(images) > 0 {
			msg["images"] = images
		}
		messages = append(messages, msg)
	})
	flush()
	if firstPrompt == "" || project == "" {
		return nil
	}
	title = jsSlice(strings.TrimSpace(title), 80)
	if title == "" {
		title = firstPrompt
	}
	return &importedChat{ID: file.ID, Title: title, Project: project, Updated: file.Updated, Messages: messages}
}

// toolImagesOf extracts base64 images from a tool result content array.
func toolImagesOf(content any) []map[string]any {
	out := []map[string]any{}
	for _, part := range blocksOf(content) {
		if argStr(part, "type") != "image" {
			continue
		}
		source, _ := part["source"].(map[string]any)
		if argStr(source, "type") == "base64" && argStr(source, "data") != "" {
			out = append(out, map[string]any{"source": source})
		}
	}
	return out
}

func summarizeClaude(file nativeFile) *importedChat {
	return readClaudeChat(file, true)
}

func itemsOfMessage(m map[string]any) []*Item {
	items, _ := m["items"].([]*Item)
	return items
}

// saveImportedImages stores tool result images next to the session and records their names.
func (a *App) saveImportedImages(sessionID string, messages []any) {
	for _, raw := range messages {
		msg, _ := raw.(map[string]any)
		for _, item := range itemsOfMessage(msg) {
			images, _ := item.M["toolImages"].([]map[string]any)
			if len(images) == 0 {
				continue
			}
			previews := a.writeToolImages(sessionID, images)
			if len(previews) > 0 {
				item.M["images"] = previews
				if _, has := item.M["imageCount"]; !has {
					item.M["imageCount"] = len(images)
				}
			}
			delete(item.M, "toolImages")
		}
	}
}

var imageTypesList = map[string]string{"image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp"}

// writeToolImages saves up to five images (16 MB total) and returns their file names.
func (a *App) writeToolImages(sessionID string, images []map[string]any) []string {
	folder := filepath.Join(a.Store.Uploads(), sessionID, "tool-images")
	previews := []string{}
	total := 0
	for i, image := range images {
		if i == 5 {
			break
		}
		source, _ := image["source"].(map[string]any)
		media := argStr(source, "media_type")
		data := argStr(source, "data")
		ext, ok := imageTypesList[media]
		if !ok || data == "" || jsLen(data) > 8_000_000 {
			continue
		}
		decoded, err := decodeBase64(data)
		if err != nil {
			continue
		}
		if total+len(decoded) > 16_000_000 {
			break
		}
		total += len(decoded)
		if err := os.MkdirAll(folder, 0o755); err != nil {
			continue
		}
		name := randomUUID() + "." + ext
		if err := os.WriteFile(filepath.Join(folder, name), decoded, 0o644); err != nil {
			continue
		}
		previews = append(previews, name)
	}
	return previews
}

// ownedNativeIDs lists native ids that an app session is already continuing.
func (a *App) ownedNativeIDs(agent string) map[string]bool {
	owned := map[string]bool{}
	if entries, err := os.ReadDir(a.Store.Sessions()); err == nil {
		for _, e := range entries {
			if strings.HasSuffix(e.Name(), ".json") {
				owned[strings.ToLower(strings.TrimSuffix(e.Name(), ".json"))] = true
			}
		}
	}
	if sessions, err := a.Sessions.All(); err == nil {
		for _, s := range sessions {
			native, _ := s["native"].(map[string]any)
			if entry, ok := native[agent].(map[string]any); ok {
				if id := argStr(entry, "id"); id != "" {
					owned[strings.ToLower(id)] = true
				}
			}
		}
	}
	return owned
}

func (a *App) listHistoryClaude(query string) (any, error) {
	term := jsSlice(strings.ToLower(strings.TrimSpace(query)), 200)
	owned := a.ownedNativeIDs("claude")
	sessions := []any{}
	seen := map[string]bool{}
	for _, file := range claudeNativeFiles() {
		if owned[file.ID] || seen[file.ID] {
			continue
		}
		seen[file.ID] = true
		chat := summarizeClaude(file)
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

// importClaudeSession copies a native transcript into an ordinary app session.
func (a *App) importClaudeSession(id string) (any, error) {
	if !nativeIDPattern.MatchString(id) {
		return nil, errors.New("无效的会话 ID。")
	}
	if _, err := a.Sessions.Load(id); err == nil {
		return map[string]any{"id": id, "imported": false}, nil
	}
	if a.ownedNativeIDs("claude")[strings.ToLower(id)] {
		return map[string]any{"id": id, "imported": false}, nil
	}
	var file *nativeFile
	for _, f := range claudeNativeFiles() {
		if f.ID == id {
			copy := f
			file = &copy
			break
		}
	}
	if file == nil {
		return nil, errors.New("找不到这条本机 Claude Code 会话。")
	}
	chat := readClaudeChat(*file, false)
	if chat == nil || len(chat.Messages) == 0 {
		return nil, errors.New("这条会话没有可导入的对话。")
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
		"agent": "claude", "mode": "manual", "model": "", "effort": "",
		"options": map[string]any{}, "native": map[string]any{"claude": map[string]any{"id": id, "synced": len(chat.Messages)}},
		"messages": chat.Messages, "importedFrom": map[string]any{"agent": "claude", "id": id}}
	if err := a.Sessions.Save(session); err != nil {
		return nil, err
	}
	return map[string]any{"id": id, "imported": true}, nil
}

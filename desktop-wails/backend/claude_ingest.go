package backend

import (
	"encoding/json"
	"reflect"
	"sort"
	"strings"
)

var fileEditTools = map[string]bool{"Write": true, "Edit": true, "MultiEdit": true, "NotebookEdit": true}

// clipAny clips a string, or the JSON form of anything else (undefined/nil becomes empty).
func clipAny(v any, limit int) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return clip(s, limit)
	}
	data, err := marshalJSON(v)
	if err != nil {
		return ""
	}
	return clip(string(data), limit)
}

// firstSet is JS `a ?? b ?? c` over the keys of a map.
func firstSet(m map[string]any, keys ...string) any {
	for _, k := range keys {
		if v, ok := m[k]; ok && v != nil {
			return v
		}
	}
	return nil
}

func firstLine(s string) string { return strings.SplitN(s, "\n", 2)[0] }

func sameSession(a, b Session) bool {
	return reflect.ValueOf(a).Pointer() == reflect.ValueOf(b).Pointer()
}

// claudeToolItem builds the page item for a tool_use block, like toolItem in claude.mjs.
func claudeToolItem(block map[string]any) *Item {
	input, _ := block["input"].(map[string]any)
	if input == nil {
		input = map[string]any{}
	}
	name := argStr(block, "name")
	var detail any
	if name == "AskUserQuestion" {
		if qs, _ := input["questions"].([]any); len(qs) > 0 {
			if q, _ := qs[0].(map[string]any); q != nil {
				detail = q["question"]
			}
		}
	} else {
		detail = firstSet(input, "command", "file_path", "pattern", "path", "url")
		if detail == nil {
			detail = input
		}
	}
	detailText := ""
	if s, ok := detail.(string); ok {
		detailText = clip(firstLine(s), 200)
	} else {
		detailText = clipAny(detail, 200)
	}
	m := map[string]any{"type": "tool", "id": block["id"], "name": name, "detail": detailText}
	switch name {
	case "Write", "Edit", "MultiEdit", "TodoWrite", "AskUserQuestion":
	default:
		if s, ok := firstSet(input, "command", "prompt").(string); ok {
			m["input"] = clip(s, 4000)
		} else {
			data, _ := json.MarshalIndent(input, "", "  ")
			m["input"] = clip(string(data), 4000)
		}
	}
	if name == "Write" {
		if s, ok := input["content"].(string); ok {
			m["content"] = clip(s, 20000)
		}
	}
	if name == "Edit" {
		if _, ok := input["new_string"].(string); ok {
			m["diff"] = map[string]any{"old": clipAny(input["old_string"], 3000), "new": clipAny(input["new_string"], 3000)}
		}
	}
	if name == "MultiEdit" {
		if edits, ok := input["edits"].([]any); ok {
			olds, news := []string{}, []string{}
			for _, e := range edits {
				em, _ := e.(map[string]any)
				olds = append(olds, clipAny(em["old_string"], 1<<30))
				news = append(news, clipAny(em["new_string"], 1<<30))
			}
			m["diff"] = map[string]any{"old": clip(strings.Join(olds, "\n⋯\n"), 3000), "new": clip(strings.Join(news, "\n⋯\n"), 3000)}
		}
	}
	if name == "TodoWrite" {
		if todos, ok := input["todos"].([]any); ok {
			out := []any{}
			for i, t := range todos {
				if i == 30 {
					break
				}
				tm, _ := t.(map[string]any)
				out = append(out, map[string]any{"content": clipAny(tm["content"], 200), "status": tm["status"]})
			}
			m["todos"] = out
		}
	}
	item := NewItem(m)
	item.Raw = map[string]any{"input": input}
	return item
}

// claudeUserContent is what is written to the CLI for a user message: text plus @file references, with images as blocks.
func claudeUserContent(message Session) any {
	parts := []string{}
	if t := argStr(message, "text"); t != "" {
		parts = append(parts, t)
	}
	if files, ok := message["files"].([]any); ok {
		for _, f := range files {
			if fm, ok := f.(map[string]any); ok {
				if p := argStr(fm, "path"); p != "" {
					parts = append(parts, "@"+p)
				}
			}
		}
	}
	body := strings.Join(parts, "\n")
	images, _ := message["images"].([]any)
	if len(images) == 0 {
		return body
	}
	blocks := []any{}
	for _, im := range images {
		if imm, ok := im.(map[string]any); ok {
			blocks = append(blocks, map[string]any{"type": "image", "source": map[string]any{"type": "base64", "media_type": imm["media_type"], "data": imm["data"]}})
		}
	}
	if body != "" {
		blocks = append(blocks, map[string]any{"type": "text", "text": body})
	}
	return blocks
}

// replayText is the text of a replayed user message, used to match it with what was written.
func replayText(v any) string {
	switch t := v.(type) {
	case string:
		return t
	case []any:
		texts := []string{}
		for _, b := range t {
			if bm, ok := b.(map[string]any); ok && bm["type"] == "text" {
				texts = append(texts, argStr(bm, "text"))
			}
		}
		return strings.Join(texts, "\n")
	}
	return ""
}

func blocksOf(v any) []map[string]any {
	out := []map[string]any{}
	arr, _ := v.([]any)
	for _, b := range arr {
		if bm, ok := b.(map[string]any); ok {
			out = append(out, bm)
		}
	}
	return out
}

func visibleContent(kind string, data map[string]any) string {
	switch kind {
	case "text":
		return argStr(data, "text")
	case "thinking":
		return argStr(data, "thinking")
	}
	return ""
}

// streamContent accumulates text/thinking deltas into one item per content block; the caller holds run.mu.
func streamContent(run *Run, frame map[string]any) bool {
	if run.Streaming == nil {
		run.Streaming = map[int]*Item{}
	}
	kind := argStr(frame, "type")
	if kind == "message_start" {
		run.Streaming = map[int]*Item{}
	}
	var content map[string]any
	switch kind {
	case "content_block_start":
		content, _ = frame["content_block"].(map[string]any)
	case "content_block_delta":
		content, _ = frame["delta"].(map[string]any)
	}
	if content == nil {
		return false
	}
	t := strings.TrimSuffix(argStr(content, "type"), "_delta")
	value := visibleContent(t, content)
	if value == "" {
		return false
	}
	index := int(number(frame["index"]))
	item := run.Streaming[index]
	if item == nil || item.Kind() != t {
		m := map[string]any{"type": t, "text": ""}
		if t == "thinking" {
			m["id"] = randomUUID()
		}
		item = NewItem(m)
		run.Streaming[index] = item
		run.Items = append(run.Items, item)
	}
	item.M["text"] = item.Text() + value
	return true
}

func findTool(run *Run, id string) *Item {
	for _, list := range [][]*Item{run.Items, run.ArchivedItems} {
		for _, it := range list {
			if it.ID() == id {
				return it
			}
		}
	}
	return nil
}

// ingest turns one stream-json event into page items, like ingest in claude.mjs.
func (a *ClaudeAgent) ingest(p *claudeProc, event map[string]any) {
	a.mu.Lock()
	run := p.run
	a.mu.Unlock()
	if run == nil {
		return
	}
	bump, finish := a.ingestLocked(p, run, event)
	if finish {
		a.mu.Lock()
		p.run = nil
		a.mu.Unlock()
		go a.eng.FinishRun(run, 0)
		return
	}
	if bump {
		run.Bump()
	}
}

func (a *ClaudeAgent) ingestLocked(p *claudeProc, run *Run, event map[string]any) (bump, finish bool) {
	run.mu.Lock()
	defer run.mu.Unlock()
	session := run.Session
	kind := argStr(event, "type")
	subtype := argStr(event, "subtype")
	parent := truthy(event["parent_tool_use_id"])

	switch {
	case kind == "system" && subtype == "init":
		native, _ := session["native"].(map[string]any)
		if native == nil {
			native = map[string]any{}
			session["native"] = native
		}
		if native["claude"] == nil {
			native["claude"] = map[string]any{"id": p.id, "synced": run.Turn}
		}
		if model := argStr(event, "model"); model != "" {
			session["resolved"] = model
			run.Model = model
		}
		// TODO: record skills / mcp servers / slash commands per project (initInfo).
		return false, false
	case kind == "system" && subtype == "status":
		run.Status = ""
		if !truthy(event["compact_result"]) && argStr(event, "status") == "compacting" {
			run.Status = "正在压缩上下文…"
		}
	case kind == "system" && subtype == "compact_boundary":
		text := "已压缩上下文"
		meta, _ := event["compact_metadata"].(map[string]any)
		if truthy(meta["pre_tokens"]) {
			text += "（压缩前 " + strings.TrimSuffix(strings.TrimSpace(clipAny(meta["pre_tokens"], 40)), ".0") + " tokens）"
		}
		run.Items = append(run.Items, NewItem(map[string]any{"type": "note", "text": text}))
	case kind == "stream_event":
		frame, _ := event["event"].(map[string]any)
		if parent || !streamContent(run, frame) {
			return false, false
		}
	case kind == "assistant":
		message, _ := event["message"].(map[string]any)
		if usage, ok := message["usage"].(map[string]any); ok && !parent {
			run.Context = number(usage["input_tokens"]) + number(usage["cache_creation_input_tokens"]) + number(usage["cache_read_input_tokens"])
		}
		for _, block := range blocksOf(message["content"]) {
			bt := argStr(block, "type")
			if bt == "text" || (bt == "thinking" && !parent) {
				// TODO: withoutArchived (steered messages) once mid-answer input is ported.
				value := visibleContent(bt, block)
				var streamed *Item
				streamedIndex := 0
				if !parent {
					indexes := []int{}
					for i := range run.Streaming {
						indexes = append(indexes, i)
					}
					sort.Ints(indexes)
					for _, i := range indexes {
						if run.Streaming[i].Kind() == bt {
							streamed, streamedIndex = run.Streaming[i], i
							break
						}
					}
				}
				if streamed != nil {
					if value != "" {
						streamed.M["text"] = value
					}
					delete(run.Streaming, streamedIndex)
				} else if strings.TrimSpace(value) != "" {
					m := map[string]any{"type": bt, "text": value}
					if bt == "thinking" {
						m["id"] = randomUUID()
					}
					run.Items = append(run.Items, NewItem(m))
				}
			} else if bt == "tool_use" {
				id := argStr(block, "id")
				archived := false
				for _, it := range run.ArchivedItems {
					archived = archived || it.ID() == id
				}
				if archived {
					continue
				}
				if !parent && fileEditTools[argStr(block, "name")] {
					input, _ := block["input"].(map[string]any)
					if path, ok := firstSet(input, "file_path", "notebook_path").(string); ok && path != "" {
						if run.EditPaths == nil {
							run.EditPaths = map[string]string{}
						}
						run.EditPaths[id] = path
					}
				}
				run.Items = append(run.Items, claudeToolItem(block))
			}
		}
	case kind == "user":
		message, _ := event["message"].(map[string]any)
		blocks := blocksOf(message["content"])
		hasResult := false
		for _, b := range blocks {
			hasResult = hasResult || argStr(b, "type") == "tool_result"
		}
		if event["isReplay"] == true && !parent && !hasResult {
			text := replayText(message["content"])
			index := 0
			if text != "" {
				index = -1
				for i, in := range run.Inputs {
					if replayText(claudeUserContent(in.Message)) == text {
						index = i
						break
					}
				}
			}
			if index >= 0 && index < len(run.Inputs) {
				in := run.Inputs[index]
				run.Inputs = append(run.Inputs[:index], run.Inputs[index+1:]...)
				uuid, _ := event["uuid"].(string)
				if in.Steered {
					// TODO: consumeSteered must also archive the partial answer and append the message.
					kept := run.Steered[:0]
					for _, m := range run.Steered {
						if !sameSession(m, in.Message) {
							kept = append(kept, m)
						}
					}
					run.Steered = kept
					if uuid != "" {
						run.Checkpoint = uuid
					}
				} else if run.Checkpoint == "" && uuid != "" {
					run.Checkpoint = uuid
				}
			}
		}
		for _, b := range blocks {
			if argStr(b, "type") != "tool_result" {
				continue
			}
			tool := findTool(run, argStr(b, "tool_use_id"))
			if tool == nil {
				continue
			}
			parts := ""
			imageCount := 0
			if s, ok := b["content"].(string); ok {
				parts = s
			} else {
				texts := []string{}
				for _, part := range blocksOf(b["content"]) {
					switch argStr(part, "type") {
					case "text":
						texts = append(texts, argStr(part, "text"))
					case "image":
						imageCount++
					}
				}
				parts = strings.Join(texts, "\n")
			}
			isError := truthy(b["is_error"])
			tool.M["result"] = clip(parts, 20000)
			tool.M["isError"] = isError
			if tool.Raw != nil {
				result := parts
				if imageCount > 0 {
					result += "\n[" + itoa(imageCount) + " 张图片]"
				}
				tool.Raw["result"] = result
				tool.Raw["isError"] = isError
			}
			if path, ok := run.EditPaths[tool.ID()]; ok && !isError {
				if run.EditedFiles == nil {
					run.EditedFiles = map[string]bool{}
				}
				run.EditedFiles[path] = true
			}
			_, hasContent := tool.M["content"]
			_, hasDiff := tool.M["diff"]
			if !isError && (hasContent || hasDiff) {
				tool.M["hideResult"] = true
			}
			// TODO: save tool result images (saveToolImages) and set imageCount / images.
		}
	case kind == "control_request":
		request, _ := event["request"].(map[string]any)
		if argStr(request, "subtype") != "can_use_tool" {
			return false, false
		}
		id := argStr(event, "request_id")
		run.DeleteRequest(id)
		run.Requests = append(run.Requests, &Request{ID: id, Method: "can_use_tool", Input: request})
	case kind == "control_cancel_request":
		run.DeleteRequest(argStr(event, "request_id"))
	case kind == "result":
		if s, ok := event["result"].(string); ok {
			run.Final = &s
		} else {
			run.Final = nil
		}
		run.Failed = truthy(event["is_error"])
		if _, ok := event["total_cost_usd"]; ok {
			c := number(event["total_cost_usd"])
			run.Cost = &c
		}
		if _, ok := event["duration_ms"]; ok {
			d := number(event["duration_ms"])
			run.DurationMs = &d
		}
		usages, _ := event["modelUsage"].(map[string]any)
		for _, u := range usages {
			if um, ok := u.(map[string]any); ok {
				run.Window = um["contextWindow"]
			}
			break
		}
		return false, true
	default:
		return false, false
	}
	return true, false
}

package backend

import (
	"strings"
)

type transcriptPart struct {
	full  string
	brief string
	has   bool // brief is defined
}

type transcriptTurn struct {
	role    string
	parts   []transcriptPart
	images  []any
	briefed bool
}

func (t *transcriptTurn) size() int {
	total := 0
	for _, p := range t.parts {
		if p.has && t.briefed {
			total += len(p.brief)
		} else {
			total += len(p.full)
		}
	}
	return total
}

func (t *transcriptTurn) render() string {
	out := []string{}
	for _, p := range t.parts {
		value := p.full
		if t.briefed && p.has {
			value = p.brief
		}
		if value != "" {
			out = append(out, value)
		}
	}
	return strings.Join(out, "\n\n")
}

func asTextValue(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	data, _ := indentJSON(v)
	return data
}

func userTurnText(message map[string]any) string {
	parts := []string{}
	if t := argStr(message, "text"); t != "" {
		parts = append(parts, t)
	}
	if files, ok := message["files"].([]any); ok {
		for _, f := range files {
			if fm, ok := f.(map[string]any); ok {
				if p := argStr(fm, "path"); p != "" {
					parts = append(parts, "[附件] "+p)
				}
			}
		}
	}
	return strings.Join(parts, "\n")
}

func agentLabel(id string) string {
	if id == "codex" {
		return "Codex"
	}
	if id == "claude" {
		return "Claude Code"
	}
	return id
}

// assistantParts renders one assistant message into transcript parts, reading full tool data when available.
func (e *Engine) assistantParts(sessionID string, message map[string]any) []transcriptPart {
	parts := []transcriptPart{}
	for _, item := range itemsOfMessage(message) {
		switch item.Kind() {
		case "text":
			if t := strings.TrimSpace(item.Text()); t != "" {
				parts = append(parts, transcriptPart{full: t})
			}
		case "thinking":
			if t := strings.TrimSpace(item.Text()); t != "" {
				parts = append(parts, transcriptPart{full: "〔思考〕\n" + t, brief: "", has: true})
			}
		case "note":
			if t := strings.TrimSpace(item.Text()); t != "" {
				parts = append(parts, transcriptPart{full: "〔" + t + "〕"})
			}
		case "tool":
			raw := e.Raw.Read(sessionID, item.M)
			var input any
			if raw != nil {
				input = raw["input"]
			}
			if input == nil {
				input = item.M["input"]
			}
			if input == nil {
				input = item.M["content"]
			}
			if input == nil {
				if diff, ok := item.M["diff"].(map[string]any); ok {
					input = "原文：\n" + argStr(diff, "old") + "\n改为：\n" + argStr(diff, "new")
				}
			}
			if input == nil {
				input = item.M["detail"]
			}
			var result any
			isError := truthy(item.M["isError"])
			if raw != nil {
				if v, ok := raw["result"]; ok {
					result = v
				}
				if v, ok := raw["isError"]; ok {
					isError = truthy(v)
				}
			}
			if result == nil {
				result = item.M["result"]
			}
			head := "〔工具调用：" + argStr(item.M, "name") + "〕"
			resultText := asTextValue(result)
			label := "输出：\n"
			if isError {
				label = "输出（出错）：\n"
			}
			full := head + "\n参数：\n" + asTextValue(input) + "\n" + label + resultText
			brief := head + argStr(item.M, "detail")
			if resultText != "" {
				brief += " → " + strings.Join(strings.Fields(resultText), " ")
			}
			parts = append(parts, transcriptPart{full: full, brief: clip(brief, 400), has: true})
		}
	}
	if len(parts) == 0 {
		if t := strings.TrimSpace(argStr(message, "text")); t != "" {
			parts = append(parts, transcriptPart{full: t})
		} else if note := argStr(message, "note"); note != "" {
			parts = append(parts, transcriptPart{full: note})
		}
	}
	return parts
}

// transcriptTurns converts unified messages into alternating turns another agent can read.
func (e *Engine) transcriptTurns(sessionID string, messages []any, target string, fresh bool, budget int) []map[string]any {
	turns := []*transcriptTurn{}
	for _, raw := range messages {
		message, _ := raw.(map[string]any)
		if message == nil {
			continue
		}
		role := argStr(message, "role")
		if role == "assistant" && truthy(message["error"]) && len(itemsOfMessage(message)) == 0 {
			continue
		}
		var parts []transcriptPart
		images := []any{}
		if role == "user" {
			if text := userTurnText(message); text != "" {
				parts = append(parts, transcriptPart{full: text})
			}
			if imgs, ok := message["images"].([]any); ok {
				images = imgs
			}
		} else {
			parts = e.assistantParts(sessionID, message)
			agent := argStr(message, "agent")
			if agent == "" {
				agent = "claude"
			}
			if len(parts) > 0 && agent != target {
				parts = append([]transcriptPart{{full: "[" + agentLabel(agent) + " 的回复]"}}, parts...)
			}
		}
		if len(parts) == 0 && len(images) == 0 {
			continue
		}
		if n := len(turns); n > 0 && turns[n-1].role == role {
			turns[n-1].parts = append(turns[n-1].parts, parts...)
			turns[n-1].images = append(turns[n-1].images, images...)
		} else {
			turns = append(turns, &transcriptTurn{role: role, parts: parts, images: images})
		}
	}
	total := 0
	for _, t := range turns {
		total += t.size()
	}
	for i := 0; i < len(turns)-1 && total > budget; i++ {
		t := turns[i]
		hasBrief := false
		for _, p := range t.parts {
			hasBrief = hasBrief || p.has
		}
		if !hasBrief {
			continue
		}
		before := t.size()
		t.briefed = true
		total -= before - t.size()
	}
	start := 0
	for start < len(turns)-1 && total > budget {
		total -= turns[start].size()
		start++
	}
	if fresh {
		for start < len(turns)-1 && turns[start].role != "user" {
			start++
		}
	}
	briefedCount := 0
	for _, t := range turns[start:] {
		if t.briefed {
			briefedCount++
		}
	}
	out := []map[string]any{}
	for _, t := range turns[start:] {
		out = append(out, map[string]any{"role": t.role, "text": t.render(), "images": t.images})
	}
	notes := ""
	if start > 0 {
		notes += "较早的 " + itoa(start) + " 段记录超出上下文窗口，已省略。"
	}
	if briefedCount > 0 {
		notes += "较早的 " + itoa(briefedCount) + " 段里，工具调用已压缩为摘要。"
	}
	if len(out) > 0 && (fresh || notes != "") {
		sources := []string{}
		seen := map[string]bool{}
		for _, raw := range messages {
			message, _ := raw.(map[string]any)
			if argStr(message, "role") != "assistant" {
				continue
			}
			agent := argStr(message, "agent")
			if agent == "" {
				agent = "claude"
			}
			label := agentLabel(agent)
			if !seen[label] {
				seen[label] = true
				sources = append(sources, label)
			}
		}
		header := ""
		if fresh {
			header = "[以下是此前的对话记录"
			if len(sources) > 0 {
				header += "（" + strings.Join(sources, "、") + "）"
			}
			header += "，包含思考过程和每次工具调用的参数与输出。" + notes + "请在此基础上继续。]"
		} else {
			header = "[" + notes + "]"
		}
		text, _ := out[0]["text"].(string)
		out[0]["text"] = header + "\n\n" + text
	}
	return out
}

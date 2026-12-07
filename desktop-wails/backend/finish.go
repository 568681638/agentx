package backend

import (
	"strconv"
	"strings"
	"time"
)

// Engine owns the registry of runs and everything FinishRun needs to close one.
type Engine struct {
	Sessions *Sessions
	Raw      *RawStore
	Runs     *Runs
	Log      func(string)
	// StartRun begins the next queued turn; set by the dispatcher once agents exist.
	StartRun func(session Session, message Session, queue []Session, version int64)
	// Notify shows the "reply complete" notification; optional.
	Notify func(session Session)
}

func messagesOf(s Session) []any {
	m, _ := s["messages"].([]any)
	return m
}

// FinishRun mirrors finishRun in server.mjs: it turns what the run produced into one assistant
// message, saves the session and starts the next queued message.
// TODO: rewind checkpoints (captureRewindFiles) and the reply-complete notification.
func (e *Engine) FinishRun(r *Run, code int) {
	r.mu.Lock()
	if r.Finishing {
		r.mu.Unlock()
		return
	}
	r.Finishing = true
	session := r.Session

	texts := []string{}
	notes := []string{}
	for _, it := range r.Items {
		switch it.Kind() {
		case "text":
			texts = append(texts, it.Text())
		case "note":
			notes = append(notes, it.Text())
		}
	}
	written := strings.TrimSpace(strings.Join(texts, "\n\n"))
	final := ""
	if r.Final != nil {
		final = *r.Final
	}
	if written == "" && !r.Failed && strings.TrimSpace(final) != "" {
		r.Items = append(r.Items, NewItem(map[string]any{"type": "text", "text": final}))
	}
	text := written
	if !r.Failed && final != "" {
		text = final
	} else if text == "" {
		text = strings.Join(notes, "\n")
	}
	failed := !r.Stopped && (code != 0 || r.Failed || text == "")
	note := ""
	if r.Stopped {
		note = "（已停止）"
	} else if failed {
		switch {
		case r.SpawnError != "":
			note = r.SpawnError
		case final != "":
			note = final
		default:
			note = r.Adapter.Label() + " 未返回有效回复。"
			if code != 0 {
				note += "（退出码 " + strconv.Itoa(code) + "）"
			}
		}
	}
	if note != "" {
		if text != "" {
			text += "\n\n"
		}
		text += note
	}
	model := r.Model
	if model == "" {
		model, _ = session["resolved"].(string)
	}
	kept := []*Item{}
	for _, it := range r.Items {
		if it.Kind() == "tool" || strings.TrimSpace(it.Text()) != "" {
			kept = append(kept, it)
		}
	}
	// The page only shows shortened tool details; the complete ones go to files for the next agent.
	if err := e.Raw.Save(argStr(session, "id"), kept); err != nil && e.Log != nil {
		e.Log("Could not save tool details: " + err.Error())
	}
	message := map[string]any{"role": "assistant", "agent": r.AgentID, "text": text, "items": kept}
	if model != "" {
		message["model"] = model
	}
	if note != "" {
		message["note"] = note
	}
	if failed {
		message["error"] = true
	}
	messages := append(messagesOf(session), message)
	session["messages"] = messages
	if native, ok := session["native"].(map[string]any); ok {
		if entry, ok := native[r.AgentID].(map[string]any); ok {
			entry["synced"] = len(messages)
		}
	}
	now := time.Now().UnixMilli()
	session["updated"] = now
	if !failed && !r.Stopped {
		session["completedAt"] = now
	}
	r.mu.Unlock()

	_ = e.Sessions.Save(session)
	if e.Notify != nil && !failed && !r.Stopped {
		go e.Notify(session)
	}

	r.mu.Lock()
	r.Requests = nil
	r.Done = true
	var next Session
	if len(r.Queue) > 0 {
		next, r.Queue = r.Queue[0], r.Queue[1:]
	}
	queue := r.Queue
	version := r.Version.Load() + 1
	r.mu.Unlock()
	r.Bump()
	r.Adapter.Release(r)

	if next != nil && e.StartRun != nil {
		e.StartRun(session, next, queue, version)
		return
	}
	// Keep the finished run for five minutes so a late poll still sees the final state.
	time.AfterFunc(5*time.Minute, func() { e.Runs.DeleteIf(argStr(session, "id"), r) })
}

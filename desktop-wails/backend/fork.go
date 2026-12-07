package backend

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
)

func deepCopy(v any) any {
	data, err := marshalJSON(v)
	if err != nil {
		return v
	}
	var out any
	if decodeJSON(data, &out) != nil {
		return v
	}
	return out
}

// forkSession copies the transcript up to one reply into a new, independent session.
func (a *App) forkSession(args map[string]any) (any, error) {
	id := argStr(args, "id")
	a.subMu.Lock()
	busy := a.settings[id]
	a.subMu.Unlock()
	if busy || a.isSubmitting(id) || a.Engine.Runs.Running(id) {
		return nil, errors.New("回复进行中，暂时不能分叉。")
	}
	source, err := a.Sessions.Load(id)
	if err != nil {
		return nil, err
	}
	messages, _ := source["messages"].([]any)
	if len(messages) == 0 {
		return nil, errors.New("这个会话还没有内容，无法分叉。")
	}
	turn, hasTurn := argInt(args, "turn")
	if hasTurn && (turn < 0 || turn >= len(messages)) {
		return nil, errors.New("无法识别要分叉的位置。")
	}
	if agent := argStr(args, "agent"); agent != "" && !a.hasAgent(agent) {
		return nil, errors.New("不支持的 agent。")
	}
	end := len(messages)
	if hasTurn {
		end = turn + 1
	}
	copied := make([]any, 0, end)
	for _, raw := range messages[:end] {
		msg, _ := deepCopy(raw).(map[string]any)
		if msg == nil {
			continue
		}
		delete(msg, "checkpoint")
		delete(msg, "rewind")
		copied = append(copied, msg)
	}
	forkID := randomUUID()
	from := filepath.Join(a.Store.Uploads(), id)
	to := filepath.Join(a.Store.Uploads(), forkID)
	if copied, err = copyUploads(from, to, copied); err != nil {
		return nil, err
	}
	title := strings.TrimSpace(argStr(source, "title"))
	if title == "" {
		title = "未命名会话"
	}
	if r := []rune(title); len(r) > 70 {
		title = string(r[:70])
	}
	fork := Session{"version": 2, "id": forkID, "title": title + "（分叉）", "project": source["project"],
		"updated": timeNowMillis(), "agent": source["agent"], "mode": source["mode"], "model": source["model"],
		"effort": source["effort"], "options": deepCopy(source["options"]), "native": map[string]any{}, "messages": copied}
	if usage, ok := source["usage"].(map[string]any); ok {
		if cost, has := usage["cost"]; has {
			fork["usage"] = map[string]any{"cost": cost}
		}
	}
	if resolved, ok := source["resolved"]; ok {
		fork["resolved"] = resolved
	}
	if agent := argStr(args, "agent"); agent != "" {
		if err := a.switchAgent(fork, agent); err != nil {
			return nil, err
		}
	}
	if err := a.Sessions.Save(fork); err != nil {
		return nil, err
	}
	return map[string]any{"id": forkID, "title": fork["title"], "agent": fork["agent"]}, nil
}

// copyUploads duplicates the session's attachments and rewrites their paths inside the copied messages.
func copyUploads(from, to string, messages []any) ([]any, error) {
	if _, err := os.Stat(from); err != nil {
		return messages, nil // no attachments to copy
	}
	if err := copyDir(from, to); err != nil {
		return nil, err
	}
	prefix := from + string(filepath.Separator)
	for _, raw := range messages {
		msg, _ := raw.(map[string]any)
		files, _ := msg["files"].([]any)
		for _, f := range files {
			fm, _ := f.(map[string]any)
			p, _ := fm["path"].(string)
			if strings.HasPrefix(p, prefix) {
				fm["path"] = filepath.Join(to, p[len(prefix):])
			}
		}
	}
	return messages, nil
}

func copyDir(from, to string) error {
	return filepath.Walk(from, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(from, path)
		if err != nil {
			return err
		}
		target := filepath.Join(to, rel)
		if info.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		src, err := os.Open(path)
		if err != nil {
			return err
		}
		defer src.Close()
		if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
			return err
		}
		dst, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, info.Mode().Perm())
		if err != nil {
			return err
		}
		defer dst.Close()
		_, err = io.Copy(dst, src)
		return err
	})
}

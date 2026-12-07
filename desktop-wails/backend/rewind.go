package backend

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

type rewindFile struct {
	Name string
	Hash string
}

// captureRewindFiles hashes the given project-relative files, refusing anything unsafe.
func captureRewindFiles(project string, paths []string) ([]rewindFile, error) {
	seen := map[string]bool{}
	out := []rewindFile{}
	for _, p := range paths {
		abs := p
		if !filepath.IsAbs(abs) {
			abs = filepath.Join(project, filepath.FromSlash(p))
		}
		rel, err := filepath.Rel(project, abs)
		if err != nil || rel == "" || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
			return nil, errors.New("撤销范围超出项目。")
		}
		for _, part := range strings.Split(filepath.ToSlash(rel), "/") {
			if strings.EqualFold(part, ".git") {
				return nil, errors.New("撤销范围超出项目。")
			}
		}
		name := filepath.ToSlash(rel)
		if seen[name] {
			continue
		}
		info, err := os.Lstat(abs)
		if err != nil {
			return nil, errors.New("无法安全验证文件：" + name)
		}
		if !info.Mode().IsRegular() || info.Size() > 16_000_000 || hasSymlink(abs) {
			return nil, errors.New("无法安全验证文件：" + name)
		}
		data, err := os.ReadFile(abs)
		if err != nil {
			return nil, errors.New("无法安全验证文件：" + name)
		}
		sum := sha256.Sum256(data)
		seen[name] = true
		out = append(out, rewindFile{Name: name, Hash: hex.EncodeToString(sum[:])})
	}
	return out, nil
}

var checkpointPattern = regexp.MustCompile(`(?i)^[a-f0-9-]{36}$`)

// rewindLastTurn restores the files recorded by the most recent reply's checkpoint.
func (a *App) rewindLastTurn(args map[string]any) (any, error) {
	id := argStr(args, "id")
	session, err := a.Sessions.Load(id)
	if err != nil {
		return nil, err
	}
	project := argStr(session, "project")
	if a.projectBusy(project) {
		return nil, errors.New("请等这个项目里的回复结束后再撤销。")
	}
	current, err := a.Sessions.Load(id)
	if err != nil {
		return nil, err
	}
	messages := messagesOf(current)
	if len(messages) == 0 {
		return nil, errors.New("这轮改动已撤销，或它已不是最近一轮。")
	}
	message, _ := messages[len(messages)-1].(map[string]any)
	rewind, _ := message["rewind"].(map[string]any)
	checkpoint := argStr(args, "checkpoint")
	if rewind == nil || truthy(rewind["applied"]) || argStr(rewind, "checkpoint") != checkpoint || !checkpointPattern.MatchString(checkpoint) {
		return nil, errors.New("这轮改动已撤销，或它已不是最近一轮。")
	}
	files, _ := rewind["files"].([]any)
	names := []string{}
	for _, f := range files {
		if fm, ok := f.(map[string]any); ok {
			names = append(names, argStr(fm, "name"))
		}
	}
	if args["confirm"] == true {
		a.Claude.stopProc(id)
	}
	verified, err := captureRewindFiles(project, names)
	if err != nil {
		return nil, errors.New("有文件在回复完成后发生了变化，已阻止撤销。请先查看这些文件的当前改动。")
	}
	for i, f := range verified {
		if i >= len(files) {
			break
		}
		fm, _ := files[i].(map[string]any)
		if argStr(fm, "hash") != f.Hash {
			return nil, errors.New("有文件在回复完成后发生了变化，已阻止撤销。请先查看这些文件的当前改动。")
		}
	}
	if args["confirm"] != true {
		return map[string]any{"files": names}, nil
	}
	exe, err := FindClaudeExecutable()
	if err != nil {
		return nil, err
	}
	cmd := exec.Command(exe, "-p", "--resume", claudeID(current), "--rewind-files", checkpoint)
	cmd.Dir = project
	cmd.Env = SDKCheckpointEnvironment()
	hideWindow(cmd)
	done := make(chan string, 1)
	go func() {
		out, _ := cmd.Output()
		done <- string(out)
	}()
	select {
	case out := <-done:
		if !strings.Contains(out, "Files rewound") {
			return nil, errors.New("Claude Code 未确认文件已恢复。")
		}
	case <-time.After(30 * time.Second):
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		return nil, errors.New("Claude Code 未确认文件已恢复。")
	}
	rewind["applied"] = true
	if err := a.Sessions.Save(current); err != nil {
		return nil, err
	}
	return map[string]any{"files": names, "applied": true}, nil
}

// rewindToMessage restores the files of one earlier replies's checkpoint via the CLI's control protocol.
func (a *App) rewindToMessage(args map[string]any) (any, error) {
	id := argStr(args, "id")
	first, err := a.Sessions.Load(id)
	if err != nil {
		return nil, err
	}
	project := argStr(first, "project")
	if a.projectBusy(project) {
		return nil, errors.New("请等这个项目里的回复结束后再回退。")
	}
	a.subMu.Lock()
	busy := a.settings[id]
	a.subMu.Unlock()
	if busy {
		return nil, errors.New("请等会话设置更新完成后再回退。")
	}
	session, err := a.Sessions.Load(id)
	if err != nil {
		return nil, err
	}
	messages := messagesOf(session)
	turn, hasTurn := argInt(args, "turn")
	var message map[string]any
	if hasTurn && turn >= 0 && turn < len(messages) {
		message, _ = messages[turn].(map[string]any)
	}
	checkpoint := ""
	if message != nil {
		checkpoint = argStr(message, "checkpoint")
		if checkpoint == "" {
			if rw, ok := message["rewind"].(map[string]any); ok {
				checkpoint = argStr(rw, "checkpoint")
			}
		}
	}
	if message == nil || argStr(message, "role") != "assistant" || truthy(message["rewound"]) ||
		(message["rewind"] != nil && truthy(message["rewind"].(map[string]any)["applied"])) ||
		!checkpointPattern.MatchString(checkpoint) {
		return nil, errors.New("这轮没有可用的文件检查点，或已经回退。")
	}
	known := map[string]string{}
	for _, raw := range messages[turn:] {
		m, _ := raw.(map[string]any)
		rw, _ := m["rewind"].(map[string]any)
		if rw == nil || truthy(rw["applied"]) {
			continue
		}
		if files, ok := rw["files"].([]any); ok {
			for _, f := range files {
				if fm, ok := f.(map[string]any); ok {
					known[argStr(fm, "name")] = argStr(fm, "hash")
				}
			}
		}
	}
	if len(known) == 0 {
		return nil, errors.New("这个检查点之后没有记录到可回退的文件编辑。")
	}
	context := a.Remotes.ProjectAgentContext(project)
	proc, err := a.Claude.launch(session, true, "", context)
	if err != nil {
		return nil, err
	}
	defer a.Claude.scheduleIdle(proc)
	if _, err := a.Claude.sendControl(proc, map[string]any{"subtype": "initialize"}, 8*time.Second); err != nil {
		return nil, err
	}
	request := map[string]any{"subtype": "rewind_files", "user_message_id": checkpoint}
	plan, err := a.Claude.sendControl(proc, copyMapWith(request, "dry_run", true), 30*time.Second)
	if err != nil {
		return nil, err
	}
	if !truthy(plan["canRewind"]) {
		return nil, errors.New(firstNonEmpty(argStr(plan, "error"), "Claude Code 无法读取这个检查点。"))
	}
	changed, _ := plan["filesChanged"].([]any)
	if len(changed) == 0 {
		return nil, errors.New("这个检查点没有需要恢复的文件。")
	}
	paths := []string{}
	for _, c := range changed {
		if s, ok := c.(string); ok {
			paths = append(paths, s)
		}
	}
	files, err := captureRewindFiles(project, paths)
	if err != nil {
		return nil, errors.New("有文件已被其他操作修改，或缺少可以核验的记录。请先查看当前 Git 改动。")
	}
	for _, f := range files {
		if known[f.Name] != f.Hash {
			return nil, errors.New("有文件已被其他操作修改，或缺少可以核验的记录。请先查看当前 Git 改动。")
		}
	}
	names := []string{}
	for _, f := range files {
		names = append(names, f.Name)
	}
	token := hashHex([]byte(mustJSON([]any{id, turn, checkpoint, len(messages), files})))
	preview, hasPreview := args["preview"].(string)
	if !hasPreview {
		return map[string]any{"preview": token, "files": names}, nil
	}
	if preview != token {
		return nil, errors.New("文件或会话已变化，请重新预览后再回退。")
	}
	applied, err := a.Claude.sendControl(proc, copyMapWith(request, "dry_run", false), 30*time.Second)
	if err != nil {
		return nil, err
	}
	if !truthy(applied["canRewind"]) || truthy(applied["skippedLinks"]) {
		return nil, errors.New(firstNonEmpty(argStr(applied, "error"), "部分文件可能无法恢复，请查看当前文件。"))
	}
	for _, raw := range messages[turn:] {
		m, _ := raw.(map[string]any)
		if rw, ok := m["rewind"].(map[string]any); ok {
			rw["applied"] = true
		}
	}
	message["rewound"] = true
	if err := a.Sessions.Save(session); err != nil {
		return nil, err
	}
	return map[string]any{"applied": true}, nil
}

func copyMapWith(m map[string]any, key string, value any) map[string]any {
	out := copyMap(m)
	out[key] = value
	return out
}

func mustJSON(v any) []byte {
	data, _ := marshalJSON(v)
	return data
}

// projectBusy reports whether any reply is running in the project.
func (a *App) projectBusy(project string) bool {
	a.Engine.Runs.mu.Lock()
	defer a.Engine.Runs.mu.Unlock()
	for _, r := range a.Engine.Runs.m {
		r.mu.Lock()
		busy := !r.Done && argStr(r.Session, "project") == project
		r.mu.Unlock()
		if busy {
			return true
		}
	}
	return false
}

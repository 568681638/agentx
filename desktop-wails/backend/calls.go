package backend

import (
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

func argStr(args map[string]any, key string) string {
	s, _ := args[key].(string)
	return s
}

func argInt(args map[string]any, key string) (int, bool) {
	f, ok := args[key].(float64)
	if !ok || f != math.Trunc(f) || math.Abs(f) > 1<<53 {
		return 0, false
	}
	return int(f), true
}

func argStrings(args map[string]any, key string) ([]string, bool) {
	raw, ok := args[key].([]any)
	if !ok {
		return nil, false
	}
	out := make([]string, 0, len(raw))
	for _, v := range raw {
		s, ok := v.(string)
		if !ok {
			return nil, false
		}
		out = append(out, s)
	}
	return out, true
}

// Call is the /api/call dispatcher. Names not listed here belong to later porting phases.
func (a *App) Call(name string, args map[string]any) (any, error) {
	switch name {
	case "open_claude_code":
		return map[string]any{"ready": true}, nil
	case "input_trace":
		return map[string]any{"until": 0}, nil
	case "read_interface":
		rev, html, err := a.interfaceHTML()
		if err != nil {
			return nil, err
		}
		if rev == argStr(args, "revision") {
			return map[string]any{"revision": rev}, nil
		}
		return map[string]any{"revision": rev, "html": html}, nil
	case "take_ui_action":
		action := a.pendingUI
		a.pendingUI = nil
		return map[string]any{"action": action}, nil

	// clipboard history
	case "record_clipboard":
		return a.Clip.Record(argStr(args, "text"))
	case "set_clipboard_limit":
		limit, _ := argInt(args, "limit")
		return a.Clip.SetLimit(limit)
	case "list_clipboard":
		return a.Clip.List(argStr(args, "query"))
	case "read_clipboard_entry":
		return a.Clip.Read(argStr(args, "entry"))
	case "delete_clipboard_entry":
		return a.Clip.Delete(argStr(args, "entry"))
	case "delete_clipboard_entries":
		entries, _ := argStrings(args, "entries")
		return a.Clip.DeleteMany(entries)

	// projects
	case "set_project_collapsed":
		collapsed, ok := args["collapsed"].(bool)
		if !ok {
			return nil, errors.New("无效的项目折叠状态。")
		}
		return map[string]any{}, a.Projects.SetCollapsed(argStr(args, "project"), collapsed)
	case "add_project":
		project, err := ResolveProject(argStr(args, "project"))
		if err != nil {
			return nil, err
		}
		list := a.Projects.List()
		for _, p := range list {
			if p == project {
				return map[string]any{"project": project}, nil
			}
		}
		return map[string]any{"project": project}, a.Projects.Write(append(list, project))
	case "remove_project":
		// The UI confirms with the session count first; removing the project drops its sessions,
		// otherwise list_sessions would immediately show the project again.
		project := argStr(args, "project")
		if resolved, err := ResolveProject(project); err == nil {
			project = resolved
		}
		sessions, _ := a.Sessions.All()
		removed := 0
		for _, s := range sessions {
			if s["project"] != project {
				continue
			}
			id := argStr(s, "id")
			if a.Engine.Runs.Running(id) {
				return nil, errors.New("该项目里还有回复在进行，稍后再移除。")
			}
			a.Claude.Dispose(id)
			a.Codex.Dispose(id)
			_ = os.Remove(filepath.Join(a.Store.Sessions(), id+".json"))
			_ = os.RemoveAll(filepath.Join(a.Store.Uploads(), id))
			removed++
		}
		kept := []string{}
		for _, p := range a.Projects.List() {
			if p != project {
				kept = append(kept, p)
			}
		}
		return map[string]any{"removedSessions": removed}, a.Projects.Write(kept)
	case "rename_project":
		project, err := ResolveProject(argStr(args, "project"))
		if err != nil {
			return nil, err
		}
		newName, err := a.Projects.Rename(project, argStr(args, "name"))
		if err != nil {
			return nil, err
		}
		return map[string]any{"name": newName}, nil

	// sessions
	case "list_sessions":
		return a.listSessions()
	case "read_session":
		return a.readSession(argStr(args, "id"))
	case "list_dir", "read_project_file", "write_project_file", "create_project_file", "create_project_dir", "delete_project_path", "rename_project_path", "reveal_project_path":
		remote := argStr(args, "root") == "remote"
		switch name {
		case "list_dir":
			if remote {
				return a.listDirRemote(args)
			}
			return a.listDir(args)
		case "read_project_file":
			if remote {
				return a.readProjectFileRemote(args)
			}
			return a.readProjectFile(args)
		case "write_project_file":
			if remote {
				return a.writeProjectFileRemote(args)
			}
			return a.writeProjectFile(args)
		case "create_project_file":
			if remote {
				return a.createRemote(args, "file")
			}
			return a.createProjectFile(args)
		case "create_project_dir":
			if remote {
				return a.createRemote(args, "dir")
			}
			return a.createProjectDir(args)
		case "delete_project_path":
			if remote {
				return a.deleteRemote(args)
			}
			return a.deleteProjectPath(args)
		case "rename_project_path":
			if remote {
				return a.renameRemote(args)
			}
			return a.renameProjectPath(args)
		default:
			return a.revealProjectPath(args)
		}
	case "git_status", "git_diff", "git_review", "resolve_terminal_path", "read_path_file", "write_path_file":
		remote := argStr(args, "root") == "remote"
		switch name {
		case "git_status":
			if remote {
				return a.gitStatusRemote(args)
			}
			return a.gitStatus(args)
		case "git_diff":
			if remote {
				return a.reviewGitRemote(args)
			}
			return a.gitDiff(args)
		case "git_review":
			return a.gitReview(args)
		case "resolve_terminal_path":
			return a.resolveTerminalPath(args)
		case "read_path_file":
			return a.readPathFile(args)
		default:
			return a.writePathFile(args)
		}
	case "get_project_remote":
		return a.getProjectRemote(args)
	case "set_project_remote":
		return a.setProjectRemote(args)
	case "remove_project_remote":
		return a.removeProjectRemote(args)
	case "test_project_remote":
		return a.testProjectRemote(args)
	case "list_ssh_profiles":
		return a.listProfiles()
	case "get_settings":
		return a.getSettings()
	case "set_settings":
		return a.setSettings(args)
	case "save_ssh_profile":
		profile, _ := args["profile"].(map[string]any)
		return a.saveProfile(profile)
	case "delete_ssh_profile":
		return a.deleteProfile(argStr(args, "id"))
	case "pick_folder":
		return a.pickFolder()
	case "pick_file":
		return a.pickFile()
	case "open_folder":
		return a.openFolder(args)
	case "open_external":
		return a.openExternal(args)
	case "read_tool_image":
		return a.readToolImage(args)
	case "list_files":
		return a.listFiles(args)
	case "list_commands":
		return a.listCommands(args)
	case "project_info":
		return a.projectInfo(args)
	case "terminal_open", "terminal_input", "terminal_resize", "terminal_run", "terminal_poll", "terminal_interrupt", "terminal_close":
		return a.terminalCall(name, args)
	case "list_native_sessions":
		return a.listHistoryClaude(argStr(args, "query"))
	case "import_native_session":
		return a.importClaudeSession(argStr(args, "id"))
	case "list_codex_sessions":
		return a.listHistoryCodex(argStr(args, "query"))
	case "import_codex_session":
		return a.importCodexSession(argStr(args, "id"))
	case "fork_session":
		return a.forkSession(args)
	case "rewind_last_turn":
		return a.rewindLastTurn(args)
	case "rewind_to_message":
		return a.rewindToMessage(args)
	case "send_message":
		return a.sendMessage(args)
	case "poll_events":
		return a.Engine.Runs.Poll(args)
	case "answer_permission":
		return a.answerPermission(args)
	case "stop_message", "stop_turn":
		return a.stop(name, args)
	case "set_session_option":
		return a.setSessionOption(args)
	case "list_agents":
		return a.listAgents()
	case "mark_session_read":
		s, err := a.Sessions.Load(argStr(args, "id"))
		if err != nil {
			return nil, err
		}
		done := number(s["completedAt"])
		if !truthy(s["completedAt"]) || done != number(args["completedAt"]) {
			return map[string]any{"marked": false}, nil
		}
		folder := filepath.Join(a.Store.Uploads(), argStr(s, "id"))
		if err := os.MkdirAll(folder, 0o755); err != nil {
			return nil, err
		}
		stamp := fmt.Sprint(s["completedAt"])
		return map[string]any{"marked": true}, os.WriteFile(filepath.Join(folder, "read-at"), []byte(stamp), 0o644)
	case "rename_session":
		title := strings.TrimSpace(argStr(args, "title"))
		if r := []rune(title); len(r) > 80 {
			title = string(r[:80])
		}
		if title == "" {
			return nil, errors.New("名称不能为空。")
		}
		s, err := a.Sessions.Load(argStr(args, "id"))
		if err != nil {
			return nil, err
		}
		s["title"] = title
		return map[string]any{"title": title}, a.Sessions.Save(s)
	case "delete_session":
		id := argStr(args, "id")
		if _, err := a.Sessions.Load(id); err != nil {
			return nil, err
		}
		if err := os.Remove(filepath.Join(a.Store.Sessions(), id+".json")); err != nil {
			return nil, err
		}
		_ = os.RemoveAll(filepath.Join(a.Store.Uploads(), id))
		return map[string]any{}, nil
	}
	return nil, fmt.Errorf("该功能尚未移植到 Go 后端：%s", name)
}

func (a *App) listSessions() (any, error) {
	sessions, err := a.Sessions.All()
	if err != nil {
		return nil, err
	}
	sort.SliceStable(sessions, func(i, j int) bool { return number(sessions[i]["updated"]) > number(sessions[j]["updated"]) })
	projects := []string{}
	seen := map[string]bool{}
	add := func(p string) {
		if p != "" && !seen[p] {
			seen[p] = true
			projects = append(projects, p)
		}
	}
	for _, p := range a.Projects.List() {
		add(p)
	}
	for _, s := range sessions {
		p, _ := s["project"].(string)
		add(p)
	}
	if len(projects) == 0 {
		projects = append(projects, a.DefaultProject)
	}
	items := make([]map[string]any, 0, len(sessions))
	for _, s := range sessions {
		messages, _ := s["messages"].([]any)
		item := map[string]any{"id": s["id"], "messageCount": len(messages), "running": a.Engine.Runs.Running(argStr(s, "id")), "unread": false}
		for _, key := range []string{"title", "project", "updated", "agent", "mode", "completedAt"} {
			if v, ok := s[key]; ok {
				item[key] = v
			}
		}
		if truthy(s["completedAt"]) {
			readAt := 0.0
			if data, err := os.ReadFile(filepath.Join(a.Store.Uploads(), argStr(s, "id"), "read-at")); err == nil {
				readAt, _ = strconv.ParseFloat(strings.TrimSpace(string(data)), 64)
			}
			item["unread"] = number(s["completedAt"]) > readAt
		}
		items = append(items, item)
	}
	return map[string]any{
		"defaultProject":    a.DefaultProject,
		"projects":          projects,
		"collapsedProjects": a.Projects.Collapsed(),
		"names":             a.Projects.Names(),
		"sessions":          items,
	}, nil
}

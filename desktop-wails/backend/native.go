package backend

import (
	"encoding/base64"
	"errors"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
)

// pick_folder, open_folder and open_external are the desktop-only calls.

func (a *App) pickFolder() (any, error) {
	if a.PickFolder == nil {
		return nil, errors.New("无法打开文件夹选择器。")
	}
	dir, err := a.PickFolder()
	if err != nil {
		return nil, errors.New("无法打开文件夹选择器。")
	}
	if dir == "" {
		return map[string]any{"project": nil}, nil // cancelled
	}
	return map[string]any{"project": dir}, nil
}

// pickFile opens the native file dialog, used to choose an SSH private key.
func (a *App) pickFile() (any, error) {
	if a.PickFile == nil {
		return nil, errors.New("无法打开文件选择器。")
	}
	file, err := a.PickFile()
	if err != nil {
		return nil, errors.New("无法打开文件选择器。")
	}
	if file == "" {
		return map[string]any{"file": nil}, nil // cancelled
	}
	return map[string]any{"file": file}, nil
}

func (a *App) openFolder(args map[string]any) (any, error) {
	root, err := ResolveProject(argStr(args, "project"))
	if err != nil {
		return nil, err
	}
	openWithSystem(root)
	return map[string]any{}, nil
}

// open_external opens http(s) links in the user's browser. A default Edge prefers the profile the
// user last used, so the link lands in that window instead of a fresh one.
func (a *App) openExternal(args map[string]any) (any, error) {
	raw := strings.TrimSpace(argStr(args, "url"))
	if !strings.HasPrefix(raw, "http://") && !strings.HasPrefix(raw, "https://") {
		return nil, errors.New("只支持 http/https 链接。")
	}
	if strings.ContainsAny(raw, "\r\n") {
		return nil, errors.New("无效的链接。")
	}
	// Hand the link to the OS exactly as a click would: the user's default browser and its
	// normal profile, so their existing sessions and logins are used.
	openURLDefault(raw)
	return map[string]any{"opened": true}, nil
}

func (a *App) readToolImage(args map[string]any) (any, error) {
	id := argStr(args, "id")
	if !sessionIDPattern.MatchString(id) {
		return nil, errors.New("无效的会话 ID。")
	}
	image := argStr(args, "image")
	m := toolImagePattern.FindStringSubmatch(image)
	if m == nil {
		return nil, errors.New("无效的图像编号。")
	}
	data, err := os.ReadFile(filepath.Join(a.Store.Uploads(), id, "tool-images", image))
	if err != nil {
		return nil, err
	}
	return map[string]any{"mediaType": "image/" + strings.ToLower(m[1]), "data": base64.StdEncoding.EncodeToString(data)}, nil
}

var toolImagePattern = regexp.MustCompile(`(?i)^[a-f0-9-]{36}\.(png|jpeg|gif|webp)$`)

// ---- @ file completion ----

func walkFiles(root string) []map[string]any {
	out := []map[string]any{}
	var go_ func(dir, rel string, depth int)
	go_ = func(dir, rel string, depth int) {
		if len(out) >= 8000 || depth > 6 {
			return
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			return
		}
		for _, e := range entries {
			name := e.Name()
			if skipDirs[name] || hiddenName(name) {
				continue
			}
			child := name
			if rel != "" {
				child = rel + "/" + name
			}
			if e.IsDir() {
				out = append(out, map[string]any{"path": child + "/", "dir": true})
				go_(filepath.Join(dir, name), child, depth+1)
			} else if e.Type().IsRegular() {
				out = append(out, map[string]any{"path": child})
			}
			if len(out) >= 8000 {
				return
			}
		}
	}
	go_(root, "", 0)
	return out
}

func (a *App) listFiles(args map[string]any) (any, error) {
	root, err := ResolveProject(argStr(args, "project"))
	if err != nil {
		return nil, err
	}
	a.cacheMu.Lock()
	cached, ok := a.fileCache[root]
	a.cacheMu.Unlock()
	if !ok || timeNowMillis()-cached.time > 20_000 {
		cached = fileCacheEntry{time: timeNowMillis(), list: walkFiles(root)}
		a.cacheMu.Lock()
		if a.fileCache == nil {
			a.fileCache = map[string]fileCacheEntry{}
		}
		a.fileCache[root] = cached
		a.cacheMu.Unlock()
	}
	q := strings.ToLower(argStr(args, "query"))
	type scored struct {
		entry map[string]any
		score int
	}
	hits := []scored{}
	for _, entry := range cached.list {
		p, _ := entry["path"].(string)
		lower := strings.ToLower(p)
		base := lower
		if i := strings.LastIndex(strings.TrimSuffix(lower, "/"), "/"); i >= 0 {
			base = lower[i+1:]
		} else {
			base = strings.TrimSuffix(lower, "/")
		}
		score := 0
		if q != "" {
			switch {
			case strings.HasPrefix(base, q):
				score = 0
			case strings.Contains(base, q):
				score = 1
			case strings.Contains(lower, q):
				score = 2
			default:
				score = -1
			}
		}
		if score >= 0 {
			hits = append(hits, scored{entry, score})
		}
	}
	sort.SliceStable(hits, func(i, j int) bool {
		if hits[i].score != hits[j].score {
			return hits[i].score < hits[j].score
		}
		pi, _ := hits[i].entry["path"].(string)
		pj, _ := hits[j].entry["path"].(string)
		if c1, c2 := strings.Count(pi, "/"), strings.Count(pj, "/"); c1 != c2 {
			return c1 < c2
		}
		return len(pi) < len(pj)
	})
	out := []any{}
	for i, h := range hits {
		if i == 30 {
			break
		}
		p, _ := h.entry["path"].(string)
		dir, _ := h.entry["dir"].(bool)
		out = append(out, map[string]any{"path": p, "dir": dir})
	}
	return map[string]any{"files": out}, nil
}

// ---- slash commands and skills ----

func describeFile(file string) string {
	text, err := os.ReadFile(file)
	if err != nil {
		return ""
	}
	s := strings.ReplaceAll(string(text), "\r\n", "\n")
	front := ""
	if strings.HasPrefix(s, "---\n") {
		if end := strings.Index(s[4:], "\n---"); end >= 0 {
			front = s[4 : 4+end]
		}
	}
	for _, line := range strings.Split(front, "\n") {
		if strings.HasPrefix(line, "description:") {
			v := strings.TrimSpace(strings.TrimPrefix(line, "description:"))
			v = strings.Trim(v, `"'`)
			return clip(v, 160)
		}
	}
	return ""
}

func scanCommands(root, scope string) []map[string]any {
	found := []map[string]any{}
	entries, err := os.ReadDir(filepath.Join(root, "commands"))
	if err != nil {
		return found
	}
	for _, e := range entries {
		if e.Type().IsRegular() && strings.HasSuffix(e.Name(), ".md") {
			found = append(found, map[string]any{"name": strings.TrimSuffix(e.Name(), ".md"),
				"description": describeFile(filepath.Join(root, "commands", e.Name())), "scope": scope})
		}
	}
	return found
}

func scanSkills(root, scope string) []map[string]any {
	found := []map[string]any{}
	entries, err := os.ReadDir(filepath.Join(root, "skills"))
	if err != nil {
		return found
	}
	for _, e := range entries {
		file := filepath.Join(root, "skills", e.Name(), "SKILL.md")
		if info, err := os.Stat(file); err != nil || !info.Mode().IsRegular() {
			continue
		}
		found = append(found, map[string]any{"name": e.Name(), "description": describeFile(file), "scope": scope})
	}
	return found
}

func listSkills(root string) []map[string]any {
	personal := scanSkills(claudeHome(), "全局")
	project := scanSkills(filepath.Join(root, ".claude"), "项目")
	byName := map[string]map[string]any{}
	order := []string{}
	for _, s := range append(append([]map[string]any{}, personal...), project...) {
		name, _ := s["name"].(string)
		if _, seen := byName[name]; !seen {
			order = append(order, name)
		}
		byName[name] = s
	}
	out := []map[string]any{}
	for _, name := range order {
		out = append(out, byName[name])
	}
	sort.SliceStable(out, func(i, j int) bool { return argStr(out[i], "name") < argStr(out[j], "name") })
	return out
}

var localCommands = []map[string]any{
	{"name": "clear", "description": "开始一个新会话", "scope": "界面", "local": true},
	{"name": "model", "description": "切换模型", "scope": "界面", "local": true},
	{"name": "effort", "description": "设置思考强度", "scope": "界面", "local": true},
	{"name": "rename", "description": "重命名当前会话", "scope": "界面", "local": true},
	{"name": "memory", "description": "查看 CLAUDE.md 记忆文件", "scope": "界面", "local": true},
	{"name": "mcp", "description": "查看 MCP 服务", "scope": "界面", "local": true},
	{"name": "compact", "description": "压缩上下文，可附带说明", "scope": "内置"},
	{"name": "init", "description": "为项目生成 CLAUDE.md", "scope": "内置"},
	{"name": "context", "description": "查看上下文占用", "scope": "内置"},
	{"name": "cost", "description": "查看本会话用量与费用", "scope": "内置"},
	{"name": "security-review", "description": "对当前改动做安全审查", "scope": "内置"},
}

func (a *App) listCommands(args map[string]any) (any, error) {
	root, err := ResolveProject(argStr(args, "project"))
	if err != nil {
		return nil, err
	}
	skills := listSkills(root)
	found := []map[string]any{}
	found = append(found, localCommands...)
	found = append(found, scanCommands(filepath.Join(root, ".claude"), "项目")...)
	for _, s := range skills {
		if argStr(s, "scope") == "项目" {
			found = append(found, s)
		}
	}
	found = append(found, scanCommands(claudeHome(), "个人")...)
	for _, s := range skills {
		if argStr(s, "scope") != "项目" {
			found = append(found, s)
		}
	}
	seen := map[string]bool{}
	out := []map[string]any{}
	for _, item := range found {
		name := argStr(item, "name")
		if name == "" || seen[name] {
			continue
		}
		seen[name] = true
		out = append(out, item)
	}
	return map[string]any{"commands": out}, nil
}

// ---- project info: memory files, MCP servers, skills ----

func readJSONFile(file string) (map[string]any, bool) {
	data, err := os.ReadFile(file)
	if err != nil {
		return nil, true
	}
	data = []byte(strings.TrimPrefix(string(data), bomPrefix))
	var v map[string]any
	if decodeJSON(data, &v) != nil || v == nil {
		return nil, false
	}
	return v, true
}

func (a *App) projectInfo(args map[string]any) (any, error) {
	root, err := ResolveProject(argStr(args, "project"))
	if err != nil {
		return nil, err
	}
	memory := []any{}
	home, _ := os.UserHomeDir()
	for _, m := range [][2]string{{"项目", filepath.Join(root, "CLAUDE.md")}, {"项目", filepath.Join(root, ".claude", "CLAUDE.md")},
		{"项目（本地）", filepath.Join(root, "CLAUDE.local.md")}, {"全局", filepath.Join(home, ".claude", "CLAUDE.md")}} {
		if data, err := os.ReadFile(m[1]); err == nil {
			memory = append(memory, map[string]any{"scope": m[0], "file": m[1], "text": clip(string(data), 6000), "level": levelOf(m[0])})
		}
	}
	warnings := []any{}
	servers := map[string]map[string]any{}
	add := func(config map[string]any, scope string) {
		if config == nil {
			return
		}
		list, _ := config["mcpServers"].(map[string]any)
		for name, raw := range list {
			v, ok := raw.(map[string]any)
			if !ok {
				continue
			}
			target := ""
			if u, ok := v["url"].(string); ok {
				target = hostOfURL(u)
			} else if c, ok := v["command"].(string); ok {
				target = filepath.Base(c)
			}
			kind, _ := v["type"].(string)
			if kind == "" {
				if _, ok := v["url"]; ok {
					kind = "http"
				} else {
					kind = "stdio"
				}
			}
			servers[name] = map[string]any{"name": name, "scope": scope, "type": kind, "target": target}
		}
	}
	readConfig := func(file string) map[string]any {
		cfg, ok := readJSONFile(file)
		if !ok {
			warnings = append(warnings, "无法读取 MCP 配置 "+file)
			return map[string]any{}
		}
		return cfg
	}
	user := readConfig(filepath.Join(home, ".claude.json"))
	local := readConfig(filepath.Join(root, ".mcp.json"))
	add(user, "全局")
	if projects, ok := user["projects"].(map[string]any); ok {
		if proj, ok := projects[root].(map[string]any); ok {
			add(proj, "项目")
		} else if proj, ok := projects[strings.ReplaceAll(root, `\`, "/")].(map[string]any); ok {
			add(proj, "项目")
		}
	}
	add(local, "项目")
	names := []string{}
	for name := range servers {
		names = append(names, name)
	}
	sort.Strings(names)
	mcp := []any{}
	for _, name := range names {
		item := servers[name]
		item["status"] = ""
		item["level"] = levelOf(argStr(item, "scope"))
		mcp = append(mcp, item)
	}
	skills := []any{}
	for _, s := range listSkills(root) {
		s["level"] = levelOf(argStr(s, "scope"))
		skills = append(skills, s)
	}
	return map[string]any{"memory": memory, "skills": skills, "mcp": mcp, "warnings": warnings}, nil
}

func levelOf(scope string) string {
	if strings.HasPrefix(scope, "项目") {
		return "project"
	}
	return "global"
}

func hostOfURL(u string) string {
	s := strings.TrimPrefix(strings.TrimPrefix(u, "https://"), "http://")
	if i := strings.IndexAny(s, "/?#"); i >= 0 {
		s = s[:i]
	}
	return s
}

// ---- paths printed in the terminal ----

var printedPathLine = regexp.MustCompile(`^(.*?)(?:\((\d+),(\d+)\)|:(\d+)(?::(\d+))?)$`)

func parsePrintedPath(value string) (string, int, int, error) {
	raw := strings.TrimSpace(value)
	if jsLen(raw) > 4096 {
		raw = jsSlice(raw, 4096)
	}
	text := strings.Trim(raw, `"'`)
	if text == "" {
		return "", 0, 0, errors.New("没有可打开的文件路径。")
	}
	m := printedPathLine.FindStringSubmatch(text)
	if m == nil {
		return text, 0, 0, nil
	}
	num := func(v string) int {
		n := 0
		for _, c := range v {
			if c < '0' || c > '9' {
				return 0
			}
			n = n*10 + int(c-'0')
		}
		return n
	}
	line, col := m[2], m[3]
	if line == "" {
		line, col = m[4], m[5]
	}
	return m[1], num(line), num(col), nil
}

func (a *App) resolveTerminalPath(args map[string]any) (any, error) {
	// A project is optional: a terminal outside the project tree still recognises absolute
	// paths, and the page relies on this to keep Windows from running the path.
	projectRoot, _ := ResolveProject(argStr(args, "project"))
	target, line, column, err := parsePrintedPath(argStr(args, "text"))
	if err != nil {
		return nil, err
	}
	if argStr(args, "root") == "remote" {
		return a.resolveTerminalPathRemote(args, target, line, column)
	}
	candidates := []string{}
	if filepath.IsAbs(target) {
		candidates = append(candidates, filepath.Clean(target))
	} else if cwd := argStr(args, "cwd"); cwd != "" && filepath.IsAbs(cwd) {
		candidates = append(candidates, filepath.Join(cwd, target))
	}
	if projectRoot != "" {
		if filepath.IsAbs(target) {
			candidates = append(candidates, filepath.Clean(target))
		} else {
			candidates = append(candidates, filepath.Join(projectRoot, target))
		}
	}
	seen := map[string]bool{}
	for _, c := range candidates {
		if seen[c] {
			continue
		}
		seen[c] = true
		if info, err := os.Stat(c); err == nil && info.Mode().IsRegular() {
			rel, _ := filepath.Rel(projectRoot, c)
			inProject := projectRoot != "" && rel != "" && rel != ".." &&
				!strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
			p := c
			if inProject {
				p = filepath.ToSlash(rel)
			}
			return map[string]any{"root": "local", "absolute": c, "inProject": inProject, "path": p, "line": line, "column": column}, nil
		}
	}
	return nil, errors.New("找不到这个文件：" + target)
}

func (a *App) readPathFile(args map[string]any) (any, error) {
	limit := 2_000_000
	b64, media := args["base64"] == true, args["media"] == true
	if media {
		limit = 20_000_000
	} else if b64 {
		limit = 5_000_000
	}
	p := argStr(args, "path")
	if argStr(args, "root") == "remote" {
		return a.readPathFileRemote(args, p, limit, b64, media)
	}
	if !filepath.IsAbs(p) || controlChars.MatchString(p) {
		return nil, errors.New("文件路径无效。")
	}
	info, err := os.Stat(p)
	if err != nil {
		return nil, errors.New("文件不存在。")
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("这不是普通文件。")
	}
	if info.Size() > int64(limit) {
		return nil, errors.New("文件超过 " + itoa(limit/1_000_000) + " MB，暂不支持预览。")
	}
	buf, err := os.ReadFile(p)
	if err != nil {
		return nil, err
	}
	if b64 || media {
		return map[string]any{"path": p, "size": len(buf), "data": base64.StdEncoding.EncodeToString(buf), "external": true}, nil
	}
	for _, c := range buf[:min(8000, len(buf))] {
		if c == 0 {
			return map[string]any{"path": p, "size": len(buf), "binary": true, "external": true}, nil
		}
	}
	bom := len(buf) >= 3 && buf[0] == 0xEF && buf[1] == 0xBB && buf[2] == 0xBF
	body := buf
	if bom {
		body = buf[3:]
	}
	eol := "lf"
	if strings.Contains(string(body[:min(200000, len(body))]), "\r\n") {
		eol = "crlf"
	}
	text := string(body)
	clipped := jsLen(text) > 400000
	if clipped {
		text = jsSlice(text, 400000)
	}
	return map[string]any{"path": p, "size": len(buf), "text": text, "clipped": clipped, "editable": !clipped,
		"hash": hashHex(buf), "bom": bom, "eol": eol, "external": true}, nil
}

func (a *App) writePathFile(args map[string]any) (any, error) {
	buf := encodeEditedText(argStr(args, "text"), argStr(args, "eol"), args["bom"] == true)
	if len(buf) > 5_000_000 {
		return nil, errors.New("文件超过 5 MB，暂不支持保存。")
	}
	force := args["force"] == true
	hash, hasHash := args["hash"].(string)
	if !force && !hasHash {
		return nil, errors.New("缺少文件校验值，请重新读取文件。")
	}
	p := argStr(args, "path")
	if argStr(args, "root") == "remote" {
		return a.writePathFileRemote(args, p, buf, force, hash)
	}
	if !filepath.IsAbs(p) || controlChars.MatchString(p) {
		return nil, errors.New("文件路径无效。")
	}
	info, err := os.Stat(p)
	if err != nil || !info.Mode().IsRegular() {
		return nil, errors.New("文件不存在。")
	}
	real, err := filepath.EvalSymlinks(p)
	if err != nil {
		return nil, err
	}
	current, err := os.ReadFile(real)
	if err != nil {
		return nil, err
	}
	if now := hashHex(current); !force && now != hash {
		return map[string]any{"saved": false, "conflict": true, "hash": now}, nil
	}
	tmp := filepath.Join(filepath.Dir(real), "."+filepath.Base(real)+"."+randomUUID()+".tmp")
	if err := os.WriteFile(tmp, buf, info.Mode().Perm()); err != nil {
		return nil, err
	}
	if err := os.Rename(tmp, real); err != nil {
		_ = os.Remove(tmp)
		return nil, err
	}
	return map[string]any{"saved": true, "path": p, "size": len(buf), "hash": hashHex(buf)}, nil
}

var _ = path.Base

func encodeBase64(b []byte) string { return base64.StdEncoding.EncodeToString(b) }

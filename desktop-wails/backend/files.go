package backend

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
)

var skipDirs = map[string]bool{"node_modules": true, ".git": true, "dist": true, "build": true, "__pycache__": true, ".venv": true, "venv": true, "target": true, ".next": true, ".cache": true, ".idea": true, ".vscode": true}

func hiddenName(n string) bool { return strings.HasPrefix(n, ".") && n != ".claude" && n != ".github" }

type projPath struct{ Name, Abs string }

// projectPath resolves a page-supplied relative path without letting it escape the project.
func projectPath(root, value string, allowRoot bool) (projPath, error) {
	text := strings.ReplaceAll(strings.TrimSpace(value), `\`, "/")
	name := strings.TrimLeft(text, "/")
	if name == "" {
		if allowRoot {
			return projPath{"", root}, nil
		}
		return projPath{}, errors.New("请选择项目里的文件。")
	}
	if filepath.IsAbs(name) {
		return projPath{}, errors.New("路径超出项目范围。")
	}
	for _, part := range strings.Split(name, "/") {
		if part == ".." || strings.EqualFold(part, ".git") {
			return projPath{}, errors.New("路径超出项目范围。")
		}
	}
	abs := filepath.Join(root, filepath.FromSlash(name))
	rel, err := filepath.Rel(root, abs)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return projPath{}, errors.New("路径超出项目范围。")
	}
	return projPath{Name: filepath.ToSlash(rel), Abs: abs}, nil
}

// hasSymlink reports whether any component of path is a link (the real path differs from the given one).
func hasSymlink(path string) bool {
	real, err := filepath.EvalSymlinks(path)
	if err != nil {
		return true
	}
	rel, err := filepath.Rel(path, real)
	return err != nil || rel != "."
}

func naturalLess(a, b string) bool {
	a, b = strings.ToLower(a), strings.ToLower(b)
	isDigit := func(c byte) bool { return c >= '0' && c <= '9' }
	for a != "" && b != "" {
		if isDigit(a[0]) && isDigit(b[0]) {
			i, j := 0, 0
			for i < len(a) && isDigit(a[i]) {
				i++
			}
			for j < len(b) && isDigit(b[j]) {
				j++
			}
			na, nb := strings.TrimLeft(a[:i], "0"), strings.TrimLeft(b[:j], "0")
			if len(na) != len(nb) {
				return len(na) < len(nb)
			}
			if na != nb {
				return na < nb
			}
			a, b = a[i:], b[j:]
			continue
		}
		if a[0] != b[0] {
			return a[0] < b[0]
		}
		a, b = a[1:], b[1:]
	}
	return len(a) < len(b)
}

func (a *App) listDir(args map[string]any) (any, error) {
	root, err := ResolveProject(argStr(args, "project"))
	if err != nil {
		return nil, err
	}
	target, err := projectPath(root, argStr(args, "path"), true)
	if err != nil {
		return nil, err
	}
	info, err := os.Lstat(target.Abs)
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, errors.New("这不是文件夹。")
	}
	entries, err := os.ReadDir(target.Abs)
	if err != nil {
		return nil, err
	}
	type found struct {
		name, path string
		dir        bool
	}
	list := []found{}
	for _, e := range entries {
		n := e.Name()
		if skipDirs[n] || hiddenName(n) || e.Type()&os.ModeSymlink != 0 {
			continue
		}
		child := n
		if target.Name != "" {
			child = target.Name + "/" + n
		}
		if e.IsDir() {
			list = append(list, found{n, child + "/", true})
		} else if e.Type().IsRegular() {
			list = append(list, found{n, child, false})
		}
	}
	sort.SliceStable(list, func(i, j int) bool {
		if list[i].dir != list[j].dir {
			return list[i].dir
		}
		return naturalLess(list[i].name, list[j].name)
	})
	out := []any{}
	for i, f := range list {
		if i == 2000 {
			break
		}
		out = append(out, map[string]any{"name": f.name, "path": f.path, "dir": f.dir})
	}
	return map[string]any{"root": root, "path": target.Name, "entries": out, "truncated": len(list) > 2000}, nil
}

func (a *App) readProjectFile(args map[string]any) (any, error) {
	limit := 2_000_000
	b64, media := args["base64"] == true, args["media"] == true
	if media {
		limit = 20_000_000
	} else if b64 {
		limit = 5_000_000
	}
	hint := "暂不支持预览。"
	if b64 {
		hint = "请改用 @ 引用。"
	}
	tooBig := errors.New("文件超过 " + strconv.Itoa(limit/1_000_000) + " MB，" + hint)
	root, err := ResolveProject(argStr(args, "project"))
	if err != nil {
		return nil, err
	}
	target, err := projectPath(root, argStr(args, "path"), false)
	if err != nil {
		return nil, err
	}
	info, err := os.Lstat(target.Abs)
	if errors.Is(err, os.ErrNotExist) {
		return nil, errors.New("文件不存在。")
	}
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || hasSymlink(target.Abs) {
		return nil, errors.New("无法安全读取文件：" + target.Name)
	}
	if info.Size() > int64(limit) {
		return nil, tooBig
	}
	buf, err := os.ReadFile(target.Abs)
	if err != nil {
		return nil, err
	}
	size := len(buf)
	if b64 || media {
		return map[string]any{"path": target.Name, "size": size, "data": base64.StdEncoding.EncodeToString(buf)}, nil
	}
	head := buf[:min(8000, size)]
	for _, c := range head {
		if c == 0 {
			return map[string]any{"path": target.Name, "size": size, "binary": true}, nil
		}
	}
	sum := sha256.Sum256(buf)
	bom := size >= 3 && buf[0] == 0xEF && buf[1] == 0xBB && buf[2] == 0xBF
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
	return map[string]any{"path": target.Name, "size": size, "text": text, "clipped": clipped, "editable": !clipped, "hash": hex.EncodeToString(sum[:]), "bom": bom, "eol": eol}, nil
}

package backend

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

func encodeEditedText(text, eol string, bom bool) []byte {
	v := strings.TrimPrefix(text, bomPrefix)
	v = strings.ReplaceAll(v, "\r\n", "\n")
	v = strings.ReplaceAll(v, "\r", "\n")
	if eol == "crlf" {
		v = strings.ReplaceAll(v, "\n", "\r\n")
	}
	if bom {
		v = bomPrefix + v
	}
	return []byte(v)
}

func hashHex(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

func (a *App) writeProjectFile(args map[string]any) (any, error) {
	buf := encodeEditedText(argStr(args, "text"), argStr(args, "eol"), args["bom"] == true)
	if len(buf) > 5_000_000 {
		return nil, errors.New("文件超过 5 MB，暂不支持保存。")
	}
	force := args["force"] == true
	hash, hasHash := args["hash"].(string)
	if !force && !hasHash {
		return nil, errors.New("缺少文件校验值，请重新读取文件。")
	}
	root, err := ResolveProject(argStr(args, "project"))
	if err != nil {
		return nil, err
	}
	target, err := projectPath(root, argStr(args, "path"), false)
	if err != nil {
		return nil, err
	}
	unsafe := errors.New("无法安全写入文件：" + target.Name)
	info, err := os.Lstat(target.Abs)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || hasSymlink(target.Abs) {
		return nil, unsafe
	}
	current, err := os.ReadFile(target.Abs)
	if err != nil {
		return nil, err
	}
	if now := hashHex(current); !force && now != hash {
		return map[string]any{"saved": false, "conflict": true, "hash": now}, nil
	}
	tmp := filepath.Join(filepath.Dir(target.Abs), "."+filepath.Base(target.Abs)+"."+randomUUID()+".tmp")
	if err := os.WriteFile(tmp, buf, info.Mode().Perm()); err != nil {
		return nil, err
	}
	if err := os.Rename(tmp, target.Abs); err != nil {
		_ = os.Remove(tmp)
		return nil, err
	}
	return map[string]any{"saved": true, "path": target.Name, "size": len(buf), "hash": hashHex(buf)}, nil
}

func assertLocalParent(abs string) error {
	parent := filepath.Dir(abs)
	info, err := os.Lstat(parent)
	if errors.Is(err, os.ErrNotExist) {
		return errors.New("上级文件夹不存在。")
	}
	if err != nil {
		return err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return errors.New("上级路径不是普通文件夹。")
	}
	if hasSymlink(parent) {
		return errors.New("上级路径包含符号链接，已拒绝操作。")
	}
	return nil
}

func assertLocalTargetFree(abs string) error {
	if _, err := os.Lstat(abs); err == nil {
		return errors.New("已存在同名文件或文件夹。")
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

// localTarget resolves project+path and checks that a new entry can be created there.
func localTarget(args map[string]any, key string) (projPath, error) {
	root, err := ResolveProject(argStr(args, "project"))
	if err != nil {
		return projPath{}, err
	}
	t, err := projectPath(root, argStr(args, key), false)
	if err != nil {
		return t, err
	}
	if err := assertLocalParent(t.Abs); err != nil {
		return t, err
	}
	return t, assertLocalTargetFree(t.Abs)
}

func (a *App) createProjectFile(args map[string]any) (any, error) {
	t, err := localTarget(args, "path")
	if err != nil {
		return nil, err
	}
	f, err := os.OpenFile(t.Abs, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		return nil, err
	}
	_ = f.Close()
	return map[string]any{"created": true, "path": t.Name}, nil
}

func (a *App) createProjectDir(args map[string]any) (any, error) {
	t, err := localTarget(args, "path")
	if err != nil {
		return nil, err
	}
	if err := os.Mkdir(t.Abs, 0o755); err != nil {
		return nil, err
	}
	return map[string]any{"created": true, "path": t.Name}, nil
}

func (a *App) deleteProjectPath(args map[string]any) (any, error) {
	root, err := ResolveProject(argStr(args, "project"))
	if err != nil {
		return nil, err
	}
	t, err := projectPath(root, argStr(args, "path"), false)
	if err != nil {
		return nil, err
	}
	info, err := os.Lstat(t.Abs)
	if errors.Is(err, os.ErrNotExist) {
		return nil, errors.New("文件或文件夹不存在。")
	}
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("无法删除符号链接。")
	}
	if hasSymlink(t.Abs) {
		return nil, errors.New("路径包含符号链接，已拒绝删除。")
	}
	if info.IsDir() {
		err = os.RemoveAll(t.Abs)
	} else {
		err = os.Remove(t.Abs)
	}
	if err != nil {
		return nil, err
	}
	return map[string]any{"deleted": true, "path": t.Name}, nil
}

func (a *App) renameProjectPath(args map[string]any) (any, error) {
	root, err := ResolveProject(argStr(args, "project"))
	if err != nil {
		return nil, err
	}
	src, err := projectPath(root, argStr(args, "from"), false)
	if err != nil {
		return nil, err
	}
	dst, err := projectPath(root, argStr(args, "to"), false)
	if err != nil {
		return nil, err
	}
	if dst.Name == src.Name {
		return map[string]any{"renamed": true, "from": src.Name, "to": dst.Name}, nil
	}
	if strings.HasPrefix(dst.Name, src.Name+"/") {
		return nil, errors.New("不能移动到自己的子目录。")
	}
	info, err := os.Lstat(src.Abs)
	if errors.Is(err, os.ErrNotExist) {
		return nil, errors.New("文件或文件夹不存在。")
	}
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil, errors.New("无法重命名符号链接。")
	}
	if hasSymlink(src.Abs) {
		return nil, errors.New("路径包含符号链接，已拒绝重命名。")
	}
	if err := assertLocalParent(dst.Abs); err != nil {
		return nil, err
	}
	if err := assertLocalTargetFree(dst.Abs); err != nil {
		return nil, err
	}
	if err := os.Rename(src.Abs, dst.Abs); err != nil {
		return nil, errors.New("重命名失败：" + err.Error())
	}
	return map[string]any{"renamed": true, "from": src.Name, "to": dst.Name}, nil
}

// startDetached launches a desktop helper (Explorer, xdg-open) without waiting for it.
func startDetached(name string, args ...string) {
	cmd := exec.Command(name, args...)
	if cmd.Start() == nil {
		go func() { _ = cmd.Wait() }()
	}
}

func openWithSystem(target string) {
	switch runtime.GOOS {
	case "windows":
		startDetached("explorer.exe", target)
	case "darwin":
		startDetached("open", target)
	default:
		startDetached("xdg-open", target)
	}
}

func (a *App) revealProjectPath(args map[string]any) (any, error) {
	root, err := ResolveProject(argStr(args, "project"))
	if err != nil {
		return nil, err
	}
	t, err := projectPath(root, argStr(args, "path"), true)
	if err != nil {
		return nil, err
	}
	info, err := os.Lstat(t.Abs)
	if errors.Is(err, os.ErrNotExist) {
		return nil, errors.New("文件或文件夹不存在。")
	}
	if err != nil {
		return nil, err
	}
	switch runtime.GOOS {
	case "windows":
		startDetached("explorer.exe", "/select,"+t.Abs)
	case "darwin":
		startDetached("open", "-R", t.Abs)
	default:
		dir := t.Abs
		if !info.IsDir() {
			dir = filepath.Dir(t.Abs)
		}
		startDetached("xdg-open", dir)
	}
	return map[string]any{"revealed": true, "path": t.Name}, nil
}

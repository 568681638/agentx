package backend

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// runGit runs git with the same safety flags as the Node build and returns stdout and the exit code.
func runGit(dir string, args ...string) (string, int, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	full := append([]string{"--no-optional-locks", "--literal-pathspecs", "-c", "core.fsmonitor=false"}, args...)
	cmd := exec.CommandContext(ctx, "git", full...)
	cmd.Dir = dir
	hideWindow(cmd)
	var out bytes.Buffer
	cmd.Stdout = &out
	err := cmd.Run()
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		return out.String(), exit.ExitCode(), nil
	}
	if err != nil {
		return "", -1, err
	}
	return out.String(), 0, nil
}

func gitTop(project string) (string, error) {
	out, code, err := runGit(project, "rev-parse", "--show-toplevel")
	if err != nil || code != 0 {
		return "", errors.New("当前项目没有可用的 Git 仓库，请确认 Git 已安装。")
	}
	return strings.TrimRight(out, "\r\n"), nil
}

type gitFile struct{ Name, Status string }

func gitFiles(root string) ([]gitFile, error) {
	out, code, err := runGit(root, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames")
	if err != nil || code != 0 {
		return nil, errors.New("无法读取 Git 状态。")
	}
	files := []gitFile{}
	for _, entry := range strings.Split(out, "\x00") {
		if len(entry) >= 3 {
			files = append(files, gitFile{Name: entry[3:], Status: entry[:2]})
		}
	}
	return files, nil
}

func gitFilesJSON(files []gitFile) []any {
	out := []any{}
	for _, f := range files {
		out = append(out, map[string]any{"name": f.Name, "status": f.Status})
	}
	return out
}

func (a *App) gitStatus(args map[string]any) (any, error) {
	local, err := ResolveProject(argStr(args, "project"))
	if err != nil {
		return nil, err
	}
	root, err := gitTop(local)
	if err != nil {
		return nil, err
	}
	files, err := gitFiles(root)
	if err != nil {
		return nil, err
	}
	prefix := ""
	if rel, err := filepath.Rel(filepath.FromSlash(root), local); err == nil && rel != "." {
		prefix = filepath.ToSlash(rel)
	}
	return map[string]any{"root": root, "files": gitFilesJSON(files), "prefix": prefix}, nil
}

// untrackedSafe allows previewing only ordinary, unlinked files of a sane size inside the repository.
func untrackedSafe(root, file string) bool {
	for _, part := range strings.Split(filepath.ToSlash(file), "/") {
		if part == ".." || strings.EqualFold(part, ".git") {
			return false
		}
	}
	abs := filepath.Join(filepath.FromSlash(root), filepath.FromSlash(file))
	info, err := os.Lstat(abs)
	return err == nil && info.Mode().IsRegular() && info.Size() <= 16_000_000 && !hasSymlink(abs)
}

func (a *App) reviewGit(project, file string, hasFile bool) (any, error) {
	local, err := ResolveProject(project)
	if err != nil {
		return nil, err
	}
	root, err := gitTop(local)
	if err != nil {
		return nil, err
	}
	files, err := gitFiles(root)
	if err != nil {
		return nil, err
	}
	if !hasFile {
		return map[string]any{"root": root, "files": gitFilesJSON(files)}, nil
	}
	var entry *gitFile
	for i := range files {
		if files[i].Name == file {
			entry = &files[i]
		}
	}
	if entry == nil {
		return nil, errors.New("该文件的状态已变化，请重新打开 Git 改动。")
	}
	base := []string{"diff", "--no-ext-diff", "--no-textconv", "--no-color"}
	diff := func(extra ...string) (string, error) {
		out, code, err := runGit(root, append(append([]string{}, base...), extra...)...)
		if err != nil || code > 1 {
			return "", errors.New("无法读取 Git 差异。")
		}
		return out, nil
	}
	if entry.Status == "??" {
		if !untrackedSafe(root, file) {
			return map[string]any{"untracked": "", "note": "此未跟踪文件无法安全预览。"}, nil
		}
		text, err := diff("--no-index", "--", os.DevNull, file)
		if err != nil {
			return nil, err
		}
		return map[string]any{"untracked": clip(text, 100000)}, nil
	}
	staged, working := "", ""
	if entry.Status[0] != ' ' {
		if staged, err = diff("--cached", "--", file); err != nil {
			return nil, err
		}
	}
	if entry.Status[1] != ' ' {
		if working, err = diff("--", file); err != nil {
			return nil, err
		}
	}
	return map[string]any{"staged": clip(staged, 100000), "working": clip(working, 100000)}, nil
}

func (a *App) gitDiff(args map[string]any) (any, error) {
	file, hasFile := args["file"].(string)
	return a.reviewGit(argStr(args, "project"), file, hasFile)
}

func (a *App) gitReview(args map[string]any) (any, error) {
	s, err := a.Sessions.Load(argStr(args, "id"))
	if err != nil {
		return nil, err
	}
	if argStr(args, "root") == "remote" {
		review := copyMap(args)
		review["project"] = argStr(s, "project")
		return a.reviewGitRemote(review)
	}
	file, hasFile := args["file"].(string)
	return a.reviewGit(argStr(s, "project"), file, hasFile)
}

package backend

import (
	"agentx/internal/posixpath"
	"errors"
	"strings"
	"time"
)

func posixNormalize(p string) string { return posixpath.Normalize(p) }

func posixJoin(parts ...string) string { return posixpath.Join(parts...) }

func posixRel(base, target string) string { return posixpath.Rel(base, target) }

func (a *App) createRemote(args map[string]any, kind string) (any, error) {
	remote, err := a.remoteFor(argStr(args, "project"))
	if err != nil {
		return nil, err
	}
	name, err := remoteRelative(argStr(args, "path"), false)
	if err != nil {
		return nil, err
	}
	if kind == "dir" {
		err = CreateRemoteDir(remote, name)
	} else {
		err = CreateRemoteFile(remote, name)
	}
	if err != nil {
		return nil, err
	}
	return map[string]any{"created": true, "path": name, "remote": true}, nil
}

func (a *App) deleteRemote(args map[string]any) (any, error) {
	remote, err := a.remoteFor(argStr(args, "project"))
	if err != nil {
		return nil, err
	}
	name, err := remoteRelative(argStr(args, "path"), false)
	if err != nil {
		return nil, err
	}
	if err := RemoveRemotePath(remote, name); err != nil {
		return nil, err
	}
	return map[string]any{"deleted": true, "path": name, "remote": true}, nil
}

func (a *App) renameRemote(args map[string]any) (any, error) {
	remote, err := a.remoteFor(argStr(args, "project"))
	if err != nil {
		return nil, err
	}
	from, err := remoteRelative(argStr(args, "from"), false)
	if err != nil {
		return nil, err
	}
	to, err := remoteRelative(argStr(args, "to"), false)
	if err != nil {
		return nil, err
	}
	if from == to {
		return map[string]any{"renamed": true, "from": from, "to": to, "remote": true}, nil
	}
	if err := RenameRemotePath(remote, from, to); err != nil {
		return nil, err
	}
	return map[string]any{"renamed": true, "from": from, "to": to, "remote": true}, nil
}

func (a *App) gitStatusRemote(args map[string]any) (any, error) {
	remote, err := a.remoteFor(argStr(args, "project"))
	if err != nil {
		return nil, err
	}
	root, files, err := GitRemoteStatus(remote)
	if err != nil {
		return nil, err
	}
	return map[string]any{"root": root, "files": gitFilesJSON(files), "remote": true,
		"prefix": posixRel(root, remote.Directory)}, nil
}

func (a *App) reviewGitRemote(args map[string]any) (any, error) {
	remote, err := a.remoteFor(argStr(args, "project"))
	if err != nil {
		return nil, err
	}
	file, hasFile := args["file"].(string)
	root, files, err := GitRemoteStatus(remote)
	if err != nil {
		return nil, err
	}
	if !hasFile {
		return map[string]any{"root": root, "files": gitFilesJSON(files), "remote": true}, nil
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
	if entry.Status == "??" {
		out, err := GitRemoteDiff(remote, file, "untracked")
		if err != nil {
			return nil, err
		}
		return map[string]any{"untracked": clip(string(out), 100000), "remote": true}, nil
	}
	staged, working := "", ""
	if entry.Status[0] != ' ' {
		out, err := GitRemoteDiff(remote, file, "staged")
		if err != nil {
			return nil, err
		}
		staged = string(out)
	}
	if entry.Status[1] != ' ' {
		out, err := GitRemoteDiff(remote, file, "working")
		if err != nil {
			return nil, err
		}
		working = string(out)
	}
	return map[string]any{"staged": clip(staged, 100000), "working": clip(working, 100000), "remote": true}, nil
}

// resolveTerminalPathRemote finds a path printed in a remote terminal by probing the candidates over SSH.
func (a *App) resolveTerminalPathRemote(args map[string]any, target string, line, column int) (any, error) {
	remote, err := a.remoteFor(argStr(args, "project"))
	if err != nil {
		return nil, err
	}
	base := remote.Directory
	if cwd := argStr(args, "cwd"); strings.HasPrefix(cwd, "/") {
		base = cwd
	}
	candidates := []string{}
	if strings.HasPrefix(target, "/") {
		candidates = append(candidates, target)
	} else {
		candidates = append(candidates, posixJoin(base, target), posixJoin(remote.Directory, target))
	}
	uniq := []string{}
	seen := map[string]bool{}
	for _, c := range candidates {
		n := posixNormalize(c)
		if !seen[n] {
			seen[n] = true
			uniq = append(uniq, n)
		}
	}
	quoted := make([]string, len(uniq))
	for i, c := range uniq {
		quoted[i] = ShellQuote(c)
	}
	script := "for f in " + strings.Join(quoted, " ") + "; do\n" +
		"  if [ -f \"$f\" ]; then printf \"FOUND\\t%s\\n\" \"$f\"; break; fi\n" +
		"done\n"
	out, _, _, err := runRemote(remote, script, 20*time.Second, 8_000_000)
	if err != nil {
		return nil, err
	}
	found := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(string(out)), "FOUND\t"))
	if found == "" {
		return nil, errors.New("远程主机上找不到这个文件：" + target)
	}
	rel := posixRel(remote.Directory, found)
	inProject := rel != "" && !strings.HasPrefix(rel, "..") && !strings.HasPrefix(rel, "/")
	p := found
	if inProject {
		p = rel
	}
	return map[string]any{"root": "remote", "absolute": found, "inProject": inProject, "path": p, "line": line, "column": column}, nil
}

// readPathFileRemote reads a file by absolute remote path (paths printed in the terminal may sit anywhere).
func (a *App) readPathFileRemote(args map[string]any, p string, limit int, b64, media bool) (any, error) {
	remote, err := a.remoteFor(argStr(args, "project"))
	if err != nil {
		return nil, err
	}
	if !strings.HasPrefix(p, "/") || controlChars.MatchString(p) {
		return nil, errors.New("远程文件路径无效。")
	}
	buf, size, err := ReadRemote(remote, p, limit)
	if err != nil {
		var re *remoteError
		if errors.As(err, &re) && re.code == 93 {
			return nil, errors.New("文件超过 " + itoa(limit/1_000_000) + " MB，暂不支持预览。")
		}
		return nil, err
	}
	if b64 || media {
		return map[string]any{"path": p, "size": size, "data": encodeBase64(buf), "external": true, "remote": true}, nil
	}
	for _, c := range buf[:min(8000, len(buf))] {
		if c == 0 {
			return map[string]any{"path": p, "size": size, "binary": true, "external": true, "remote": true}, nil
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
	return map[string]any{"path": p, "size": size, "text": text, "clipped": clipped, "editable": !clipped,
		"hash": hashHex(buf), "bom": bom, "eol": eol, "external": true, "remote": true}, nil
}

// writePathFileRemote saves a remote file that was opened by absolute path, checking the hash first.
func (a *App) writePathFileRemote(args map[string]any, p string, buf []byte, force bool, hash string) (any, error) {
	remote, err := a.remoteFor(argStr(args, "project"))
	if err != nil {
		return nil, err
	}
	if !strings.HasPrefix(p, "/") || controlChars.MatchString(p) {
		return nil, errors.New("远程文件路径无效。")
	}
	exists, current, err := HashRemote(remote, p)
	if err != nil {
		return nil, err
	}
	if !exists {
		return map[string]any{"saved": false, "missing": true}, nil
	}
	if !force && current != hash {
		return map[string]any{"saved": false, "conflict": true, "hash": current}, nil
	}
	if err := WriteRemote(remote, p, buf); err != nil {
		return nil, err
	}
	return map[string]any{"saved": true, "path": p, "size": len(buf), "hash": hashHex(buf), "remote": true}, nil
}

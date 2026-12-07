package backend

import (
	"errors"
	"os"
)

// terminalCall dispatches the terminal_* calls, resolving the project and its binding first.
func (a *App) terminalCall(name string, args map[string]any) (any, error) {
	id := argStr(args, "id")
	switch name {
	case "terminal_input":
		return a.Terminals.Input(id, argStr(args, "data"))
	case "terminal_resize":
		return a.Terminals.Resize(id, args["cols"], args["rows"])
	case "terminal_run":
		return a.Terminals.Run(id, argStr(args, "command"))
	case "terminal_poll":
		return a.Terminals.Poll(id, args["offset"], args["wait"])
	case "terminal_interrupt":
		return a.Terminals.Interrupt(id)
	case "terminal_close":
		return a.Terminals.Close(id)
	}
	project, err := ResolveProject(argStr(args, "project"))
	if err != nil {
		return nil, err
	}
	if argStr(args, "root") == "remote" {
		remote, ok := a.Remotes.Get(project)
		if !ok {
			return nil, errors.New("这个项目还没有绑定远程目录。")
		}
		return a.Terminals.Open("remote", &remote, "", args["cols"], args["rows"])
	}
	cwd := project
	if value := argStr(args, "cwd"); value != "" {
		target, err := projectPath(project, value, true)
		if err != nil {
			return nil, err
		}
		info, err := os.Stat(target.Abs)
		if err != nil || !info.IsDir() {
			return nil, errors.New("终端的工作目录不存在。")
		}
		cwd = target.Abs
	}
	return a.Terminals.Open("local", nil, cwd, args["cols"], args["rows"])
}

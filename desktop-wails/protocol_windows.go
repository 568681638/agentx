//go:build windows

package main

import (
	"strings"

	"golang.org/x/sys/windows/registry"
)

// registerProtocol makes notification clicks open this exe: agentx://session/<id>.
func registerProtocol(exe string) {
	key, _, err := registry.CreateKey(registry.CURRENT_USER, `Software\Classes\wails`, registry.ALL_ACCESS)
	if err != nil {
		return
	}
	defer key.Close()
	_ = key.SetStringValue("", "URL:wails")
	_ = key.SetStringValue("URL Protocol", "")
	if icon, _, err := registry.CreateKey(registry.CURRENT_USER, `Software\Classes\wails\DefaultIcon`, registry.ALL_ACCESS); err == nil {
		_ = icon.SetStringValue("", `"`+exe+`",0`)
		icon.Close()
	}
	if command, _, err := registry.CreateKey(registry.CURRENT_USER, `Software\Classes\wails\shell\open\command`, registry.ALL_ACCESS); err == nil {
		_ = command.SetStringValue("", `"`+exe+`" "%1"`)
		command.Close()
	}
}

// sessionFromArgs reads agentx://session/<id> from the command line.
func sessionFromArgs(args []string) string {
	for _, arg := range args {
		if !strings.HasPrefix(strings.ToLower(arg), "agentx://") {
			continue
		}
		rest := arg[len("agentx://"):]
		if i := strings.IndexAny(rest, "?#"); i >= 0 {
			rest = rest[:i]
		}
		id := strings.TrimPrefix(rest, "session/")
		if validSessionID(id) {
			return id
		}
	}
	return ""
}

func validSessionID(id string) bool {
	if len(id) == 0 || len(id) > 128 {
		return false
	}
	for _, c := range id {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-' || c == '_' || c == '.') {
			return false
		}
	}
	return true
}

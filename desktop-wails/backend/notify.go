package backend

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// notifyReplyComplete shows a desktop notification when a reply finishes.
// The packaged Show-ReplyNotification.ps1 reads the CC_NOTIFICATION_* variables.
func (a *App) notifyReplyComplete(session Session) {
	if !a.loadSettings().Notify {
		return
	}
	script := filepath.Join(a.UIRoot, "Show-ReplyNotification.ps1")
	if _, err := os.Stat(script); err != nil {
		return
	}
	clean := func(value string, limit int) string {
		value = strings.Map(func(r rune) rune {
			if r < 0x20 || r == 0x7f {
				return ' '
			}
			return r
		}, value)
		return jsSlice(strings.TrimSpace(value), limit)
	}
	title := clean(argStr(session, "title"), 80)
	if title == "" {
		title = appName
	}
	project := clean(a.Projects.Names()[argStr(session, "project")], 48)
	if project == "" {
		project = clean(filepath.Base(argStr(session, "project")), 48)
	}
	body := "回复已完成"
	if project != "" {
		body = project + " · 回复已完成"
	}
	link := "agentx://session/" + urlEscape(argStr(session, "id"))
	powershell := filepath.Join(os.Getenv("SystemRoot"), "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
	cmd := exec.Command(powershell, "-NoProfile", "-NonInteractive", "-File", script)
	cmd.Env = append(os.Environ(),
		"CC_NOTIFICATION_APP_NAME="+appName,
		"CC_NOTIFICATION_TITLE="+title,
		"CC_NOTIFICATION_BODY="+body,
		"CC_NOTIFICATION_LINK="+link,
	)
	hideWindow(cmd)
	if err := cmd.Start(); err == nil {
		go func() { _ = cmd.Wait() }()
	}
}

func urlEscape(s string) string {
	const hex = "0123456789ABCDEF"
	var out strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.' || c == '~' {
			out.WriteByte(c)
			continue
		}
		out.WriteByte('%')
		out.WriteByte(hex[c>>4])
		out.WriteByte(hex[c&0x0f])
	}
	return out.String()
}

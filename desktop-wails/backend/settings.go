package backend

import (
	"errors"
	"os"

	"agentx/internal/jsutil"
)

// AppSettings are the preferences the settings dialog edits. They live next to the
// sessions and SSH profiles, so the whole app state stays in one data folder.
type AppSettings struct {
	Notify          bool `json:"notify"`
	TerminalFont    int  `json:"terminalFontSize"`
	EditorWrap      bool `json:"editorWrap"`
	RestoreTerminal bool `json:"terminalOnStart"`
}

func defaultSettings() AppSettings {
	return AppSettings{Notify: true, TerminalFont: 12, EditorWrap: false, RestoreTerminal: true}
}

func (a *App) settingsPath() string { return a.Store.File("settings.json") }

func (a *App) loadSettings() AppSettings {
	out := defaultSettings()
	data, err := os.ReadFile(a.settingsPath())
	if err != nil {
		return out
	}
	// Missing fields keep their defaults; unknown fields are ignored.
	_ = decodeJSON(data, &out)
	if out.TerminalFont < 10 || out.TerminalFont > 24 {
		out.TerminalFont = 12
	}
	return out
}

func (a *App) saveSettings(next AppSettings) error {
	data, err := marshalJSON(next)
	if err != nil {
		return err
	}
	return WriteFileAtomic(a.settingsPath(), data, 0o644)
}

func (a *App) getSettings() (any, error) {
	s := a.loadSettings()
	return map[string]any{
		"settings": map[string]any{
			"notify": s.Notify, "terminalFontSize": s.TerminalFont,
			"editorWrap": s.EditorWrap, "terminalOnStart": s.RestoreTerminal,
		},
		"dataDir":      a.Store.Root,
		"sshStore":     a.Store.File("ssh-profiles.json"),
		"settingsFile": a.settingsPath(),
	}, nil
}

func (a *App) setSettings(args map[string]any) (any, error) {
	raw, _ := args["settings"].(map[string]any)
	if raw == nil {
		return nil, errors.New("设置内容无效。")
	}
	current := a.loadSettings()
	if v, ok := raw["notify"].(bool); ok {
		current.Notify = v
	}
	if v, ok := raw["editorWrap"].(bool); ok {
		current.EditorWrap = v
	}
	if v, ok := raw["terminalOnStart"].(bool); ok {
		current.RestoreTerminal = v
	}
	if v, ok := raw["terminalFontSize"]; ok {
		font := int(jsutil.Number(v))
		if font < 10 || font > 24 {
			return nil, errors.New("终端字号需要在 10 到 24 之间。")
		}
		current.TerminalFont = font
	}
	if err := a.saveSettings(current); err != nil {
		return nil, err
	}
	return a.getSettings()
}

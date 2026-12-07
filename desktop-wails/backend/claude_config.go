package backend

import (
	"agentx/internal/jsutil"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
)

var (
	claudeModes   = []string{"manual", "plan", "acceptEdits", "auto", "dontAsk", "bypassPermissions"}
	claudeEfforts = []string{"", "low", "medium", "high", "xhigh", "max"}
)

// ModelChoice is one entry of the model picker.
type ModelChoice struct {
	Value string `json:"value"`
	Label string `json:"label,omitempty"`
}

var claudeModelAliases = []ModelChoice{
	{"sonnet", "Sonnet 5.5"},
	{"opus", "Opus 5.5"},
	{"haiku", "Haiku 5.5"},
}

// claudeHome is CLAUDE_CONFIG_DIR or ~/.claude.
func claudeHome() string {
	if dir := os.Getenv("CLAUDE_CONFIG_DIR"); dir != "" {
		return dir
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".claude")
}

func readSettings(file string) map[string]any {
	data, err := os.ReadFile(file)
	if err != nil {
		return nil
	}
	var v map[string]any
	if decodeJSON(data, &v) != nil {
		return nil
	}
	return v
}

// jsLen is the JS string length (UTF-16 code units), so limits match the Node build.
func jsLen(s string) int { return jsutil.Len(s) }

func jsSlice(s string, n int) string { return jsutil.Slice(s, n) }

// ClaudeModelChoices builds the picker like Claude Code does: built-in aliases plus the user's modelPicker.options.
// It reads settings on every call, so edits apply without a restart.
func ClaudeModelChoices() []ModelChoice {
	choices := []ModelChoice{{Value: ""}}
	index := map[string]int{"": 0}
	set := func(c ModelChoice) {
		if i, ok := index[c.Value]; ok {
			choices[i] = c
			return
		}
		index[c.Value] = len(choices)
		choices = append(choices, c)
	}
	for _, m := range claudeModelAliases {
		set(m)
	}
	picker, _ := readSettings(filepath.Join(claudeHome(), "settings.json"))["modelPicker"].(map[string]any)
	options, _ := picker["options"].([]any)
	for _, o := range options {
		opt, ok := o.(map[string]any)
		if !ok {
			continue
		}
		value, _ := opt["model"].(string)
		value = strings.TrimSpace(value)
		if value == "" || jsLen(value) > 200 {
			continue
		}
		label, _ := opt["label"].(string)
		set(ModelChoice{Value: value, Label: jsSlice(strings.TrimSpace(label), 80)})
	}
	return choices
}

func claudeModelValid(value string) bool {
	for _, c := range ClaudeModelChoices() {
		if c.Value == value {
			return true
		}
	}
	return false
}

// ClaudeValidate checks a session option against what the CLI accepts.
func ClaudeValidate(option, value string) bool {
	switch option {
	case "model":
		return claudeModelValid(value)
	case "mode":
		return slices.Contains(claudeModes, value)
	case "effort":
		return slices.Contains(claudeEfforts, value)
	}
	return false
}

// ClaudePermissionDefault inherits the permission mode Claude Code itself would use for the project:
// user settings first, then the project's settings.json and settings.local.json (later files win).
func ClaudePermissionDefault(project string) string {
	files := []string{filepath.Join(claudeHome(), "settings.json")}
	if project != "" {
		files = append(files, filepath.Join(project, ".claude", "settings.json"), filepath.Join(project, ".claude", "settings.local.json"))
	}
	mode := "default"
	for _, f := range files {
		perms, _ := readSettings(f)["permissions"].(map[string]any)
		if m, ok := perms["defaultMode"].(string); ok {
			mode = m
		}
	}
	if mode == "default" {
		return "manual"
	}
	if slices.Contains(claudeModes, mode) {
		return mode
	}
	return "manual"
}

// The service may be started from inside a Claude Code session; its CLIs must not inherit that
// session's identity, IDE connection or messaging channel.
var inheritedSessionVariables = []string{
	"CLAUDECODE", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_SESSION_ATTENDED",
	"CLAUDE_CODE_SSE_PORT", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_EXECPATH",
	"CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN",
}

// SDKCheckpointEnvironment is the environment for Claude CLI children.
func SDKCheckpointEnvironment() []string {
	out := []string{}
	for _, kv := range os.Environ() {
		name := kv
		if i := strings.IndexByte(kv, '='); i > 0 {
			name = kv[:i]
		}
		if slices.Contains(inheritedSessionVariables, name) || name == "CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING" {
			continue
		}
		out = append(out, kv)
	}
	return append(out, "CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=true")
}

// FindClaudeExecutable resolves the Claude Code CLI: CC_SIDEBAR_CLAUDE_EXECUTABLE, the npm native
// binary, then claude on PATH. The CLI is a standalone executable and needs no Node at run time.
func FindClaudeExecutable() (string, error) {
	if configured := os.Getenv("CC_SIDEBAR_CLAUDE_EXECUTABLE"); configured != "" {
		if !filepath.IsAbs(configured) {
			return "", errors.New("Claude Code CLI 的配置路径必须是绝对路径。")
		}
		if _, err := os.Stat(configured); err != nil {
			return "", err
		}
		return configured, nil
	}
	if runtime.GOOS == "windows" {
		appData := os.Getenv("APPDATA")
		if appData == "" {
			home, _ := os.UserHomeDir()
			appData = home
		}
		native := filepath.Join(appData, "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe")
		if _, err := os.Stat(native); err == nil {
			return native, nil
		}
		if path, err := exec.LookPath("claude.exe"); err == nil {
			return path, nil
		}
		return "claude.exe", nil
	}
	return "claude", nil
}

package backend

import (
	"agentx/internal/jsutil"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
)

type fileCacheEntry struct {
	time int64
	list []map[string]any
}

func timeNowMillis() int64 { return jsutil.TimeNowMillis() }

// openURLDefault asks the OS shell to open a URL, which uses the default browser and its
// default profile. Passing it to a specific browser would lose the user's logged-in sessions.
func openURLDefault(url string) {
	if runtime.GOOS == "windows" {
		cmd := exec.Command("rundll32.exe", "url.dll,FileProtocolHandler", url)
		hideWindow(cmd)
		if err := cmd.Start(); err == nil {
			go func() { _ = cmd.Wait() }()
			return
		}
	}
	openWithSystem(url)
}

func findEdge() string {
	for _, base := range []string{os.Getenv("ProgramFiles(x86)"), os.Getenv("ProgramFiles"), os.Getenv("LOCALAPPDATA")} {
		if base == "" {
			continue
		}
		candidate := filepath.Join(base, "Microsoft", "Edge", "Application", "msedge.exe")
		if _, err := os.Stat(candidate); err == nil {
			return candidate
		}
	}
	return ""
}

// openInEdgeProfile opens a link in Edge's last-used profile when Edge is the default browser,
// because ShellExecute can land in a profile the user is not signed into. It reports whether it handled the link.
func openInEdgeProfile(url string) bool {
	if runtime.GOOS != "windows" {
		return false
	}
	cmd := exec.Command("reg.exe", "query", `HKCU\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\https\UserChoice`, "/v", "ProgId")
	hideWindow(cmd)
	out, err := cmd.Output()
	if err != nil || !strings.Contains(strings.ToLower(string(out)), "msedgehtm") {
		return false
	}
	edge := findEdge()
	if edge == "" {
		return false
	}
	data, err := os.ReadFile(filepath.Join(os.Getenv("LOCALAPPDATA"), "Microsoft", "Edge", "User Data", "Local State"))
	if err != nil {
		return false
	}
	var state map[string]any
	if decodeJSON(data, &state) != nil {
		return false
	}
	profile, _ := state["profile"].(map[string]any)
	last, _ := profile["last_used"].(string)
	if last == "" {
		return false
	}
	startDetached(edge, "--profile-directory="+last, url)
	return true
}

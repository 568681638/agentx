package backend

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"io"
	"io/fs"
	"net/http"
	"path"
	"regexp"
	"strings"
	"sync"
)

// App wires the storage layers to the HTTP protocol that chat.html already speaks.
type App struct {
	PickFolder func() (string, error) // set by the desktop shell: native folder dialog
	PickFile   func() (string, error) // set by the desktop shell: native file dialog
	cacheMu    sync.Mutex
	fileCache  map[string]fileCacheEntry

	Store          *Store
	Clip           *Clipboard
	Projects       *Projects
	Sessions       *Sessions
	UI             fs.FS  // holds chat.html, vendor/ and assets/
	UIRoot         string // directory backing UI, for helper scripts
	Port           string
	DefaultProject string
	Token          string
	pendingUI      any

	Remotes   *ProjectRemotes
	Engine    *Engine
	Claude    *ClaudeAgent
	Codex     *CodexAgent
	Terminals *Terminals

	subMu       sync.Mutex
	submissions map[string]*sync.Mutex // serialises send_message per session
	settings    map[string]bool        // sessions whose settings are being changed
}

const appName = "agentx"

func NewApp(root string, ui fs.FS, port, defaultProject string) (*App, error) {
	store := &Store{Root: root}
	token, err := store.Token()
	if err != nil {
		return nil, err
	}
	a := &App{
		Store: store, Clip: NewClipboard(store), Projects: NewProjects(store), Sessions: NewSessions(store),
		UI: ui, UIRoot: root, Port: port, DefaultProject: defaultProject, Token: token,
		Remotes: NewProjectRemotes(store), submissions: map[string]*sync.Mutex{}, settings: map[string]bool{},
		Terminals: NewTerminals(),
	}
	a.Engine = &Engine{Sessions: a.Sessions, Raw: NewRawStore(store), Runs: NewRuns()}
	a.Engine.StartRun = func(session, message Session, queue []Session, version int64) {
		a.startRun(session, message, queue, version)
	}
	a.Engine.Notify = a.notifyReplyComplete
	a.Claude = NewClaudeAgent(a.Engine, store.Uploads(), a.Remotes.ProjectAgentContext)
	a.Codex = NewCodexAgent(a.Engine, store.Uploads(), a.Remotes.ProjectAgentContext)
	return a, nil
}

// Shutdown stops every agent process this app started, so closing the window leaves nothing behind.
func (a *App) Shutdown() {
	a.Terminals.CloseAll()
	a.Claude.DisposeAll()
	a.Codex.DisposeAll()
}

func (a *App) base() string { return "http://127.0.0.1:" + a.Port }

func (a *App) interfaceHTML() (revision, html string, err error) {
	data, err := fs.ReadFile(a.UI, "chat.html")
	if err != nil {
		return "", "", err
	}
	sum := sha256.Sum256(data)
	revision = hex.EncodeToString(sum[:])
	api, _ := marshalJSON(map[string]any{"base": a.base(), "token": a.Token, "desktop": true})
	escaped := strings.ReplaceAll(string(api), `"`, "&quot;")
	html = strings.Replace(string(data), "__CC_INTERFACE_REVISION__", revision, 1)
	html = strings.Replace(html, "__CC_LOCAL_API__", escaped, 1)
	return revision, html, nil
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("content-type", "application/json; charset=utf-8")
	w.Header().Set("cache-control", "no-store")
	w.Header().Set("access-control-allow-origin", "*")
	w.Header().Set("access-control-allow-headers", "authorization, content-type")
	w.Header().Set("access-control-allow-methods", "GET, POST")
	w.Header().Set("access-control-allow-private-network", "true")
	w.WriteHeader(status)
	data, _ := marshalJSON(payload)
	_, _ = w.Write(data)
}

var vendorFile = regexp.MustCompile(`(?i)\.(js|css|woff2?|json|png|svg|ico)$`)

// vendorTypes picks the content type for a static vendor file.
func vendorTypes(name string) string {
	lower := strings.ToLower(name)
	switch {
	case strings.HasSuffix(lower, ".css"):
		return "text/css; charset=utf-8"
	case strings.HasSuffix(lower, ".js"):
		return "text/javascript; charset=utf-8"
	case strings.HasSuffix(lower, ".woff2"):
		return "font/woff2"
	case strings.HasSuffix(lower, ".woff"):
		return "font/woff"
	case strings.HasSuffix(lower, ".json"):
		return "application/json; charset=utf-8"
	case strings.HasSuffix(lower, ".svg"):
		return "image/svg+xml"
	case strings.HasSuffix(lower, ".png"):
		return "image/png"
	default:
		return "image/x-icon"
	}
}

func (a *App) static(w http.ResponseWriter, name, contentType string) {
	data, err := fs.ReadFile(a.UI, name)
	if err != nil {
		writeJSON(w, 404, map[string]any{"error": "Not found."})
		return
	}
	w.Header().Set("content-type", contentType)
	w.Header().Set("cache-control", "public, max-age=86400")
	w.Header().Set("x-content-type-options", "nosniff")
	_, _ = w.Write(data)
}

func (a *App) Handler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Rejecting other Host headers blocks DNS rebinding from web pages.
		if r.Host != "127.0.0.1:"+a.Port && r.Host != "localhost:"+a.Port {
			writeJSON(w, 403, map[string]any{"error": "Forbidden host."})
			return
		}
		p := r.URL.Path
		switch {
		case r.Method == "OPTIONS":
			writeJSON(w, 204, nil)
		case p == "/" && r.Method == "GET":
			a.page(w, r)
		case strings.HasPrefix(p, "/app/") && r.Method == "GET":
			// Page modules live in web/ and are embedded under app/.
			name := path.Clean(strings.TrimPrefix(p, "/"))
			if !fs.ValidPath(name) || !vendorFile.MatchString(name) {
				writeJSON(w, 404, map[string]any{"error": "Not found."})
				return
			}
			a.static(w, name, vendorTypes(name))
		case strings.HasPrefix(p, "/vendor/") && r.Method == "GET":
			name := path.Clean(strings.TrimPrefix(p, "/"))
			if !fs.ValidPath(name) || !vendorFile.MatchString(name) {
				writeJSON(w, 404, map[string]any{"error": "Not found."})
				return
			}
			ct := vendorTypes(name)
			a.static(w, name, ct)
		case p == "/favicon.ico" && r.Method == "GET":
			a.static(w, "assets/agentx.ico", "image/x-icon")
		case p == "/assets/agentx.png" && r.Method == "GET":
			a.static(w, "assets/agentx.png", "image/png")
		case strings.HasPrefix(p, "/api/"):
			a.api(w, r)
		default:
			writeJSON(w, 404, map[string]any{"error": "Not found."})
		}
	})
}

// The page embeds the API token; the Host check, missing CORS headers and frame-ancestors keep other sites from reading it.
func (a *App) page(w http.ResponseWriter, r *http.Request) {
	if r.URL.Query().Has("token") {
		q := r.URL.Query()
		q.Del("token")
		loc := r.URL.Path
		if len(q) > 0 {
			loc += "?" + q.Encode()
		}
		w.Header().Set("location", loc)
		w.Header().Set("cache-control", "no-store")
		w.WriteHeader(303)
		return
	}
	_, html, err := a.interfaceHTML()
	if err != nil {
		writeJSON(w, 500, map[string]any{"error": err.Error()})
		return
	}
	h := w.Header()
	h.Set("content-type", "text/html; charset=utf-8")
	h.Set("cache-control", "no-store")
	h.Set("x-frame-options", "DENY")
	h.Set("content-security-policy", "frame-ancestors 'none'")
	h.Set("referrer-policy", "no-referrer")
	_, _ = io.WriteString(w, html)
}

func (a *App) authorized(r *http.Request) bool {
	const prefix = "Bearer "
	h := r.Header.Get("Authorization")
	if !strings.HasPrefix(h, prefix) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(h[len(prefix):]), []byte(a.Token)) == 1
}

func (a *App) api(w http.ResponseWriter, r *http.Request) {
	if !a.authorized(r) {
		writeJSON(w, 401, map[string]any{"app": appName, "error": "本机服务的访问令牌无效。"})
		return
	}
	switch {
	case r.URL.Path == "/api/health" && r.Method == "GET":
		rev, _, _ := a.interfaceHTML()
		writeJSON(w, 200, map[string]any{"app": appName, "revision": rev, "running": a.Engine.Runs.Active()})
	case r.URL.Path == "/api/ui/open-session" && r.Method == "POST":
		var body struct {
			ID string `json:"id"`
		}
		_ = json.NewDecoder(io.LimitReader(r.Body, 10_000)).Decode(&body)
		if !regexp.MustCompile(`^[A-Za-z0-9._-]{1,128}$`).MatchString(body.ID) {
			writeJSON(w, 400, map[string]any{"error": "Invalid session id."})
			return
		}
		a.pendingUI = map[string]any{"type": "open_session", "id": body.ID}
		writeJSON(w, 200, map[string]any{})
	case r.URL.Path == "/api/call" && r.Method == "POST":
		var body struct {
			Name string         `json:"name"`
			Args map[string]any `json:"arguments"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 64_000_000)).Decode(&body); err != nil {
			writeJSON(w, 400, map[string]any{"error": "请求内容不是有效的 JSON。"})
			return
		}
		if body.Args == nil {
			body.Args = map[string]any{}
		}
		result, err := a.Call(body.Name, body.Args)
		if err != nil {
			writeJSON(w, 200, map[string]any{"error": err.Error()})
			return
		}
		writeJSON(w, 200, map[string]any{"result": result})
	default:
		writeJSON(w, 404, map[string]any{"error": "Not found."})
	}
}

package main

import (
	"context"
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/wailsapp/wails/v2"
	"github.com/wailsapp/wails/v2/pkg/options"
	"github.com/wailsapp/wails/v2/pkg/options/assetserver"
	"github.com/wailsapp/wails/v2/pkg/runtime"

	"agentx/backend"
)

//go:embed all:frontend
var assets embed.FS

//go:embed all:ui
var uiAssets embed.FS

// ---- config ----------------------------------------------------------------

const defaultPort = "47830" // the daily-use build listens on 47822

func envOr(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}

// findRoot locates the directory holding chat.html, vendor/ and assets/: UNI_AGENT_ROOT,
// the packaged <exe dir>\app, then the working and executable directories walking upwards.
// TODO: embed these files into the exe so the root is no longer needed at run time.
func findRoot() (string, error) {
	if root := os.Getenv("UNI_AGENT_ROOT"); root != "" {
		return root, nil
	}
	if exe, err := os.Executable(); err == nil {
		packaged := filepath.Join(filepath.Dir(exe), "app")
		if _, err := os.Stat(filepath.Join(packaged, "chat.html")); err == nil {
			return packaged, nil
		}
	}
	starts := []string{}
	if wd, err := os.Getwd(); err == nil {
		starts = append(starts, wd)
	}
	if exe, err := os.Executable(); err == nil {
		starts = append(starts, filepath.Dir(exe))
	}
	for _, dir := range starts {
		for {
			if _, err := os.Stat(filepath.Join(dir, "chat.html")); err == nil {
				return dir, nil
			}
			parent := filepath.Dir(dir)
			if parent == dir {
				break
			}
			dir = parent
		}
	}
	return "", fmt.Errorf("找不到 chat.html，可设置环境变量 UNI_AGENT_ROOT")
}

// ---- backend ---------------------------------------------------------------

type shell struct {
	ctx          context.Context
	port         string
	srv          *http.Server
	app          *backend.App
	startSession string
	once         sync.Once

	settle sync.Once // window geometry is corrected on the first load only
}

// uiFiles returns the app files: embedded when the build included them, otherwise from disk.
func uiFiles() (fs.FS, string, error) {
	if sub, err := fs.Sub(uiAssets, "ui"); err == nil {
		if _, err := fs.Stat(sub, "chat.html"); err == nil {
			return sub, "", nil
		}
	}
	root, err := findRoot()
	if err != nil {
		return nil, "", err
	}
	return os.DirFS(root), root, nil
}

// defaultProjectDir is the workspace the app starts from. It stays off the user profile:
// D:\tmp when it exists, otherwise <first fixed drive>\agentx-projects.
func defaultProjectDir() string {
	if v := os.Getenv("UNI_AGENT_DEFAULT_PROJECT"); v != "" {
		if st, err := os.Stat(v); err == nil && st.IsDir() {
			return v
		}
	}
	if st, err := os.Stat(`D:\tmp`); err == nil && st.IsDir() {
		return `D:\tmp`
	}
	home, _ := os.UserHomeDir()
	for _, drive := range []string{"D:", "E:", "F:", "G:"} {
		root := drive + string(filepath.Separator)
		if st, err := os.Stat(root); err != nil || !st.IsDir() {
			continue
		}
		candidate := filepath.Join(root, "agentx-projects")
		if home != "" && strings.HasPrefix(strings.ToLower(candidate), strings.ToLower(home)) {
			continue
		}
		if err := os.MkdirAll(candidate, 0o755); err == nil {
			return candidate
		}
	}
	if wd, err := os.Getwd(); err == nil {
		return wd
	}
	return os.TempDir()
}

// startBackend serves the Go backend in this process. It refuses a port that is already taken
// instead of silently talking to another build.
func (s *shell) startBackend() error {
	ui, uiRoot, err := uiFiles()
	if err != nil {
		return err
	}
	data := envOr("UNI_AGENT_DATA", filepath.Join(os.Getenv("LOCALAPPDATA"), "AgentX"))
	defaultProject := defaultProjectDir()
	app, err := backend.NewApp(data, ui, s.port, defaultProject)
	if err != nil {
		return err
	}
	app.UIRoot = uiRoot
	s.app = app
	app.PickFolder = func() (string, error) {
		return runtime.OpenDirectoryDialog(s.ctx, runtime.OpenDialogOptions{Title: "选择项目文件夹", DefaultDirectory: defaultProject})
	}
	app.PickFile = func() (string, error) {
		return runtime.OpenFileDialog(s.ctx, runtime.OpenDialogOptions{Title: "选择文件"})
	}
	ln, err := net.Listen("tcp", "127.0.0.1:"+s.port)
	if err != nil {
		return fmt.Errorf("端口 %s 无法监听：%w", s.port, err)
	}
	s.srv = &http.Server{Handler: app.Handler()}
	go func() {
		if err := s.srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			fmt.Fprintln(os.Stderr, err)
		}
	}()
	return nil
}

func (s *shell) stopBackend() {
	if s.app != nil {
		s.app.Shutdown()
	}
	if s.srv != nil {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = s.srv.Shutdown(ctx)
	}
}

// ---- window ----------------------------------------------------------------

func (s *shell) startup(ctx context.Context) {
	s.ctx = ctx
	fitWindow(ctx)
	if exe, err := os.Executable(); err == nil {
		registerProtocol(exe)
	}
	s.startSession = sessionFromArgs(os.Args[1:])
}

// domReady fires on the embedded loading page; start the backend once, then navigate.
func (s *shell) domReady(ctx context.Context) {
	s.settle.Do(func() { settleWindow(ctx) })
	s.once.Do(func() {
		go func() {
			if err := s.startBackend(); err != nil {
				msg := fmt.Sprintf("%q", err.Error())
				runtime.WindowExecJS(ctx, "window.showError("+msg+")")
				return
			}
			target := "http://127.0.0.1:" + s.port + "/"
			if s.startSession != "" {
				target += "?session=" + url.QueryEscape(s.startSession)
			}
			runtime.WindowExecJS(ctx, "location.replace('"+target+"')")
		}()
	})
}

func main() {
	app := &shell{port: envOr("UNI_AGENT_PORT", defaultPort)}
	width, height := initialSize()
	err := wails.Run(&options.App{
		Title:            "agentx",
		Width:            width,
		Height:           height,
		MinWidth:         640,
		MinHeight:        480,
		AssetServer:      &assetserver.Options{Assets: assets},
		WindowStartState: options.Normal,
		OnStartup:        app.startup,
		OnDomReady:       app.domReady,
		OnShutdown:       func(context.Context) { app.stopBackend() },
	})
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

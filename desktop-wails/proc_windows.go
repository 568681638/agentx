//go:build windows

package main

import (
	"context"
	"os/exec"
	"syscall"
	"unsafe"

	"github.com/wailsapp/wails/v2/pkg/runtime"
)

// hideWindow keeps the Node console window from flashing up.
func hideWindow(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000}
}

// workArea returns the primary monitor's work area (screen minus taskbar) in pixels.
func workArea() (left, top, width, height int) {
	var r struct{ L, T, R, B int32 }
	proc := syscall.NewLazyDLL("user32.dll").NewProc("SystemParametersInfoW")
	if ok, _, _ := proc.Call(0x0030, 0, uintptr(unsafe.Pointer(&r)), 0); ok == 0 {
		return 0, 0, 1280, 720
	}
	return int(r.L), int(r.T), int(r.R - r.L), int(r.B - r.T)
}

// initialSize keeps the default window comfortably inside the work area.
func initialSize() (int, int) {
	_, _, w, h := workArea()
	s := dpiScale()
	w, h = int(float64(w)/s), int(float64(h)/s)
	return min(1280, max(640, w*92/100)), min(800, max(480, h*92/100))
}

// dpiScale is the system display scale (1.5 at 144 DPI). The work area is in physical
// pixels, while window sizes passed to Wails are DIPs.
func dpiScale() float64 {
	dpi, _, _ := syscall.NewLazyDLL("user32.dll").NewProc("GetDpiForSystem").Call()
	if dpi == 0 {
		return 1
	}
	return float64(dpi) / 96
}

// fitWindow sizes the window to initialSize and centers it in the work area, so the
// title bar can never end up above the screen edge.
func fitWindow(ctx context.Context) {
	l, t, w, h := workArea()
	width, height := initialSize()
	s := dpiScale()
	pw, ph := int(float64(width)*s), int(float64(height)*s)
	runtime.WindowSetSize(ctx, width, height)
	runtime.WindowSetPosition(ctx, l+(w-pw)/2, t+(h-ph)/2)
}

// settleWindow undoes an unexpected maximised start and re-applies the default geometry.
func settleWindow(ctx context.Context) {
	if runtime.WindowIsMaximised(ctx) {
		runtime.WindowUnmaximise(ctx)
		fitWindow(ctx)
	}
}

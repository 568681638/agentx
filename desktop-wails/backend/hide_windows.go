//go:build windows

package backend

import (
	"os/exec"
	"syscall"
)

// hideWindow keeps child consoles from flashing up (CREATE_NO_WINDOW).
func hideWindow(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: 0x08000000}
}

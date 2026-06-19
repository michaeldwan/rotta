package web

import (
	"os/exec"
	"runtime"
)

// openBrowser best-effort opens url in the user's default browser. Failure is
// silent: the URL is already printed to stderr, so the user can open it
// manually, and a headless environment must not fail the command.
func openBrowser(url string) {
	var cmd string
	var args []string
	switch runtime.GOOS {
	case "darwin":
		cmd = "open"
	case "windows":
		cmd, args = "rundll32", []string{"url.dll,FileProtocolHandler"}
	default:
		cmd = "xdg-open"
	}
	args = append(args, url)
	_ = exec.Command(cmd, args...).Start()
}

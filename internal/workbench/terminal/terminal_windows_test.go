//go:build windows

package terminal

import (
	"io"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func TestWindowsTerminalInputResizeAndExit(t *testing.T) {
	cmd := exec.Command("powershell.exe", "-NoLogo", "-NoProfile", "-Command",
		"$line = [Console]::In.ReadLine(); Write-Output ('received:' + $line)")
	pty, err := startTerminal(cmd, 80, 24)
	if err != nil {
		t.Fatalf("start terminal: %v", err)
	}
	defer func() {
		_ = pty.Kill()
		_ = pty.Close()
	}()
	if err := pty.Resize(120, 40); err != nil {
		t.Fatalf("resize terminal: %v", err)
	}
	if _, err := io.WriteString(pty, "cage-terminal\r"); err != nil {
		t.Fatalf("write terminal input: %v", err)
	}
	done := make(chan string, 1)
	go func() {
		buf, _ := io.ReadAll(pty)
		done <- string(buf)
	}()
	select {
	case out := <-done:
		if !strings.Contains(out, "received:cage-terminal") {
			t.Fatalf("unexpected Windows terminal output: %q", out)
		}
	case <-time.After(15 * time.Second):
		t.Fatal("timed out waiting for Windows terminal output")
	}
	if err := pty.Wait(); err != nil {
		t.Fatalf("wait terminal: %v", err)
	}
}

package main

import (
	"bufio"
	"os"
	"os/exec"
	"runtime"
	"syscall"
	"testing"
	"time"
)

func TestRelayRecognizesOnlyTheRequestedTermination(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX signal fixture; Windows build is checked separately")
	}
	for _, tc := range []struct {
		child     string
		forwarded os.Signal
		want      bool
	}{
		{"kill -TERM $$", syscall.SIGTERM, true},
		{"exit 143", syscall.SIGTERM, true},
		{"exit 143", nil, false},
		{"kill -TERM $$", nil, false},
		{"exit 7", syscall.SIGTERM, false},
		{"kill -KILL $$", syscall.SIGTERM, false},
	} {
		err := exec.Command("sh", "-c", tc.child).Run()
		if got := expectedRelayStop(err, tc.forwarded); got != tc.want {
			t.Fatalf("child=%q signal=%v: got %t, want %t", tc.child, tc.forwarded, got, tc.want)
		}
	}
}

func TestRelayEscalatesToSIGKILLAfterGraceTimeout(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX SIGKILL escalation fixture; Windows build is checked separately")
	}
	// Trap SIGTERM and sleep indefinitely; waitRelayCommand must escalate to SIGKILL.
	cmd := exec.Command("sh", "-c", "trap '' TERM; echo ready; while true; do sleep 1; done")
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	line, err := bufio.NewReader(stdout).ReadString('\n')
	if err != nil || line != "ready\n" {
		_ = cmd.Process.Kill()
		t.Fatalf("child did not become ready: line=%q err=%v", line, err)
	}

	signals := make(chan os.Signal, 2)
	signals <- syscall.SIGTERM
	start := time.Now()
	forwarded, escalated, waitErr := waitRelayCommand(cmd, signals, 150*time.Millisecond, "test-relay")
	elapsed := time.Since(start)
	if forwarded != syscall.SIGTERM {
		t.Fatalf("forwarded=%v, want SIGTERM", forwarded)
	}
	if !escalated {
		t.Fatalf("expected SIGKILL escalation, got escalated=false waitErr=%v", waitErr)
	}
	if waitErr == nil {
		t.Fatal("expected error when child was force-killed")
	}
	if elapsed > 3*time.Second {
		t.Fatalf("escalation took too long: %v", elapsed)
	}
}

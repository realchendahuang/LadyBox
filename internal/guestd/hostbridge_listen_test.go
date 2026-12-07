package guestd

import (
	"bytes"
	"context"
	"errors"
	"net"
	"strings"
	"testing"
	"time"
)

func TestListenLoopbackWithRetryAcquiresAfterPortReleased(t *testing.T) {
	blocker, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen blocker: %v", err)
	}
	port := blocker.Addr().(*net.TCPAddr).Port

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()

	var logBuf bytes.Buffer
	resCh := make(chan struct {
		ln  net.Listener
		err error
	}, 1)
	go func() {
		ln, lErr := listenLoopbackWithRetry(ctx, port, net.Listen, &logBuf, 20*time.Millisecond, 50*time.Millisecond)
		resCh <- struct {
			ln  net.Listener
			err error
		}{ln: ln, err: lErr}
	}()

	// Hold the port briefly so at least one EADDRINUSE retry occurs.
	time.Sleep(80 * time.Millisecond)
	_ = blocker.Close()

	res := <-resCh
	if res.err != nil {
		t.Fatalf("expected listenLoopbackWithRetry to acquire port after release, got err=%v", res.err)
	}
	defer res.ln.Close()

	logText := logBuf.String()
	if strings.Count(logText, "currently in use") != 1 {
		t.Fatalf("expected exactly one in-use warning, got:\n%s", logText)
	}
	if !strings.Contains(logText, "acquired guest 127.0.0.1:") {
		t.Fatalf("expected acquisition log after release, got:\n%s", logText)
	}
}

func TestListenLoopbackWithRetryStopsOnContextCancel(t *testing.T) {
	blocker, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen blocker: %v", err)
	}
	defer blocker.Close()
	port := blocker.Addr().(*net.TCPAddr).Port

	ctx, cancel := context.WithCancel(context.Background())
	errCh := make(chan error, 1)
	go func() {
		ln, lErr := listenLoopbackWithRetry(ctx, port, net.Listen, nil, 20*time.Millisecond, 50*time.Millisecond)
		if ln != nil {
			_ = ln.Close()
		}
		errCh <- lErr
	}()

	time.Sleep(60 * time.Millisecond)
	cancel()

	select {
	case gotErr := <-errCh:
		if !errors.Is(gotErr, context.Canceled) {
			t.Fatalf("expected context.Canceled, got %v", gotErr)
		}
	case <-time.After(time.Second):
		t.Fatal("listenLoopbackWithRetry did not exit promptly after context cancel")
	}
}

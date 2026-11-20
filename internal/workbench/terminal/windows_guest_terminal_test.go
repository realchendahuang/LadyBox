package terminal

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestWindowsGuestTerminalRPC(t *testing.T) {
	cmd := exec.Command(os.Args[0], "-test.run=^TestWindowsTerminalRelayHelper$")
	cmd.Env = append(os.Environ(), "CAGE_WINDOWS_TERMINAL_RPC_TEST=echo")

	pty, err := startWindowsGuestTerminal(cmd, 100, 30)
	if err != nil {
		t.Fatalf("startWindowsGuestTerminal: %v", err)
	}
	defer func() {
		_ = pty.Kill()
		_ = pty.Close()
	}()

	payload := "中文🙂\x03"
	if _, err := io.WriteString(pty, payload); err != nil {
		t.Fatalf("write payload: %v", err)
	}
	buf := make([]byte, len(payload))
	if _, err := io.ReadFull(pty, buf); err != nil {
		t.Fatalf("read echoed payload: %v", err)
	}
	if string(buf) != payload {
		t.Fatalf("echoed %q, want %q", string(buf), payload)
	}

	if err := pty.Resize(160, 50); err != nil {
		t.Fatalf("resize(160, 50): %v", err)
	}
	resizeLine := make([]byte, len("resize:160x50\n"))
	if _, err := io.ReadFull(pty, resizeLine); err != nil {
		t.Fatalf("read resize confirmation: %v", err)
	}
	if string(resizeLine) != "resize:160x50\n" {
		t.Fatalf("got resize line %q, want %q", string(resizeLine), "resize:160x50\n")
	}

	if err := pty.Resize(0, 50); err == nil {
		t.Fatal("expected Resize(0, 50) to fail")
	}

	if _, err := io.WriteString(pty, "exit\n"); err != nil {
		t.Fatalf("write exit: %v", err)
	}
	var rest strings.Builder
	tmp := make([]byte, 256)
	for {
		n, readErr := pty.Read(tmp)
		if n > 0 {
			rest.Write(tmp[:n])
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			t.Fatalf("expected io.EOF on exit, got %v", readErr)
		}
	}
	if !strings.Contains(rest.String(), "exit\n") {
		t.Fatalf("expected echoed exit, got %q", rest.String())
	}
	if err := pty.Wait(); err != nil {
		t.Fatalf("wait helper: %v", err)
	}
}

func TestWindowsGuestTerminalRejectsMissingReady(t *testing.T) {
	cmd := exec.Command(os.Args[0], "-test.run=^TestWindowsTerminalRelayHelper$")
	cmd.Env = append(os.Environ(), "CAGE_WINDOWS_TERMINAL_RPC_TEST=unavailable")

	if _, err := startWindowsGuestTerminal(cmd, 100, 30); err == nil {
		t.Fatal("expected startWindowsGuestTerminal to reject missing ready handshake")
	}
}

func TestWindowsGuestTerminalLargePasteThroughWorkbench(t *testing.T) {
	h := newTerminalHarness(t)
	h.rt.mu.Lock()
	h.rt.windowsGuest = &guestos.WindowsProfile{}
	h.rt.mu.Unlock()

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h.engine.ServeHTTP(w, r)
	}))
	t.Cleanup(server.Close)
	h.setOrigin(server.URL)

	command := exec.Command(os.Args[0], "-test.run=^TestWindowsTerminalRelayHelper$")
	command.Env = append(os.Environ(), "CAGE_WINDOWS_TERMINAL_RPC_TEST=echo")

	session, err := h.service.StartSessionWithPTY(command, t.TempDir(), "shell", core.ClaudeSelection{}, nil, func() (core.TerminalPTY, error) {
		return startWindowsGuestTerminal(command, 100, 30)
	})
	if err != nil {
		t.Fatalf("StartSessionWithPTY: %v", err)
	}

	wsURL := "ws" + strings.TrimPrefix(server.URL, "http") + "/api/terminals/" + session.ID() + "/stream"
	headers := http.Header{
		"Origin": {server.URL},
		"Cookie": {core.SessionCookieName(server.URL) + "=" + h.session + "; " + core.SessionCookieName(server.URL) + "-desktop=" + core.TrustedViewProof(h.token)},
	}
	conn, resp, err := websocket.DefaultDialer.Dial(wsURL, headers)
	if err != nil {
		t.Fatalf("dial terminal stream: %v (resp=%v)", err, resp)
	}
	defer conn.Close()

	payloads := []string{
		"small-payload\n",
		strings.Repeat("a", 64*1024),
		strings.Repeat("b", 64*1024+1),
		strings.Repeat("中文🙂\n", 20000),
		strings.Repeat("z", 1024*1024-64),
	}

	for i, data := range payloads {
		frame, err := json.Marshal(map[string]any{
			"type": "input",
			"data": data,
		})
		if err != nil {
			t.Fatalf("marshal input frame %d: %v", i, err)
		}
		if err := conn.WriteMessage(websocket.TextMessage, frame); err != nil {
			t.Fatalf("write input frame %d: %v", i, err)
		}

		var got bytes.Buffer
		deadline := time.Now().Add(20 * time.Second)
		for got.Len() < len(data) {
			if time.Now().After(deadline) {
				t.Fatalf("payload %d timed out after receiving %d/%d bytes", i, got.Len(), len(data))
			}
			_ = conn.SetReadDeadline(deadline)
			kind, msg, err := conn.ReadMessage()
			if err != nil {
				t.Fatalf("read ws frame for payload %d: %v", i, err)
			}
			if kind == websocket.BinaryMessage {
				got.Write(msg)
			}
		}
		if got.String() != data {
			t.Fatalf("payload %d mismatch: got len=%d, want len=%d", i, got.Len(), len(data))
		}
	}

	resizeFrame, _ := json.Marshal(map[string]any{
		"type": "resize",
		"cols": 599,
		"rows": 399,
	})
	if err := conn.WriteMessage(websocket.TextMessage, resizeFrame); err != nil {
		t.Fatalf("write resize frame: %v", err)
	}
	var resizeOut strings.Builder
	deadline := time.Now().Add(5 * time.Second)
	for !strings.Contains(resizeOut.String(), "resize:599x399\n") {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for resize confirmation, got %q", resizeOut.String())
		}
		_ = conn.SetReadDeadline(deadline)
		kind, msg, err := conn.ReadMessage()
		if err != nil {
			t.Fatalf("read resize output ws frame: %v", err)
		}
		if kind == websocket.BinaryMessage {
			resizeOut.Write(msg)
		}
	}

	if session.Summary()["closed"] != false {
		t.Fatal("expected terminal session to stay open after large paste and resize")
	}

	exitFrame, _ := json.Marshal(map[string]any{"type": "input", "data": "exit\n"})
	_ = conn.WriteMessage(websocket.TextMessage, exitFrame)
}

func TestWindowsTerminalRelayHelper(t *testing.T) {
	mode := os.Getenv("CAGE_WINDOWS_TERMINAL_RPC_TEST")
	if mode == "" {
		return
	}
	reader := bufio.NewReader(os.Stdin)
	writeEvent := func(ev map[string]any) {
		raw, _ := json.Marshal(ev)
		_, _ = os.Stdout.Write(append(raw, '\n'))
	}
	writeData := func(data []byte) {
		for len(data) > 0 {
			end := min(len(data), 64<<10)
			writeEvent(map[string]any{"data": base64.StdEncoding.EncodeToString(data[:end])})
			data = data[end:]
		}
	}

	openLine, err := reader.ReadBytes('\n')
	if err != nil {
		os.Exit(1)
	}
	var openReq struct {
		Action string `json:"action"`
	}
	if json.Unmarshal(openLine, &openReq) != nil || openReq.Action != "open" || mode == "unavailable" {
		writeEvent(map[string]any{"error": "conpty unavailable"})
		os.Exit(1)
	}
	writeEvent(map[string]any{"ready": true})

	for {
		line, err := reader.ReadBytes('\n')
		if len(line) > 0 {
			var req struct {
				Action string `json:"action"`
				Data   string `json:"data"`
				Cols   uint16 `json:"cols"`
				Rows   uint16 `json:"rows"`
			}
			if json.Unmarshal(line, &req) == nil {
				switch req.Action {
				case "input":
					decoded, decErr := base64.StdEncoding.DecodeString(req.Data)
					if decErr != nil {
						writeEvent(map[string]any{"error": "invalid input"})
						os.Exit(1)
					}
					writeData(decoded)
					if bytes.Contains(decoded, []byte("exit")) {
						writeEvent(map[string]any{"exit": 0})
						os.Exit(0)
					}
				case "resize":
					if req.Cols == 0 || req.Rows == 0 {
						writeEvent(map[string]any{"error": "invalid size"})
						os.Exit(1)
					}
					writeData([]byte(fmt.Sprintf("resize:%dx%d\n", req.Cols, req.Rows)))
				}
			}
		}
		if err != nil {
			os.Exit(0)
		}
	}
}

package claudedesktop

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

func init() {
	if os.Getenv("CAGE_MAC_WINDOW_HELPER") == "1" {
		reader := bufio.NewReader(os.Stdin)
		for {
			line, err := reader.ReadBytes('\n')
			if len(line) > 0 {
				var input core.MacOSWindowRequest
				if json.Unmarshal(line, &input) == nil {
					_ = json.NewEncoder(os.Stdout).Encode(input)
					if !input.KeepAlive {
						os.Exit(0)
					}
					continue
				}
			}
			if err != nil {
				os.Exit(0)
			}
		}
	}
}

func TestMacOSWindowInputContract(t *testing.T) {
	x, y, button, down := 0.2, 0.3, 2, true
	target := core.MacOSWindowRequest{PID: 42, Window: 7, Geometry: "geometry"}
	pointer := target
	pointer.Action, pointer.Phase, pointer.X, pointer.Y = "pointer", "down", &x, &y
	pointer.Button, pointer.Buttons, pointer.Clicks = &button, 2, 2
	if !validMacOSWindowRequest(pointer) {
		t.Fatal("targeted right double-click was rejected")
	}
	pointer.Phase, pointer.Button = "move", nil
	if !validMacOSWindowRequest(pointer) {
		t.Fatal("targeted drag move was rejected")
	}
	pointer.Geometry = ""
	if validMacOSWindowRequest(pointer) {
		t.Fatal("pointer without captured geometry was accepted")
	}
	key := target
	key.Action, key.Key, key.Code, key.Down = "key", "/", "Slash", &down
	if !validMacOSWindowRequest(key) {
		t.Fatal("physical key transition was rejected")
	}
	key.Down = nil
	if validMacOSWindowRequest(key) {
		t.Fatal("physical key without a transition was accepted")
	}
	ime := target
	ime.Action, ime.Mode, ime.Context, ime.Session = "ime", "begin", strings.Repeat("a", 32), strings.Repeat("b", 32)
	if !validMacOSWindowRequest(ime) {
		t.Fatal("targeted composition was rejected")
	}
	ime.Mode, ime.Sequence = "commit", -1
	if validMacOSWindowRequest(ime) {
		t.Fatal("negative composition sequence was accepted")
	}
	if !validMacOSWindowRequest(core.MacOSWindowRequest{Action: "input-reset"}) || !validMacOSWindowRequest(core.MacOSWindowRequest{Action: "status"}) {
		t.Fatal("connection cleanup or existing status request was rejected")
	}
}

func TestMacOSWindowInputRoutesPreserveCompositionSequence(t *testing.T) {
	for _, surface := range []string{"claude", "browser"} {
		t.Run(surface, func(t *testing.T) { testMacWindowInputRoutes(t, surface) })
	}
}

func testMacWindowInputRoutes(t *testing.T, surface string) {
	base := "/api/macos/claude"
	expectedAction, expectedSurface := "ime", ""
	spoofSurface := "browser"
	if surface == "browser" {
		base = "/api/macos-browser"
		expectedAction, expectedSurface = "browser-ime", "browser"
		spoofSurface = ""
	}
	h := newTestHarness(t)
	h.runtime.SetMacOSProfile(&guestos.MacOSProfile{Instance: "mac", User: "devuser"})
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	h.guest.sshFn = func(ctx context.Context, args ...string) *exec.Cmd {
		_ = args
		cmd := exec.CommandContext(ctx, exe, "-test.run=^$")
		cmd.Env = append(os.Environ(), "CAGE_MAC_WINDOW_HELPER=1")
		return cmd
	}
	rawEngine := gin.New()
	reg := openapi.NewRegistry("test", "1.0.0")
	h.svc.RegisterRoutes(reg)
	reg.Mount(rawEngine)
	server := httptest.NewServer(rawEngine)
	defer server.Close()
	h.runtime.SetOrigin(server.URL)
	header := http.Header{
		"Origin": {server.URL},
	}
	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+base+"/connection", header)
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Close()
	for sequence, mode := range []string{"begin", "update", "commit"} {
		input := core.MacOSWindowRequest{Action: "ime", Surface: spoofSurface, PID: 42, Window: 7, Geometry: "geometry", Mode: mode,
			Context: strings.Repeat("a", 32), Session: strings.Repeat("b", 32), Sequence: sequence,
			Project: "ungranted", PhoneToken: "ungranted", Path: "ungranted", Transfer: "ungranted", IDs: []string{"ungranted"}, KeepAlive: true, Wait: true, Binary: true}
		if mode == "commit" {
			input.Text = strings.Repeat("\x01", 8192)
		}
		if err := ws.WriteJSON(map[string]any{"id": sequence + 1, "request": input}); err != nil {
			t.Fatal(err)
		}
		var response struct {
			ID     int                     `json:"id"`
			Result core.MacOSWindowRequest `json:"result"`
		}
		_ = ws.SetReadDeadline(time.Now().Add(5 * time.Second))
		if err := ws.ReadJSON(&response); err != nil {
			t.Fatal(err)
		}
		check := func(actual core.MacOSWindowRequest, keepAlive bool) {
			t.Helper()
			if actual.Action != expectedAction || actual.Surface != expectedSurface || actual.Sequence != sequence || actual.Session != input.Session || actual.Text != input.Text || actual.Geometry != input.Geometry {
				t.Fatalf("composition changed in transit for %s, sequence %d", mode, actual.Sequence)
			}
			if actual.Project != "" || actual.Path != "" || actual.PhoneToken != "" || actual.Transfer != "" || actual.IDs != nil || actual.Wait || actual.Binary || actual.KeepAlive != keepAlive {
				t.Fatalf("public input retained privileged fields for %s", mode)
			}
		}
		check(response.Result, true)
		data, err := json.Marshal(input)
		if err != nil {
			t.Fatal(err)
		}
		recorder := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, base+"/window", bytes.NewReader(data))
		req.Header.Set("Content-Type", "application/json")
		rawEngine.ServeHTTP(recorder, req)
		if recorder.Code != http.StatusOK {
			t.Fatalf("HTTP input returned %d: %s", recorder.Code, recorder.Body.String())
		}
		var actual core.MacOSWindowRequest
		if err := json.Unmarshal(recorder.Body.Bytes(), &actual); err != nil {
			t.Fatal(err)
		}
		check(actual, false)
	}
}

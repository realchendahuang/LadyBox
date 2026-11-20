package browser

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"image/png"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// Uses the existing, explicitly paired QA profile to exercise the live native browser relay.
func TestWindowsBrowserEditorNativeE2E(t *testing.T) {
	profile, artifacts := os.Getenv("CAGE_TEST_WINDOWS_WORKBENCH_PROFILE"), os.Getenv("CAGE_TEST_WINDOWS_BROWSER_ARTIFACTS")
	if runtime.GOOS != "windows" || profile == "" || artifacts == "" || os.Getenv("CAGE_TEST_WINDOWS_BROWSER_NATIVE") != "1" {
		t.Skip("requires the existing paired Windows QA profile and explicit native browser opt-in")
	}
	binding, err := guestos.LoadWindowsProfile(profile)
	if err != nil || binding == nil {
		t.Fatal("paired QA profile unavailable", err)
	}
	projectID := os.Getenv("CAGE_TEST_WINDOWS_PROJECT_ID")
	projectGrant := os.Getenv("CAGE_TEST_WINDOWS_PROJECT_GRANT")
	if projectID == "" || projectGrant == "" {
		t.Skip("requires pre-bound CAGE_TEST_WINDOWS_PROJECT_ID and CAGE_TEST_WINDOWS_PROJECT_GRANT when running outside live project share manager")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	if err = os.MkdirAll(artifacts, 0700); err != nil {
		t.Fatal(err)
	}
	client := NewWindowsBrowserClient(ctx, profile)
	defer client.Close()

	call := func(route string, input any, output any) {
		t.Helper()
		method := "POST"
		if route == "/frame" || route == "/tabs" {
			method = "GET"
		}
		data, err := client.Request(ctx, method, route, input)
		if err != nil {
			t.Fatal("native browser operation failed", route, err)
		}
		if output != nil && json.Unmarshal(data, output) != nil {
			t.Fatal("native browser response invalid", route)
		}
	}
	frame := func(name string) core.WindowsWindowFrame {
		t.Helper()
		var value core.WindowsWindowFrame
		call("/frame", nil, &value)
		raw, err := base64.StdEncoding.DecodeString(value.PNG)
		if err != nil {
			t.Fatal("real native frame base64 invalid", err)
		}
		img, err := png.Decode(bytes.NewReader(raw))
		if err != nil {
			t.Fatal("real native frame invalid", err)
		}
		file, err := os.Create(filepath.Join(artifacts, name+".png"))
		if err != nil {
			t.Fatal(err)
		}
		err = png.Encode(file, img)
		closeErr := file.Close()
		if err != nil || closeErr != nil {
			t.Fatal("native frame evidence write failed")
		}
		return value
	}
	chord := func(id, value string, ctrl, shift bool) {
		t.Helper()
		f := frame("editor-input-target")
		if f.ID != id {
			t.Fatal("native editor input target changed")
		}
		symbol := uint32(value[0])
		if value == "Enter" {
			symbol = 0xff0d
		}
		emit := func(key uint32, down bool) {
			call("/input", map[string]any{"kind": "key", "target": f.Target, "keysym": key, "down": down}, nil)
		}
		if ctrl {
			emit(0xffe3, true)
		}
		if shift {
			emit(0xffe1, true)
		}
		emit(symbol, true)
		emit(symbol, false)
		if shift {
			emit(0xffe1, false)
		}
		if ctrl {
			emit(0xffe3, false)
		}
	}
	var first struct {
		ID string `json:"id"`
	}
	call("/editor", map[string]string{"project_id": projectID, "grant": projectGrant}, &first)
	defer func() {
		_, _ = client.Request(context.Background(), "POST", "/close", map[string]string{"id": first.ID})
	}()
	time.Sleep(1500 * time.Millisecond)
	_ = frame("editor-01-open")
	chord(first.ID, "p", true, true)
}

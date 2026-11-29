package browser

import (
	"context"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/workbench/controlws"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestBrowserEventsAndLoopPublishControlWS(t *testing.T) {
	env := newTestEnv(t)
	env.rt.SetReady(true)
	env.rt.SetToken("control-ws-token")

	feed := strings.Join([]string{
		"data: {\"active\":\"t1\",\"tabs\":[{\"id\":\"t1\",\"kind\":\"web\"}]}\n\n",
		"id: 7\nevent: clipboard\ndata: {\"id\":\"t1\",\"text\":\"hi\"}\n\n",
		"id: 8\nevent: native-clipboard\ndata: {\"id\":\"t1\",\"available\":true}\n\n",
		"id: 9\nevent: copy-expired\ndata: {\"context\":\"ctx-1\"}\n\n",
	}, "")

	env.setBrowserControl(browserClientForTest(t, env, browserTransport(func(r *http.Request) (*http.Response, error) {
		if r.URL.Path != "/events" {
			t.Fatalf("unexpected path: %s", r.URL.Path)
		}
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"text/event-stream"}},
			Body:       io.NopCloser(strings.NewReader(feed)),
		}, nil
	})))

	ctx, cancel := context.WithCancel(context.Background())
	loopDone := make(chan error, 1)
	go func() {
		loopDone <- env.svc.RunEventLoop(ctx)
	}()

	deadline := time.Now().Add(3 * time.Second)
	for len(env.events.snapshot()) < 4 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	select {
	case <-loopDone:
	case <-time.After(3 * time.Second):
		t.Fatal("RunEventLoop did not exit after cancellation")
	}

	got := env.events.snapshot()
	if len(got) < 4 {
		t.Fatalf("expected at least 4 published browser events, got %d", len(got))
	}
	wantKinds := []string{"snapshot", "clipboard", "native-clipboard", "copy-expired"}
	for i, kind := range wantKinds {
		if got[i].Type != string(controlws.EventBrowserEvent) {
			t.Fatalf("event %d type = %q, want %q", i, got[i].Type, controlws.EventBrowserEvent)
		}
		if got[i].Payload.Kind != kind {
			t.Fatalf("event %d kind = %q, want %q", i, got[i].Payload.Kind, kind)
		}
	}
	if len(got[0].Payload.State) == 0 {
		t.Fatal("snapshot event missing State payload")
	}
	if got[1].Payload.EventID != "7" || len(got[1].Payload.Clipboard) == 0 {
		t.Fatalf("clipboard event lost event_id or payload: %+v", got[1].Payload)
	}
	if got[2].Payload.EventID != "8" || got[3].Payload.EventID != "9" {
		t.Fatalf("unexpected event IDs: %+v %+v", got[2].Payload, got[3].Payload)
	}
}

func TestBrowserStateForHostAcceptsRedactedWorkspaceDownloads(t *testing.T) {
	env := newTestEnv(t)
	envDir := t.TempDir()
	env.guest.envDir = envDir

	const id = "550e8400-e29b-41d4-a716-446655440000"
	const badID = "550e8400-e29b-41d4-a716-446655440001"
	payload := []byte(`{"tabs":[],"downloads":[` +
		`{"id":"` + id + `","name":"report.pdf","state":"saved","path":"/home/devuser/Workspace/Downloads/report.pdf"},` +
		`{"id":"` + badID + `","name":"escape.pdf","state":"saved","path":"/home/../Workspace/Downloads/escape.pdf"}` +
		`]}`)

	out, err := env.svc.BrowserStateForHost(payload)
	if err != nil {
		t.Fatalf("BrowserStateForHost failed: %v", err)
	}
	saved, err := core.ReadSavedDownload(env.rt.Profile(), id)
	wantHostPath := filepath.Join(envDir, "Downloads", "report.pdf")
	if err != nil || saved.Path != wantHostPath {
		t.Fatalf("expected persisted download at %q, got %+v (%v)", wantHostPath, saved, err)
	}
	if _, err := core.ReadSavedDownload(env.rt.Profile(), badID); err == nil {
		t.Fatal("traversal guest path was persisted")
	}
	if !strings.Contains(string(out), wantHostPath) {
		t.Fatalf("expected rewritten host path %q in response, got %s", wantHostPath, string(out))
	}
}

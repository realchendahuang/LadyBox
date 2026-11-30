package controlws

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

func init() {
	gin.SetMode(gin.TestMode)
}

func startTestControlWSServer(t *testing.T, hub *Hub) (*httptest.Server, string) {
	t.Helper()
	reg := openapi.NewRegistry("ControlWS Test", "1.0.0")
	hub.RegisterRoutes(reg)
	reg.RegisterBuiltinEndpoints()

	engine := gin.New()
	var srv *httptest.Server
	// Register dynamic origin check only after test server binds.
	engine.Use(func(c *gin.Context) {
		c.Next()
	})
	reg.Mount(engine)

	srv = httptest.NewServer(engine)
	t.Cleanup(srv.Close)
	hub.SetOrigin(srv.URL)
	return srv, srv.URL
}

func dialControlWS(t *testing.T, origin, query string) *websocket.Conn {
	t.Helper()
	wsURL := "ws" + strings.TrimPrefix(origin, "http") + "/api/control/ws" + query
	headers := http.Header{"Origin": []string{origin}}
	conn, resp, err := websocket.DefaultDialer.Dial(wsURL, headers)
	if err != nil {
		status := 0
		if resp != nil {
			status = resp.StatusCode
		}
		t.Fatalf("dial %s failed (status=%d): %v", wsURL, status, err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}

func readEnvelope(t *testing.T, conn *websocket.Conn) Envelope {
	t.Helper()
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	var env Envelope
	if err := conn.ReadJSON(&env); err != nil {
		t.Fatalf("read envelope: %v", err)
	}
	return env
}

func TestControlWSFreshConnectLiveAndReplay(t *testing.T) {
	hub := NewHub(Config{
		RingSize:        4,
		ClientQueueSize: 16,
		PingInterval:    50 * time.Millisecond,
		PongWait:        time.Second,
		WriteWait:       time.Second,
	})
	defer hub.Close()

	_, origin := startTestControlWSServer(t, hub)

	// Publish two events before any client connects.
	seq1 := hub.Publish(string(EventStatus), StatusPayload{Ready: true, VMRunning: true})
	seq2 := hub.Publish(string(EventSafety), SafetyPayload{ExitIP: "1.2.3.4"})
	if seq1 != 1 || seq2 != 2 {
		t.Fatalf("expected seq 1,2 got %d,%d", seq1, seq2)
	}

	// Fresh connect receives hello + latest snapshot per topic (seq 1, 2).
	ws1 := dialControlWS(t, origin, "")
	hello := readEnvelope(t, ws1)
	if hello.Type != EventHello || hello.Seq != 0 {
		t.Fatalf("expected hello seq=0, got %+v", hello)
	}
	var hp HelloPayload
	if err := json.Unmarshal(hello.Payload, &hp); err != nil || hp.HeadSeq != 2 || hp.ReplayTruncated {
		t.Fatalf("unexpected hello payload: %s (%v)", hello.Payload, err)
	}
	e1 := readEnvelope(t, ws1)
	e2 := readEnvelope(t, ws1)
	if e1.Seq != 1 || e1.Type != EventStatus || e2.Seq != 2 || e2.Type != EventSafety {
		t.Fatalf("unexpected initial snapshots: %+v, %+v", e1, e2)
	}

	// Live publish reaches connected client immediately.
	seq3 := hub.Publish(string(EventBrowserEvent), BrowserEventPayload{Kind: "snapshot", State: json.RawMessage(`{"tabs":[]}`)})
	if seq3 != 3 {
		t.Fatalf("expected seq 3, got %d", seq3)
	}
	e3 := readEnvelope(t, ws1)
	if e3.Seq != 3 || e3.Type != EventBrowserEvent {
		t.Fatalf("expected live browser.event seq=3, got %+v", e3)
	}

	// Client ping triggers heartbeat response.
	if err := ws1.WriteJSON(ClientMessage{Type: "ping"}); err != nil {
		t.Fatal(err)
	}
	hb := readEnvelope(t, ws1)
	if hb.Type != EventHeartbeat || hb.Seq != 0 {
		t.Fatalf("expected heartbeat pong, got %+v", hb)
	}

	// Reconnect with matching ?epoch & ?since=1 replays seq 2 and seq 3 without truncation.
	ws2 := dialControlWS(t, origin, "?since=1&epoch="+hp.Epoch)
	hello2 := readEnvelope(t, ws2)
	var hp2 HelloPayload
	_ = json.Unmarshal(hello2.Payload, &hp2)
	if hp2.Epoch == "" || hp2.Epoch != hp.Epoch || hp2.ResumedFrom != 1 || hp2.ReplayTruncated || hp2.Reset || hp2.HeadSeq != 3 {
		t.Fatalf("unexpected resume hello: %+v", hp2)
	}
	r2 := readEnvelope(t, ws2)
	r3 := readEnvelope(t, ws2)
	if r2.Seq != 2 || r3.Seq != 3 {
		t.Fatalf("unexpected replay sequence: %d, %d", r2.Seq, r3.Seq)
	}

	// Reconnect with mismatched ?epoch=stale while since <= head still forces reset=true & full snapshot replay.
	wsEpochMismatch := dialControlWS(t, origin, "?since=2&epoch=stale-previous-hub-epoch")
	helloEpoch := readEnvelope(t, wsEpochMismatch)
	var hpEpoch HelloPayload
	_ = json.Unmarshal(helloEpoch.Payload, &hpEpoch)
	if !hpEpoch.Reset || !hpEpoch.ReplayTruncated || hpEpoch.Epoch != hp.Epoch {
		t.Fatalf("expected reset=true & replay_truncated=true on epoch mismatch, got %+v", hpEpoch)
	}
	m1 := readEnvelope(t, wsEpochMismatch)
	m2 := readEnvelope(t, wsEpochMismatch)
	m3 := readEnvelope(t, wsEpochMismatch)
	if m1.Seq != 1 || m2.Seq != 2 || m3.Seq != 3 {
		t.Fatalf("expected full latest snapshot replay on epoch mismatch, got seqs %d,%d,%d", m1.Seq, m2.Seq, m3.Seq)
	}

	// Push 4 more events so ring buffer (size 4) holds [4,5,6,7], evicting 1..3.
	hub.Publish(string(EventDownloads), DownloadsPayload{Target: "desktop", Revision: 1})
	hub.Publish(string(EventClaudeAccounts), ClaudeAccountsPayload{PendingLogin: "acc1"})
	hub.Publish(string(EventDiagnostics), DiagnosticsPayload{Level: "warn", Message: "disk low"})
	hub.Publish(string(EventBrowserEvent), BrowserEventPayload{Kind: "snapshot", State: json.RawMessage(`{"tabs":[]}`)})

	// Reconnect with stale ?since=1 triggers ReplayTruncated + latest snapshots per topic.
	ws3 := dialControlWS(t, origin, "?since=1")
	hello3 := readEnvelope(t, ws3)
	var hp3 HelloPayload
	_ = json.Unmarshal(hello3.Payload, &hp3)
	if !hp3.ReplayTruncated || hp3.Reset || hp3.OldestSeq != 4 || hp3.HeadSeq != 7 {
		t.Fatalf("expected truncated replay hello, got %+v", hp3)
	}
	// Latest map holds all 6 topics sorted ascending by latest sequence.
	seen := make([]EventType, 0, 6)
	for i := 0; i < 6; i++ {
		ev := readEnvelope(t, ws3)
		seen = append(seen, ev.Type)
	}
	if len(seen) != 6 || seen[0] != EventStatus || seen[5] != EventBrowserEvent {
		t.Fatalf("unexpected truncated snapshot recovery events: %v", seen)
	}

	// Reconnect with ?since=999 (ahead of server head, simulating server restart) flags Reset.
	ws4 := dialControlWS(t, origin, "?since=999&topics=status,safety")
	hello4 := readEnvelope(t, ws4)
	var hp4 HelloPayload
	_ = json.Unmarshal(hello4.Payload, &hp4)
	if !hp4.ReplayTruncated || !hp4.Reset {
		t.Fatalf("expected reset=true when since > head, got %+v", hp4)
	}
	// Topic filter limits initial snapshots to status & safety only.
	f1 := readEnvelope(t, ws4)
	f2 := readEnvelope(t, ws4)
	if f1.Type != EventStatus || f2.Type != EventSafety {
		t.Fatalf("unexpected filtered snapshots: %s, %s", f1.Type, f2.Type)
	}
}

func TestControlWSOpenAPISchemasAndSlowClientEviction(t *testing.T) {
	hub := NewHub(Config{
		RingSize:        16,
		ClientQueueSize: 2,
		PingInterval:    time.Minute,
		PongWait:        time.Minute,
		WriteWait:       time.Second,
	})
	defer hub.Close()

	reg := openapi.NewRegistry("Test", "1.0.0")
	hub.RegisterRoutes(reg)
	spec := reg.Spec()
	if spec.Paths["/api/control/ws"] == nil || spec.Paths["/api/control/ws"].Get == nil || !spec.Paths["/api/control/ws"].Get.WebSocket {
		t.Fatalf("missing /api/control/ws in OpenAPI spec: %+v", spec.Paths)
	}
	for _, name := range []string{
		"ControlWsEnvelope", "ControlWsStatusPayload", "ControlWsBrowserEventPayload",
		"ControlWsDownloadsPayload", "ControlWsSafetyPayload", "ControlWsClaudeAccountsPayload",
		"ControlWsDiagnosticsPayload",
	} {
		if spec.Components.Schemas[name] == nil {
			t.Fatalf("missing schema %s", name)
		}
	}

	// Verify slow subscriber eviction without blocking Publish.
	cl, _, _ := hub.subscribe(0, "", nil, "local")
	if cl == nil {
		t.Fatal("subscribe returned nil")
	}
	for i := 0; i < 5; i++ {
		hub.Publish(string(EventStatus), core.Job{ID: "job", Running: true})
	}
	select {
	case <-cl.done:
	case <-time.After(time.Second):
		t.Fatal("slow client was not evicted")
	}
}

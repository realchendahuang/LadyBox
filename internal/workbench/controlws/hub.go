package controlws

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"golang.org/x/sync/errgroup"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

const (
	defaultRingSize        = 512
	defaultClientQueueSize = 128
	defaultPingInterval    = 25 * time.Second
	defaultPongWait        = 60 * time.Second
	defaultWriteWait       = 10 * time.Second
	maxClientReadBytes     = 16 << 10
)

// Config configures a Control WebSocket Hub.
type Config struct {
	Origin          string
	RingSize        int
	ClientQueueSize int
	PingInterval    time.Duration
	PongWait        time.Duration
	WriteWait       time.Duration
	Logger          *slog.Logger
}

type clientConn struct {
	send   chan Envelope
	done   chan struct{}
	mu     sync.RWMutex
	topics map[EventType]bool // nil/empty means all topics
}

func (cl *clientConn) allows(t EventType) bool {
	if t == EventHello || t == EventHeartbeat {
		return true
	}
	cl.mu.RLock()
	defer cl.mu.RUnlock()
	if len(cl.topics) == 0 {
		return true
	}
	return cl.topics[t]
}

func (cl *clientConn) setTopics(topics []EventType) {
	cl.mu.Lock()
	defer cl.mu.Unlock()
	if len(topics) == 0 {
		cl.topics = nil
		return
	}
	m := make(map[EventType]bool, len(topics))
	for _, t := range topics {
		m[t] = true
	}
	cl.topics = m
}

// Hub multiplexes sequence-numbered control-plane events over /api/control/ws
// with ring-buffer replay on reconnect and slow-consumer protection.
type Hub struct {
	cfg     Config
	logger  *slog.Logger
	epoch   string
	ctx     context.Context
	cancel  context.CancelFunc
	mu      sync.Mutex
	seq     uint64
	ring    []Envelope
	ringCap int
	latest  map[EventType]Envelope
	clients map[*clientConn]struct{}
	closed  bool
}

func randomEpoch() string {
	var b [8]byte
	if _, err := rand.Read(b[:]); err == nil {
		return hex.EncodeToString(b[:])
	}
	return strconv.FormatInt(time.Now().UnixNano(), 16)
}

// NewHub creates a Control WebSocket Hub with validated defaults.
func NewHub(cfg Config) *Hub {
	if cfg.RingSize <= 0 {
		cfg.RingSize = defaultRingSize
	}
	if cfg.ClientQueueSize <= 0 {
		cfg.ClientQueueSize = defaultClientQueueSize
	}
	if cfg.PingInterval <= 0 {
		cfg.PingInterval = defaultPingInterval
	}
	if cfg.PongWait <= 0 {
		cfg.PongWait = defaultPongWait
	}
	if cfg.WriteWait <= 0 {
		cfg.WriteWait = defaultWriteWait
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &Hub{
		cfg:     cfg,
		logger:  logger,
		epoch:   randomEpoch(),
		ctx:     ctx,
		cancel:  cancel,
		ring:    make([]Envelope, 0, cfg.RingSize),
		ringCap: cfg.RingSize,
		latest:  make(map[EventType]Envelope),
		clients: make(map[*clientConn]struct{}),
	}
}

// Epoch returns the random startup identifier of this Control WebSocket Hub.
func (h *Hub) Epoch() string {
	return h.epoch
}

// SetOrigin updates the allowed WebSocket Origin (useful when listening port is bound dynamically).
func (h *Hub) SetOrigin(origin string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.cfg.Origin = origin
}

// ClientCount returns the number of currently connected Control WS subscribers.
func (h *Hub) ClientCount() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.clients)
}

// Close shuts down the hub and disconnects all subscribed WebSocket clients.
func (h *Hub) Close() {
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return
	}
	h.closed = true
	h.cancel()
	clients := make([]*clientConn, 0, len(h.clients))
	for cl := range h.clients {
		clients = append(clients, cl)
		delete(h.clients, cl)
	}
	h.mu.Unlock()
	for _, cl := range clients {
		close(cl.done)
	}
}

// Publish implements core.EventPublisher by broadcasting an event under eventType.
func (h *Hub) Publish(eventType string, payload any) uint64 {
	seq, err := h.PublishEvent(EventType(eventType), payload)
	if err != nil {
		h.logger.Error("controlws failed to marshal event payload",
			slog.String("type", eventType),
			slog.Any("err", err),
		)
	}
	return seq
}

// PublishEvent assigns a monotonic sequence number, stores the envelope in the
// replay ring and per-topic snapshot cache, and broadcasts to active clients.
func (h *Hub) PublishEvent(eventType EventType, payload any) (uint64, error) {
	raw, err := encodePayload(payload)
	if err != nil {
		return 0, err
	}

	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return 0, nil
	}
	h.seq++
	env := Envelope{
		Seq:       h.seq,
		Type:      eventType,
		Timestamp: time.Now().UTC().Format(time.RFC3339Nano),
		Payload:   raw,
	}
	if len(h.ring) < h.ringCap {
		h.ring = append(h.ring, env)
	} else {
		copy(h.ring, h.ring[1:])
		h.ring[len(h.ring)-1] = env
	}
	h.latest[eventType] = env

	var slow []*clientConn
	for cl := range h.clients {
		if !cl.allows(eventType) {
			continue
		}
		select {
		case cl.send <- env:
		default:
			slow = append(slow, cl)
			delete(h.clients, cl)
		}
	}
	h.mu.Unlock()

	for _, cl := range slow {
		h.logger.Warn("controlws evicting slow subscriber")
		close(cl.done)
	}
	return env.Seq, nil
}

// HeadSeq returns the latest published sequence number (0 if none yet).
func (h *Hub) HeadSeq() uint64 {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.seq
}

// OldestSeq returns the oldest sequence number currently retained in the replay ring.
func (h *Hub) OldestSeq() uint64 {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.ring) == 0 {
		return 0
	}
	return h.ring[0].Seq
}

// Latest returns the most recently published envelope for eventType.
func (h *Hub) Latest(eventType EventType) (Envelope, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	env, ok := h.latest[eventType]
	return env, ok
}

type controlWSQuery struct {
	Since  uint64 `query:"since" description:"Last sequence number processed by the client; missed events after since are replayed"`
	Epoch  string `query:"epoch" description:"Server startup epoch received from the previous hello frame; a mismatch forces a full snapshot reset"`
	Topics string `query:"topics" description:"Optional comma-separated topic filter (status,browser.event,downloads,safety,claude.accounts,diagnostics,ide.status,ide.sessions,secure_login_state)"`
}

// RegisterRoutes mounts GET /api/control/ws and registers all ControlWS payload
// schemas into the OpenAPI 3.1 registry for frontend TypeScript generation.
func (h *Hub) RegisterRoutes(reg *openapi.Registry) {
	reg.RegisterSchema("ControlWsEnvelope", Envelope{})
	reg.RegisterSchema("ControlWsClientMessage", ClientMessage{})
	reg.RegisterSchema("ControlWsHelloPayload", HelloPayload{})
	reg.RegisterSchema("ControlWsHeartbeatPayload", HeartbeatPayload{})
	reg.RegisterSchema("ControlWsStatusPayload", StatusPayload{})
	reg.RegisterSchema("ControlWsBrowserEventPayload", BrowserEventPayload{})
	reg.RegisterSchema("ControlWsDownloadsPayload", DownloadsPayload{})
	reg.RegisterSchema("ControlWsSafetyPayload", SafetyPayload{})
	reg.RegisterSchema("ControlWsClaudeAccountsPayload", ClaudeAccountsPayload{})
	reg.RegisterSchema("ControlWsDiagnosticsPayload", DiagnosticsPayload{})
	reg.RegisterSchema("ControlWsIdeStatusPayload", IDEStatusPayload{})
	reg.RegisterSchema("ControlWsIdeSessionsPayload", IDESessionsPayload{})
	reg.RegisterSchema("ControlWsSecureLoginStatePayload", SecureLoginStatePayload{})

	reg.GET("/api/control/ws", openapi.Operation{
		OperationID: "connectControlWS",
		Summary:     "Sequence-numbered control-plane WebSocket event stream",
		Description: "Multiplexes status, browser.event, downloads, safety, claude.accounts, diagnostics, ide.status, ide.sessions, and secure_login_state updates with ?since=<seq> ring-buffer replay.",
		Tags:        []string{"control"},
		Query:       controlWSQuery{},
		WebSocket:   true,
		Errors:      []int{http.StatusUnauthorized, http.StatusForbidden},
	}, h.ServeWS)
}

// ServeWS upgrades the HTTP connection and streams replayed + live control events.
func (h *Hub) ServeWS(c *gin.Context) {
	sinceParam := c.Query("since")
	if sinceParam == "" {
		sinceParam = c.Query("last_seq")
	}
	var since uint64
	if sinceParam != "" {
		parsed, err := strconv.ParseUint(sinceParam, 10, 64)
		if err != nil {
			core.AbortErrorCode(c, http.StatusBadRequest, "invalid_since", "无效的序列号参数 since")
			return
		}
		since = parsed
	}
	clientEpoch := strings.TrimSpace(c.Query("epoch"))
	topics := parseTopics(c.Query("topics"))

	h.mu.Lock()
	origin := h.cfg.Origin
	if h.closed {
		h.mu.Unlock()
		core.AbortErrorCode(c, http.StatusServiceUnavailable, "hub_closed", "控制事件流服务已关闭")
		return
	}
	h.mu.Unlock()

	ws, err := core.UpgradeWebSocket(c, origin, false)
	if err != nil {
		return
	}
	defer ws.Close()

	cl, hello, initial := h.subscribe(since, clientEpoch, topics, core.RequestConnection(c.Request))
	if cl == nil {
		return
	}
	defer h.unsubscribe(cl)

	ctx, cancel := context.WithCancel(c.Request.Context())
	defer cancel()
	stopHub := context.AfterFunc(h.ctx, cancel)
	defer stopHub()

	ws.SetReadLimit(maxClientReadBytes)
	_ = ws.SetReadDeadline(time.Now().Add(h.cfg.PongWait))
	ws.SetPongHandler(func(string) error {
		return ws.SetReadDeadline(time.Now().Add(h.cfg.PongWait))
	})

	g, gctx := errgroup.WithContext(ctx)

	// Immediately unblock ReadMessage when the writer fails, client is evicted, or hub closes.
	go func() {
		select {
		case <-cl.done:
			cancel()
			_ = ws.Close()
		case <-gctx.Done():
			_ = ws.Close()
		}
	}()

	// Writer + heartbeat + initial replay goroutine.
	g.Go(func() error {
		if err := h.writeEnvelope(ws, hello); err != nil {
			return err
		}
		var lastSentSeq uint64
		for _, env := range initial {
			if !cl.allows(env.Type) {
				continue
			}
			if err := h.writeEnvelope(ws, env); err != nil {
				return err
			}
			if env.Seq > lastSentSeq {
				lastSentSeq = env.Seq
			}
		}

		ticker := time.NewTicker(h.cfg.PingInterval)
		defer ticker.Stop()

		for {
			select {
			case <-gctx.Done():
				return nil
			case <-cl.done:
				return nil
			case env := <-cl.send:
				if env.Seq != 0 && env.Seq <= lastSentSeq {
					continue
				}
				if err := h.writeEnvelope(ws, env); err != nil {
					return err
				}
				if env.Seq > lastSentSeq {
					lastSentSeq = env.Seq
				}
			case <-ticker.C:
				if err := ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(h.cfg.WriteWait)); err != nil {
					return err
				}
			}
		}
	})

	// Reader goroutine handles close frames and optional ping/subscribe client commands.
	g.Go(func() error {
		for {
			_, data, err := ws.ReadMessage()
			if err != nil {
				return err
			}
			_ = ws.SetReadDeadline(time.Now().Add(h.cfg.PongWait))
			var msg ClientMessage
			if json.Unmarshal(data, &msg) != nil {
				continue
			}
			switch msg.Type {
			case "ping":
				raw, _ := json.Marshal(HeartbeatPayload{HeadSeq: h.HeadSeq(), Pong: true})
				hb := Envelope{
					Seq:       0,
					Type:      EventHeartbeat,
					Timestamp: time.Now().UTC().Format(time.RFC3339Nano),
					Payload:   raw,
				}
				select {
				case cl.send <- hb:
				default:
				}
			case "subscribe":
				cl.setTopics(msg.Topics)
			}
		}
	})

	_ = g.Wait()
}

func (h *Hub) subscribe(since uint64, clientEpoch string, topics []EventType, connID string) (*clientConn, Envelope, []Envelope) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.closed {
		return nil, Envelope{}, nil
	}

	oldest := uint64(0)
	if len(h.ring) > 0 {
		oldest = h.ring[0].Seq
	}
	head := h.seq

	var initial []Envelope
	truncated := false
	reset := false
	epochMismatch := clientEpoch != "" && clientEpoch != h.epoch

	switch {
	case epochMismatch:
		// Server restarted under a new epoch; force full snapshot replay even if head >= since.
		truncated = true
		reset = true
		initial = h.sortedLatestLocked()
	case since == 0:
		initial = h.sortedLatestLocked()
	case since > head:
		// Server restarted or sequence counter reset below client's cursor.
		truncated = true
		reset = true
		initial = h.sortedLatestLocked()
	case since == head:
		// Fully caught up.
	case oldest == 0 || since+1 < oldest:
		// Ring buffer rolled past client's cursor.
		truncated = true
		initial = h.sortedLatestLocked()
	default:
		for _, env := range h.ring {
			if env.Seq > since {
				initial = append(initial, env)
			}
		}
	}

	cl := &clientConn{
		send: make(chan Envelope, h.cfg.ClientQueueSize),
		done: make(chan struct{}),
	}
	cl.setTopics(topics)
	h.clients[cl] = struct{}{}

	helloRaw, _ := json.Marshal(HelloPayload{
		Protocol:        core.ControlProtocol,
		Epoch:           h.epoch,
		HeadSeq:         head,
		OldestSeq:       oldest,
		ResumedFrom:     since,
		ReplayTruncated: truncated,
		Reset:           reset,
		ConnectionID:    connID,
	})
	hello := Envelope{
		Seq:       0,
		Type:      EventHello,
		Timestamp: time.Now().UTC().Format(time.RFC3339Nano),
		Payload:   helloRaw,
	}
	return cl, hello, initial
}

func (h *Hub) unsubscribe(cl *clientConn) {
	h.mu.Lock()
	delete(h.clients, cl)
	h.mu.Unlock()
}

func (h *Hub) sortedLatestLocked() []Envelope {
	if len(h.latest) == 0 {
		return nil
	}
	out := make([]Envelope, 0, len(h.latest))
	for _, env := range h.latest {
		out = append(out, env)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Seq < out[j].Seq })
	return out
}

func (h *Hub) writeEnvelope(ws *websocket.Conn, env Envelope) error {
	_ = ws.SetWriteDeadline(time.Now().Add(h.cfg.WriteWait))
	return ws.WriteJSON(env)
}

func encodePayload(payload any) (json.RawMessage, error) {
	if payload == nil {
		return json.RawMessage(`{}`), nil
	}
	if raw, ok := payload.(json.RawMessage); ok {
		if len(raw) == 0 {
			return json.RawMessage(`{}`), nil
		}
		return append(json.RawMessage(nil), raw...), nil
	}
	b, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	return b, nil
}

func parseTopics(raw string) []EventType {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	parts := strings.Split(raw, ",")
	out := make([]EventType, 0, len(parts))
	for _, p := range parts {
		if t := EventType(strings.TrimSpace(p)); t != "" {
			out = append(out, t)
		}
	}
	return out
}

package agent

import (
	"encoding/json"
	"net/http"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

// NativeItem records one desktop native action queued by an agent caller and claimed by the local window.
type NativeItem struct {
	ID         string          `json:"id"`
	Connection string          `json:"connection_id"`
	Request    json.RawMessage `json:"request,omitempty"`
	Status     string          `json:"status"`
	Result     json.RawMessage `json:"result,omitempty"`
	Error      string          `json:"error,omitempty"`
	created    time.Time
}

type nativeQueue struct {
	mu      sync.Mutex
	items   []*NativeItem
	windows map[string]time.Time
}

// NativeSubmitRequest queues a native action for a specific desktop connection generation.
type NativeSubmitRequest struct {
	Request    json.RawMessage `json:"request" binding:"required"`
	Connection string          `json:"connection_id" binding:"required"`
}

// NativeWindowRequest exchanges a single-use launch ticket for an X-Cage-Agent-Window proof.
type NativeWindowRequest struct {
	Ticket string `json:"ticket" binding:"required"`
}

// NativeWindowResponse carries the short-lived native window proof token.
type NativeWindowResponse struct {
	WindowProof string `json:"window_proof"`
}

// NativeCompleteRequest delivers the execution outcome for a claimed native action.
type NativeCompleteRequest struct {
	Result json.RawMessage `json:"result"`
	Error  string          `json:"error"`
}

// NativeOKResponse acknowledges completion of a claimed native request.
type NativeOKResponse struct {
	OK bool `json:"ok"`
}

// NativeConsumerQuery validates the required query parameter when claiming native queue work.
type NativeConsumerQuery struct {
	Consumer string `form:"consumer"`
}

// This queue belongs to the window listener, not the selected workload. It
// invokes the exact installed native bridge, including its platform checks.
func (s *Service) registerNativeRoutes(group *openapi.Group) {
	group.GET("/native", openapi.Operation{
		OperationID: "agentClaimNative",
		Summary:     "Claim next pending native action for the active desktop window",
		Tags:        []string{"agent"},
		Query:       NativeConsumerQuery{},
		Response:    NativeItem{},
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden},
	}, s.claimNative)
	group.POST("/native", openapi.Operation{
		OperationID: "agentSubmitNative",
		Summary:     "Submit a native window action into the desktop queue",
		Tags:        []string{"agent"},
		Request:     NativeSubmitRequest{},
		Response:    NativeItem{},
		StatusCode:  http.StatusAccepted,
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusConflict},
	}, s.submitNative)
	group.POST("/native/window", openapi.Operation{
		OperationID: "agentRegisterNativeWindow",
		Summary:     "Exchange a native launch ticket for a window queue proof",
		Tags:        []string{"agent"},
		Request:     NativeWindowRequest{},
		Response:    NativeWindowResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden},
	}, s.registerNativeWindow)
	group.GET("/native/:id", openapi.Operation{
		OperationID: "agentGetNative",
		Summary:     "Inspect a queued or completed native action receipt",
		Tags:        []string{"agent"},
		Response:    NativeItem{},
		Errors:      []int{http.StatusForbidden, http.StatusGone},
	}, s.getNative)
	group.POST("/native/:id/complete", openapi.Operation{
		OperationID: "agentCompleteNative",
		Summary:     "Record completion result for a claimed native action",
		Tags:        []string{"agent"},
		Request:     NativeCompleteRequest{},
		Response:    NativeOKResponse{},
		Errors:      []int{http.StatusBadRequest, http.StatusForbidden, http.StatusConflict, http.StatusGone},
	}, s.completeNative)
}

func (s *Service) submitNative(c *gin.Context) {
	if s.deps.Auth == nil || !s.deps.Auth.HasTrustedView(c) {
		core.AbortError(c, http.StatusForbidden, "Native submission requires the local launcher")
		return
	}
	var in NativeSubmitRequest
	if !core.ReadJSON(c, &in, 12<<20) {
		return
	}
	var request map[string]json.RawMessage
	if json.Unmarshal(in.Request, &request) != nil || request == nil || in.Connection == "" {
		core.AbortError(c, http.StatusBadRequest, "Native request and explicit connection_id required")
		return
	}
	var action string
	_ = json.Unmarshal(request["action"], &action)
	if action == "" {
		core.AbortError(c, http.StatusBadRequest, "Native action required")
		return
	}
	if s.deps.Remote != nil && s.deps.Remote.IsRemote() && s.deps.Remote.ConnectionID() != in.Connection {
		core.AbortError(c, http.StatusConflict, "Connection changed")
		return
	}
	q := &s.native
	q.mu.Lock()
	defer q.mu.Unlock()
	now := time.Now()
	kept := q.items[:0]
	for _, item := range q.items {
		if item.Status == "pending" && now.Sub(item.created) > 2*time.Minute {
			item.Status = "failed"
			item.Error = "Desktop did not claim this request in time. No native action was executed."
			item.Request = nil
		}
		if now.Sub(item.created) < 30*time.Minute {
			kept = append(kept, item)
		}
	}
	q.items = kept
	if len(q.items) >= 32 {
		for i, item := range q.items {
			if item.Status == "completed" || item.Status == "failed" {
				q.items = append(q.items[:i], q.items[i+1:]...)
				break
			}
		}
	}
	if len(q.items) >= 32 {
		core.AbortError(c, http.StatusConflict, "Read or finish outstanding native requests before submitting more")
		return
	}
	item := &NativeItem{
		ID:         core.RandomToken()[:24],
		Request:    append(json.RawMessage(nil), in.Request...),
		Connection: in.Connection,
		Status:     "pending",
		created:    now,
	}
	q.items = append(q.items, item)
	c.JSON(http.StatusAccepted, item)
}

func (s *Service) claimNative(c *gin.Context) {
	q := &s.native
	q.mu.Lock()
	defer q.mu.Unlock()
	if !q.hasValidWindowLocked(c.GetHeader(core.AgentWindowHeader)) {
		core.AbortError(c, http.StatusForbidden, "Native window proof required")
		return
	}
	if c.Query("consumer") != "window" {
		core.AbortError(c, http.StatusBadRequest, "Window consumer required")
		return
	}
	conn := core.RequestConnection(c.Request)
	for _, item := range q.items {
		if item.Status == "pending" && item.Connection == conn {
			if time.Since(item.created) > 2*time.Minute {
				item.Status = "failed"
				item.Error = "Desktop did not claim this request in time. No native action was executed."
				item.Request = nil
				continue
			}
			item.Status = "running"
			c.JSON(http.StatusOK, item)
			return
		}
	}
	c.JSON(http.StatusOK, map[string]any{})
}

func (s *Service) getNative(c *gin.Context) {
	q := &s.native
	q.mu.Lock()
	defer q.mu.Unlock()
	id := c.Param("id")
	for _, item := range q.items {
		if item.ID == id {
			if item.Status == "pending" && time.Since(item.created) > 2*time.Minute {
				item.Status = "failed"
				item.Error = "Desktop did not claim this request in time. No native action was executed."
				item.Request = nil
			}
			if s.deps.Auth == nil || !s.deps.Auth.HasTrustedView(c) {
				core.AbortError(c, http.StatusForbidden, "Native results require the local launcher")
				return
			}
			c.JSON(http.StatusOK, item)
			return
		}
	}
	core.AbortError(c, http.StatusGone, "Native request unavailable; inspect state before repeating it")
}

func (s *Service) completeNative(c *gin.Context) {
	q := &s.native
	q.mu.Lock()
	defer q.mu.Unlock()
	if !q.hasValidWindowLocked(c.GetHeader(core.AgentWindowHeader)) {
		core.AbortError(c, http.StatusForbidden, "Native window proof required")
		return
	}
	id := c.Param("id")
	for _, item := range q.items {
		if item.ID == id {
			if item.Status == "pending" && time.Since(item.created) > 2*time.Minute {
				item.Status = "failed"
				item.Error = "Desktop did not claim this request in time. No native action was executed."
				item.Request = nil
			}
			if item.Status == "completed" || item.Status == "failed" {
				c.JSON(http.StatusOK, NativeOKResponse{OK: true})
				return
			}
			if item.Status != "running" {
				core.AbortError(c, http.StatusConflict, "Native request was not claimed")
				return
			}
			var in NativeCompleteRequest
			if !core.ReadJSON(c, &in, 30<<20) {
				return
			}
			item.Result = in.Result
			item.Error = in.Error
			item.Request = nil
			item.Status = "completed"
			if in.Error != "" {
				item.Status = "failed"
			}
			c.JSON(http.StatusOK, NativeOKResponse{OK: true})
			return
		}
	}
	core.AbortError(c, http.StatusGone, "Native request unavailable; inspect state before repeating it")
}

func (q *nativeQueue) hasValidWindowLocked(proof string) bool {
	until, ok := q.windows[proof]
	return ok && !time.Now().After(until)
}

func (s *Service) registerNativeWindow(c *gin.Context) {
	var in NativeWindowRequest
	if !core.ReadJSON(c, &in) {
		return
	}
	if s.deps.Auth == nil || !s.deps.Auth.ConsumeTicket(in.Ticket) {
		core.AbortError(c, http.StatusForbidden, "A fresh native launch ticket is required")
		return
	}
	q := &s.native
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.windows == nil {
		q.windows = map[string]time.Time{}
	}
	now := time.Now()
	for proof, until := range q.windows {
		if now.After(until) {
			delete(q.windows, proof)
		}
	}
	if len(q.windows) >= 64 {
		var oldest string
		var earliest time.Time
		for proof, until := range q.windows {
			if oldest == "" || until.Before(earliest) {
				oldest, earliest = proof, until
			}
		}
		delete(q.windows, oldest)
	}
	proof := core.RandomToken()
	q.windows[proof] = now.Add(12 * time.Hour)
	c.JSON(http.StatusOK, NativeWindowResponse{WindowProof: proof})
}

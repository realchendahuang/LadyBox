package terminal

import (
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"golang.org/x/sync/errgroup"
)

// TerminalSummaryResponse documents the terminal summary object returned by list/create endpoints.
type TerminalSummaryResponse map[string]any

// OKResponse acknowledges terminal closure/archival.
type OKResponse struct {
	OK bool `json:"ok"`
}

func (s *Service) listTerminals(c *gin.Context) {
	if s.deps.Mobile != nil {
		if summaries := s.deps.Mobile.TerminalSummaries(); summaries != nil {
			c.JSON(http.StatusOK, summaries)
			return
		}
	}
	c.JSON(http.StatusOK, s.TerminalSnapshots())
}

func (s *Service) newTerminal(c *gin.Context) {
	var input core.TerminalRequest
	if !core.ReadJSON(c, &input) {
		return
	}
	session, err := s.CreateTerminal(input)
	switch {
	case errors.Is(err, core.ErrTerminalsClosed):
		core.AbortError(c, http.StatusServiceUnavailable, err.Error())
	case errors.Is(err, core.ErrTerminalBusy), errors.Is(err, core.ErrTerminalNotReady), errors.Is(err, core.ErrTerminalLimit):
		core.AbortError(c, http.StatusConflict, err.Error())
	case errors.Is(err, core.ErrTerminalStart):
		core.AbortError(c, http.StatusInternalServerError, err.Error())
	case err != nil:
		core.RequestError(c, s.logger, err)
	default:
		c.JSON(http.StatusOK, session.Summary())
	}
}

func (s *Service) closeTerminal(c *gin.Context) {
	id := c.Param("id")
	if terminal := s.GetTerminal(id); terminal != nil {
		if cid, _ := terminal.Summary()["cli_session_id"].(string); cid != "" && s.deps.Mobile != nil {
			if err := s.deps.Mobile.SetSessionArchived(cid, true, nil); err != nil {
				core.RequestError(c, s.logger, err)
				return
			}
			c.JSON(http.StatusOK, OKResponse{OK: true})
			return
		}
	}
	s.Remove(id)
	c.JSON(http.StatusOK, OKResponse{OK: true})
}

const (
	terminalWriteWait    = 10 * time.Second
	terminalPingInterval = 25 * time.Second
	terminalPongWait     = 60 * time.Second
)

func (s *Service) terminalStream(c *gin.Context) {
	session := s.getSession(c.Param("id"))
	if session == nil {
		core.AbortErrorCode(c, http.StatusNotFound, "not_found", "Not found")
		return
	}
	ws, err := core.UpgradeWebSocket(c, s.origin(), false)
	if err != nil {
		return
	}
	defer ws.Close()
	ws.SetReadLimit(1 << 20)
	_ = ws.SetReadDeadline(time.Now().Add(terminalPongWait))
	ws.SetPongHandler(func(string) error {
		return ws.SetReadDeadline(time.Now().Add(terminalPongWait))
	})
	subscription := session.subscribe()
	defer subscription.Close()
	if subscription.CLIStartup != nil {
		_ = ws.SetWriteDeadline(time.Now().Add(terminalWriteWait))
		if err := ws.WriteJSON(map[string]any{"type": "cli-startup", "pending": subscription.CLIStarting}); err != nil {
			return
		}
	}
	if len(subscription.History) > 0 {
		_ = ws.SetWriteDeadline(time.Now().Add(terminalWriteWait))
		// Replayed output must render without repeating clipboard side effects.
		if err := ws.WriteJSON(map[string]string{"type": "history"}); err != nil {
			return
		}
		if err := ws.WriteMessage(websocket.BinaryMessage, subscription.History); err != nil {
			return
		}
	}
	var eg errgroup.Group
	eg.Go(func() error {
		defer ws.Close()
		pingTicker := time.NewTicker(terminalPingInterval)
		defer pingTicker.Stop()
		startup := subscription.CLIStartup
		if !subscription.CLIStarting {
			startup = nil
		}
		for {
			select {
			case <-startup:
				startup = nil
				_ = ws.SetWriteDeadline(time.Now().Add(terminalWriteWait))
				if ws.WriteJSON(map[string]any{"type": "cli-startup", "pending": false}) != nil {
					return nil
				}
			case <-pingTicker.C:
				_ = ws.SetWriteDeadline(time.Now().Add(terminalWriteWait))
				if ws.WriteMessage(websocket.PingMessage, nil) != nil {
					return nil
				}
			case _, ok := <-subscription.Notify():
				chunk, open := subscription.Pop()
				if len(chunk) > 0 {
					_ = ws.SetWriteDeadline(time.Now().Add(terminalWriteWait))
					if ws.WriteMessage(websocket.BinaryMessage, chunk) != nil {
						return nil
					}
				}
				if !open || (!ok && len(chunk) == 0) {
					return nil
				}
			}
		}
	})
	defer func() {
		subscription.Close()
		_ = ws.Close()
		_ = eg.Wait()
	}()
	for {
		_, data, err := ws.ReadMessage()
		if err != nil {
			return
		}
		_ = ws.SetReadDeadline(time.Now().Add(terminalPongWait))
		var input struct {
			Type string `json:"type"`
			Data string `json:"data"`
			Cols uint16 `json:"cols"`
			Rows uint16 `json:"rows"`
		}
		if json.Unmarshal(data, &input) != nil {
			continue
		}
		switch input.Type {
		case "input":
			if err := session.EnqueueInput(c.Request.Context(), input.Data); err != nil {
				return
			}
		case "resize":
			if input.Cols > 1 && input.Cols < 600 && input.Rows > 1 && input.Rows < 400 {
				if session.IsClosed() || session.file == nil {
					continue
				}
				// Ignore resize failures (e.g. PTY just exited) so viewers inspecting
				// scrollback of an exited terminal are never disconnected.
				_ = session.file.Resize(input.Cols, input.Rows)
			}
		}
	}
}

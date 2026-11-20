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
	subscription := session.subscribe()
	defer subscription.Close()
	if subscription.CLIStartup != nil {
		_ = ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
		if err := ws.WriteJSON(map[string]any{"type": "cli-startup", "pending": subscription.CLIStarting}); err != nil {
			return
		}
	}
	if len(subscription.History) > 0 {
		_ = ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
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
		startup := subscription.CLIStartup
		if !subscription.CLIStarting {
			startup = nil
		}
		for {
			select {
			case <-startup:
				startup = nil
				_ = ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
				if ws.WriteJSON(map[string]any{"type": "cli-startup", "pending": false}) != nil {
					return nil
				}
			case chunk, ok := <-subscription.Output:
				if !ok {
					return nil
				}
				_ = ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
				if ws.WriteMessage(websocket.BinaryMessage, chunk) != nil {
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
				if err := session.file.Resize(input.Cols, input.Rows); err != nil {
					return
				}
			}
		}
	}
}

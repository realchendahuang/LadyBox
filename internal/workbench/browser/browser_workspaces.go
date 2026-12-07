package browser

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"time"

	"github.com/sylvinus/agent-vm/internal/workbench/controlws"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// BrowserStateForHost translates guest download/editor paths into authorized host paths.
// Browser URLs use guest paths. The workbench's project and terminal actions
// use host paths, so an editor's workspace must identify its existing grant.
// Never infer a host drive or a new grant from an arbitrary guest path.
func (s *Service) BrowserStateForHost(body []byte) ([]byte, error) {
	var state map[string]json.RawMessage
	if err := json.Unmarshal(body, &state); err != nil {
		return nil, errors.New("浏览器状态无效")
	}
	// Cache completed default saves on the host so Open/Reveal continue to work
	// after the VM stops. A user-selected Save As location always wins.
	var downloads []map[string]json.RawMessage
	downloadsChanged := false
	profile := ""
	if s.deps.Runtime != nil {
		profile = s.deps.Runtime.Profile()
	}
	if json.Unmarshal(state["downloads"], &downloads) == nil {
		root := ""
		if s.deps.Guest != nil {
			root = s.deps.Guest.EnvironmentDir()
		}
		if root == "" && profile != "" {
			root = core.EnvironmentWorkspace(profile)
		}
		for _, record := range downloads {
			encoded, _ := json.Marshal(record)
			var item core.BrowserDownloadInfo
			if json.Unmarshal(encoded, &item) != nil {
				continue
			}
			validPath := core.ValidGuestDownloadPath(item.Path, root, item.Name)
			if !validPath && s.IsHostBrowserMode() {
				validPath = isValidHostDownloadPath(item.Path, root, item.Name)
			}
			if root == "" || item.State != "saved" || !core.IsValidBrowserFileID(item.ID) || !validPath {
				continue
			}
			hostPath := filepath.Join(root, "Downloads", item.Name)
			if saved, err := core.ReadSavedDownload(profile, item.ID); err == nil {
				hostPath = saved.Path
			} else {
				_ = core.RememberDownload(profile, core.SavedDownload{ID: item.ID, Name: item.Name, Path: hostPath}, true)
			}
			if hostPath != item.Path {
				record["path"], _ = json.Marshal(hostPath)
				downloadsChanged = true
			}
		}
	}

	capabilitiesChanged := false
	if s.IsHostBrowserMode() {
		caps := map[string]any{}
		if raw, ok := state["capabilities"]; ok && len(raw) > 0 {
			_ = json.Unmarshal(raw, &caps)
		}
		if mode, _ := caps["mode"].(string); mode != BrowserModeHostNative {
			caps["mode"] = BrowserModeHostNative
			if encoded, err := json.Marshal(caps); err == nil {
				state["capabilities"] = encoded
				capabilitiesChanged = true
			}
		}
	}

	var tabs []map[string]json.RawMessage
	if err := json.Unmarshal(state["tabs"], &tabs); err != nil {
		if !downloadsChanged && !capabilitiesChanged {
			return body, nil
		}
		if downloadsChanged {
			state["downloads"], _ = json.Marshal(downloads)
		}
		return json.Marshal(state)
	}
	if s.deps.Projects == nil {
		return nil, errors.New("无法读取项目列表")
	}
	if _, err := s.deps.Projects.ProjectPaths(); err != nil {
		return nil, errors.New("无法读取项目列表")
	}

	if !downloadsChanged && !capabilitiesChanged {
		return body, nil
	}
	if downloadsChanged {
		state["downloads"], _ = json.Marshal(downloads)
	}
	return json.Marshal(state)
}

func (s *Service) publishBrowserControlEvent(eventID, eventName string, data []byte) {
	if s.deps.Events == nil || len(data) == 0 {
		return
	}
	switch eventName {
	case "":
		s.deps.Events.Publish(string(controlws.EventBrowserEvent), controlws.BrowserEventPayload{
			Kind:    "snapshot",
			EventID: eventID,
			State:   json.RawMessage(append([]byte(nil), data...)),
		})
	case "clipboard", "native-clipboard", "copy-expired":
		s.deps.Events.Publish(string(controlws.EventBrowserEvent), controlws.BrowserEventPayload{
			Kind:      eventName,
			EventID:   eventID,
			Clipboard: json.RawMessage(append([]byte(nil), data...)),
		})
	}
}

// writeBrowserEvents forwards guest SSE events onto w while mapping snapshot
// workspaces via BrowserStateForHost and publishing every event onto core.EventPublisher.
// The guest emits one compact JSON snapshot per data line, plus heartbeat
// comments. Resolve grants for each snapshot so an already-open stream also
// recognizes projects added after it connected.
func (s *Service) writeBrowserEvents(ctx context.Context, w io.Writer, body io.Reader) error {
	scanner := bufio.NewScanner(body)
	scanner.Buffer(make([]byte, 16<<10), (1<<20)+16)
	var controller *http.ResponseController
	if rw, ok := w.(http.ResponseWriter); ok {
		controller = http.NewResponseController(rw)
	}
	var eventID, eventName string
	var frameData []byte
	for scanner.Scan() {
		if err := ctx.Err(); err != nil {
			return err
		}
		line := scanner.Bytes()
		if val, ok := bytes.CutPrefix(line, []byte("id: ")); ok {
			eventID = strings.TrimSpace(string(val))
		} else if val, ok := bytes.CutPrefix(line, []byte("event: ")); ok {
			eventName = string(val)
		} else if bytes.HasPrefix(line, []byte("data: ")) {
			// Named notifications retain their own payload and sequence. Only
			// ordinary message events contain a browser state snapshot.
			payload := line[len("data: "):]
			if eventName == "" {
				mapped, err := s.BrowserStateForHost(payload)
				if err != nil {
					return err
				}
				payload = mapped
				line = append([]byte("data: "), mapped...)
			}
			frameData = append([]byte(nil), payload...)
		}
		if len(line) > browserResponseLimit+len("data: ") {
			return errors.New("浏览器事件超出大小限制")
		}
		if controller != nil {
			_ = controller.SetWriteDeadline(time.Now().Add(10 * time.Second))
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if _, err := w.Write(append(line, '\n')); err != nil {
			return err
		}
		if len(line) == 0 {
			if len(frameData) > 0 {
				s.publishBrowserControlEvent(eventID, eventName, frameData)
			}
			eventID, eventName, frameData = "", "", nil
			if controller != nil {
				if err := controller.Flush(); err != nil {
					return err
				}
			}
		}
	}
	return scanner.Err()
}

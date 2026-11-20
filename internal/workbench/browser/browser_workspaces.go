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

	"github.com/sylvinus/agent-vm/internal/paths"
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
	native := s.isNativeGuest()
	if json.Unmarshal(state["downloads"], &downloads) == nil {
		root := ""
		if s.deps.Guest != nil {
			root = s.deps.Guest.EnvironmentDir()
		}
		if root == "" && profile != "" {
			root = core.EnvironmentWorkspace(profile)
		}
		nativeRecords := make([]core.BrowserDownloadInfo, 0, len(downloads))
		for _, record := range downloads {
			encoded, _ := json.Marshal(record)
			var item core.BrowserDownloadInfo
			if json.Unmarshal(encoded, &item) != nil {
				continue
			}
			nativeRecords = append(nativeRecords, item)
			if native && s.deps.Files != nil {
				item.Target = "browser"
				mapped := s.deps.Files.NativeDownloadForHost(item)
				record["name"], _ = json.Marshal(mapped.Name)
				record["path"], _ = json.Marshal(mapped.Path)
				record["state"], _ = json.Marshal(mapped.State)
				record["retryable"], _ = json.Marshal(mapped.Retryable)
				delete(record, "error")
				if mapped.Error != "" {
					record["error"], _ = json.Marshal(mapped.Error)
				}
				downloadsChanged = true
				continue
			}
			if item.State != "saved" || !core.IsValidBrowserFileID(item.ID) || !core.BrowserDownloadName(item.Name) || item.Path != core.GuestPath(filepath.Join(root, "Downloads", item.Name)) {
				continue
			}
			hostPath := filepath.Join(root, "Downloads", item.Name)
			if _, err := core.ReadSavedDownload(profile, item.ID); err != nil {
				_ = core.RememberDownload(profile, core.SavedDownload{ID: item.ID, Name: item.Name, Path: hostPath}, true)
			}
			if paths.Windows() && hostPath != item.Path {
				record["path"], _ = json.Marshal(hostPath)
				downloadsChanged = true
			}
		}
		if native && s.deps.Files != nil {
			s.deps.Files.DiscardMissingNativeDownloads(nativeRecords)
		}
	}

	var tabs []map[string]json.RawMessage
	if err := json.Unmarshal(state["tabs"], &tabs); err != nil {
		winProfile := s.deps.Runtime != nil && s.deps.Runtime.WindowsProfile() != nil
		macProfile := s.deps.Runtime != nil && s.deps.Runtime.MacOSProfile() != nil
		if !paths.Windows() && !winProfile && !macProfile {
			return body, nil
		}
		return nil, errors.New("浏览器标签状态无效")
	}
	if s.deps.Projects == nil {
		return nil, errors.New("无法读取项目列表")
	}
	authorized, err := s.deps.Projects.ProjectPaths()
	if err != nil {
		return nil, errors.New("无法读取项目列表")
	}
	byGuest := make(map[string]string, len(authorized)*2)
	var macUser string
	if s.deps.Runtime != nil && s.deps.Runtime.MacOSProfile() != nil {
		macUser = s.deps.Runtime.MacOSProfile().User
	}
	for _, hostPath := range authorized {
		if macUser != "" {
			gp := s.deps.Projects.MacOSProjectPath(macUser, hostPath)
			legacy := s.deps.Projects.MacOSLegacyProjectPath(macUser, hostPath)
			byGuest[gp] = hostPath
			byGuest[legacy] = hostPath
			byGuest[filepath.Base(gp)] = hostPath
		} else {
			byGuest[s.deps.Projects.CLIWorkspace(hostPath)] = hostPath
			byGuest[core.GuestPath(hostPath)] = hostPath
		}
	}
	if s.deps.Runtime != nil && s.deps.Runtime.WindowsProfile() != nil {
		allowed := make(map[string]bool, len(authorized))
		for _, hostPath := range authorized {
			allowed[hostPath] = true
		}
		for guestPath, hostPath := range s.deps.Projects.WindowsProjectHistory() {
			if allowed[hostPath] {
				byGuest[guestPath] = hostPath
			}
		}
	}

	changed := downloadsChanged
	for _, tab := range tabs {
		var kind, workspace string
		if json.Unmarshal(tab["kind"], &kind) != nil || kind != "editor" || json.Unmarshal(tab["workspace"], &workspace) != nil {
			continue
		}
		if hostPath, ok := byGuest[workspace]; ok && hostPath != workspace {
			tab["workspace"], _ = json.Marshal(hostPath)
			changed = true
		}
	}
	if !changed {
		return body, nil
	}
	if downloadsChanged {
		state["downloads"], _ = json.Marshal(downloads)
	}
	state["tabs"], err = json.Marshal(tabs)
	if err != nil {
		return nil, err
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

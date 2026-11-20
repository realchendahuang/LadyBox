package workbench

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/workbench/accounts"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/env"
)

func parityJSON(t *testing.T, value any) []byte {
	t.Helper()
	body, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return body
}

func parityUI(t *testing.T, s *Server, method, path string, value any, status int) []byte {
	t.Helper()
	body := ""
	if value != nil {
		body = string(parityJSON(t, value))
	}
	response := request(s, method, path, s.origin, body, true)
	if response.Code != status {
		t.Fatalf("UI %s %s: HTTP %d: %s", method, path, response.Code, response.Body.String())
	}
	return response.Body.Bytes()
}

func parityAgent(t *testing.T, s *Server, method, path string, value any, status int) []byte {
	t.Helper()
	var input io.Reader
	if value != nil {
		input = strings.NewReader(string(parityJSON(t, value)))
	}
	response, err := AgentRequest(context.Background(), s.configPath, AgentTarget{Scope: "local"}, method, path, input, "application/json", "")
	if response.HTTPStatus != status {
		t.Fatalf("Agent %s %s: HTTP %d, error %v", method, path, response.HTTPStatus, err)
	}
	if status == http.StatusOK && err != nil {
		t.Fatalf("Agent %s %s: %v", method, path, err)
	}
	if status >= 400 && err == nil {
		t.Fatalf("Agent reported success for HTTP %d", status)
	}
	return response.Data
}

func parityDecode[T any](t *testing.T, body []byte) T {
	t.Helper()
	var value T
	if err := json.Unmarshal(body, &value); err != nil {
		t.Fatalf("decode: %v: %s", err, body)
	}
	return value
}

func TestAgentParityAppearanceNestedValuesAndFavorites(t *testing.T) {
	s := agentTestController(t)
	appearance := env.DefaultAppearance()
	appearance.Mode = "dark"
	appearance.UIFontSize = 18
	appearance.Dark.Colors = map[string]string{"sidebar": "#123456", "focus": "#abcdef"}
	appearance.Dark.Terminal = map[string]string{"background": "#101010", "brightRed": "#ee1111"}
	appearance.CustomThemes = []env.SavedAppearanceTheme{{ID: "parity", Name: "Saved by UI", Light: appearance.Light, Dark: appearance.Dark}}
	parityUI(t, s, "POST", "/api/appearance", appearance, 200)
	read := parityDecode[env.Appearance](t, parityAgent(t, s, "GET", "/api/appearance", nil, 200))
	if !reflect.DeepEqual(appearance, read) {
		t.Fatalf("Agent lost nested appearance values: %+v", read)
	}
	read.CustomThemes[0].Name = "Renamed by Agent"
	read.CodeFontSize = 17
	read.Dark.Fonts.Code = "JetBrains Mono"
	data, err := AgentCall(context.Background(), s.configPath, "appearance.set", parityJSON(t, read))
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(read, parityDecode[env.Appearance](t, data)) {
		t.Fatal("Agent appearance confirmation differs")
	}
	if !reflect.DeepEqual(read, parityDecode[env.Appearance](t, parityUI(t, s, "GET", "/api/appearance", nil, 200))) {
		t.Fatal("UI cannot see saved Agent appearance")
	}
	file, err := os.ReadFile(filepath.Join(s.profile, "appearance.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(read, parityDecode[env.Appearance](t, file)) {
		t.Fatal("appearance not durable")
	}
	folders := parityDecode[core.Favorites](t, parityUI(t, s, "POST", "/api/favorites", map[string]any{"action": "save_folder", "title": "UI folder"}, 200))
	if len(folders.Folders) != 1 {
		t.Fatal("missing saved folder")
	}
	data, err = AgentCall(context.Background(), s.configPath, "favorites.change", parityJSON(t, map[string]any{"action": "save", "title": "Agent bookmark", "url": "https://example.test/path?q=one", "folder_id": folders.Folders[0].ID}))
	if err != nil {
		t.Fatal(err)
	}
	favorites := parityDecode[core.Favorites](t, data)
	if len(favorites.Items) != 1 || favorites.Items[0].FolderID != folders.Folders[0].ID {
		t.Fatal("Agent failed to use UI-created folder")
	}
	parityUI(t, s, "POST", "/api/favorites", map[string]any{"action": "save", "id": favorites.Items[0].ID, "title": "UI rename", "url": favorites.Items[0].URL, "folder_id": ""}, 200)
	favorites = parityDecode[core.Favorites](t, parityAgent(t, s, "GET", "/api/favorites", nil, 200))
	if favorites.Items[0].Title != "UI rename" || favorites.Items[0].FolderID != "" {
		t.Fatal("Agent lost latest UI bookmark metadata")
	}
	file, err = os.ReadFile(filepath.Join(s.profile, "favorites.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(favorites, parityDecode[core.Favorites](t, file)) {
		t.Fatal("favorites not durable")
	}
}

func TestAgentParityBrowserHomeFailureAndLength(t *testing.T) {
	s := agentTestController(t)
	prefs := s.envSvc.GetPreferences()
	prefs.BrowserHomeURL = "https://old.example.test/"
	prefs.ClaudeTerminalCommand = "claude --continue"
	s.envSvc.SetPreferences(prefs)
	if err := core.WritePrivate(filepath.Join(s.profile, "workbench.json"), prefs); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(filepath.Join(s.profile, "workbench.json"))
	if err != nil {
		t.Fatal(err)
	}
	s.envSvc.SetReady(true)
	guestCalls := 0
	installBrowserTransportForTest(t, s, func(r *http.Request) (*http.Response, error) {
		guestCalls++
		if r.URL.Path != "/homepage" {
			t.Fatal("unexpected guest lifecycle operation", r.URL.Path)
		}
		return nil, errors.New("simulated offline guest transport")
	})
	const replacement = "https://new.example.test/"
	parityUI(t, s, "POST", "/api/browser/preferences", map[string]any{"browser_home_url": replacement}, 400)
	_, err = AgentCall(context.Background(), s.configPath, "settings.patch", parityJSON(t, map[string]any{"patch": map[string]any{"browser_home_url": replacement}}))
	if err == nil {
		t.Fatal("Agent accepted homepage runtime failure")
	}
	if guestCalls != 2 {
		t.Fatal("both entry points must reach the live browser", guestCalls)
	}
	after, _ := os.ReadFile(filepath.Join(s.profile, "workbench.json"))
	if string(before) != string(after) || s.envSvc.GetPreferences().BrowserHomeURL != "https://old.example.test/" {
		t.Fatal("failed update changed persisted or visible homepage")
	}
	tooLong := "https://example.test/" + strings.Repeat("a", 8192)
	parityUI(t, s, "POST", "/api/browser/preferences", map[string]any{"browser_home_url": tooLong}, 400)
	parityAgent(t, s, "POST", "/api/browser/preferences", map[string]any{"browser_home_url": tooLong}, 400)
	_, err = AgentCall(context.Background(), s.configPath, "settings.patch", parityJSON(t, map[string]any{"patch": map[string]any{"browser_home_url": tooLong}}))
	if err == nil {
		t.Fatal("Agent patch bypassed homepage limit")
	}
	if guestCalls != 2 {
		t.Fatal("invalid homepage reached guest")
	}
	s.envSvc.SetReady(false)
	parityUI(t, s, "POST", "/api/browser/preferences", map[string]any{"browser_home_url": replacement}, 200)
	data, err := AgentCall(context.Background(), s.configPath, "browser.preferences.get", nil)
	if err != nil {
		t.Fatal(err)
	}
	if parityDecode[map[string]string](t, data)["browser_home_url"] != replacement {
		t.Fatal("Agent cannot read UI homepage")
	}
	const final = "https://agent.example.test/"
	_, err = AgentCall(context.Background(), s.configPath, "settings.patch", parityJSON(t, map[string]any{"patch": map[string]any{"browser_home_url": final}}))
	if err != nil {
		t.Fatal(err)
	}
	if parityDecode[map[string]string](t, parityUI(t, s, "GET", "/api/browser/preferences", nil, 200))["browser_home_url"] != final {
		t.Fatal("UI missed Agent homepage")
	}
	var saved Preferences
	body, _ := os.ReadFile(filepath.Join(s.profile, "workbench.json"))
	_ = json.Unmarshal(body, &saved)
	if saved.BrowserHomeURL != final || saved.ClaudeTerminalCommand != "claude --continue" {
		t.Fatal("homepage success discarded unrelated preferences", saved)
	}
}

func TestAgentParityClaudeSchedulingPointerValues(t *testing.T) {
	s := agentTestController(t)
	firstID, secondID := strings.Repeat("a", 24), strings.Repeat("b", 24)
	list := accounts.ClaudeAccountList{
		Accounts: []accounts.ClaudeAccount{
			{ID: firstID, Source: "default", Email: "first@example.test", Label: "First", Enabled: true, HandoffGroup: "shared"},
			{ID: secondID, Source: "default", Email: "second@example.test", Label: "Second", Enabled: true, HandoffGroup: "shared"},
		},
		Scheduling: accounts.ClaudeScheduling{Mode: "balanced", SwitchPolicy: "ask"},
	}
	if err := s.accountsSvc.SaveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}
	// UI input explicitly sets a pointer bool false and clears a pointer string.
	parityUI(t, s, "POST", "/api/claude-accounts", map[string]any{"action": "update", "id": firstID, "enabled": false, "handoff_group": ""}, 200)
	data, err := AgentCall(context.Background(), s.configPath, "claude-accounts.get", nil)
	if err != nil {
		t.Fatal(err)
	}
	view := parityDecode[accounts.ClaudePanel](t, data)
	if view.Accounts[0].Enabled || view.Accounts[0].HandoffGroup != "" {
		t.Fatal("Agent lost explicit false/empty UI fields")
	}
	_, err = AgentCall(context.Background(), s.configPath, "claude-accounts.change", parityJSON(t, map[string]any{"action": "update", "id": firstID, "enabled": true, "handoff_group": "from-agent"}))
	if err != nil {
		t.Fatal(err)
	}
	view = parityDecode[accounts.ClaudePanel](t, parityUI(t, s, "GET", "/api/claude-accounts", nil, 200))
	if !view.Accounts[0].Enabled || view.Accounts[0].HandoffGroup != "from-agent" {
		t.Fatal("UI missed Agent pointer-field update")
	}
	_, err = AgentCall(context.Background(), s.configPath, "claude-accounts.change", parityJSON(t, map[string]any{"action": "scheduling", "scheduling": map[string]any{"mode": "sequential", "switch_policy": "wait"}, "order": []string{secondID, firstID}}))
	if err != nil {
		t.Fatal(err)
	}
	view = parityDecode[accounts.ClaudePanel](t, parityUI(t, s, "GET", "/api/claude-accounts", nil, 200))
	if view.Scheduling.Mode != "sequential" || view.Scheduling.SwitchPolicy != "wait" || view.Accounts[0].ID != secondID {
		t.Fatal("UI lost nested scheduling or order", view)
	}
	rawStored, err := os.ReadFile(filepath.Join(s.profile, "claude-accounts.json"))
	if err != nil {
		t.Fatal(err)
	}
	var stored accounts.ClaudeAccountList
	if err := json.Unmarshal(rawStored, &stored); err != nil {
		t.Fatal(err)
	}
	if stored.Scheduling != view.Scheduling || stored.Accounts[0].ID != secondID {
		t.Fatal("scheduling/order success was not durable")
	}
	for _, input := range []map[string]any{
		{"action": "update", "id": firstID, "enabled": "false"},
		{"action": "scheduling", "scheduling": map[string]any{"mode": "sequential", "switch_policy": "wait", "unknown": true}},
	} {
		body, _ := os.ReadFile(filepath.Join(s.profile, "claude-accounts.json"))
		if _, err := AgentCall(context.Background(), s.configPath, "claude-accounts.change", parityJSON(t, input)); err == nil {
			t.Fatal("Agent accepted invalid nested/pointer value", input)
		}
		parityUI(t, s, "POST", "/api/claude-accounts", input, 400)
		after, _ := os.ReadFile(filepath.Join(s.profile, "claude-accounts.json"))
		if string(body) != string(after) {
			t.Fatal("invalid scheduling write changed saved registry")
		}
	}
}

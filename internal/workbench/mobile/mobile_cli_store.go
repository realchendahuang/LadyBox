package mobile

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const (
	mobilePromptLimit  = 32 << 10
	mobileReplyLimit   = 128 << 10
	mobileHistoryLimit = 448 << 10
)

type mobileDecision struct {
	ctx   context.Context
	reply chan bool
}

type mobileRun struct {
	record       *core.MobileRecord
	cancel       context.CancelFunc
	done         chan struct{}
	approvalGate chan struct{}
	pending      *mobileDecision
}

type mobileCLIStore struct {
	mu         sync.Mutex
	active     map[string]*mobileRun
	catalog    map[string]core.MobileSummary
	running    map[string]bool // Fresh guest process observation, never restored from disk.
	desktop    map[string]bool // Claude Desktop ownership from the same live observation.
	generation string
}

func (m *mobileCLIStore) epochLocked() string {
	if m.generation == "" {
		m.generation = uuid.NewString()
	}
	return m.generation
}

// MobileRecordPath returns the private file path for mobile conversation record id under profile.
func MobileRecordPath(profile, id string) string { return mobileRecordPath(profile, id) }

func mobileRecordPath(profile, id string) string {
	return filepath.Join(profile, "mobile-cli-sessions", id+".json")
}

func touchMobileRecord(record *core.MobileRecord) {
	record.Revision++
	record.UpdatedAt = time.Now().UTC()
}

func mobileRecordSummary(record *core.MobileRecord) core.MobileSummary {
	view := record.MobileSummary
	view.AccountID = record.Account.ID
	return view
}

func snapshotMobileRecord(record *core.MobileRecord) core.MobileSession {
	view := record.MobileSession
	view.AccountID = record.Account.ID
	if sw := record.Switch; sw != nil {
		view.AccountSwitch = &core.ClaudeSwitchView{
			ID:          sw.ID,
			Phase:       sw.Phase,
			TargetLabel: sw.TargetLabel,
			Error:       sw.Error,
			Warning:     sw.Warning,
		}
	}
	if !record.Terminal {
		view.Active = mobileRecordTurnActive(record)
	}
	view.MediaWorkingDir = record.GuestWorkspace
	view.TerminalAvailable = record.Terminal
	view.DesktopTerminalID = record.TerminalID
	if record.CustomTitle != "" {
		view.Title = record.CustomTitle
	}
	view.Turns = append([]core.MobileTurn{}, record.Turns...)
	return view
}

func mobileRecordTurnActive(record *core.MobileRecord) bool {
	if len(record.Turns) == 0 {
		return false
	}
	status := record.Turns[len(record.Turns)-1].Status
	return status == "running" || status == "stopping" || status == "queued"
}

// record loads or retrieves the in-flight conversation record. Caller holds m.mu.
// The durable running marker prevents a restarted service from replaying an accepted turn.
func (m *mobileCLIStore) record(profile, id string) (*core.MobileRecord, error) {
	if !core.ValidMobileID(id) {
		return nil, os.ErrNotExist
	}
	if run := m.active[id]; run != nil {
		if run.cancel == nil && core.WritePrivate(mobileRecordPath(profile, id), run.record) == nil {
			delete(m.active, id)
		}
		return run.record, nil
	}
	path := mobileRecordPath(profile, id)
	if err := host.CheckPrivateFile(path); err != nil {
		return nil, err
	}
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	if info.Size() > 4<<20 {
		return nil, errors.New("CLI 会话记录过大")
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var record core.MobileRecord
	if json.Unmarshal(b, &record) != nil || record.ID != id || !core.ValidCLIUUID(record.CLIID) || record.Workspace == "" || record.Turns == nil {
		return nil, errors.New("CLI 会话记录无效，请从备份恢复")
	}
	// Older "delete" actions only hid the row and kept the CLI transcript.
	if record.Deleted && !record.Purged {
		record.Deleted, record.Archived = false, true
		if err := core.WritePrivate(path, &record); err != nil {
			return nil, err
		}
	}
	record.Generation = m.epochLocked()
	if n := len(record.Turns); n > 0 && !record.Terminal {
		turn := &record.Turns[n-1]
		if turn.Status == "running" || turn.Status == "stopping" {
			turn.Status, turn.Error = "interrupted", "主机服务重新启动。请检查本轮结果后再发送消息。"
			touchMobileRecord(&record)
			if err := core.WritePrivate(path, &record); err != nil {
				return nil, err
			}
		}
	}
	return &record, nil
}

func (m *mobileCLIStore) summaries(profile string, granted map[string]bool, archived bool) ([]core.MobileSummary, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	list := []core.MobileSummary{}
	if m.catalog == nil {
		entries, err := os.ReadDir(filepath.Join(profile, "mobile-cli-sessions"))
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
		catalog := make(map[string]core.MobileSummary, len(entries))
		for _, entry := range entries {
			id, ok := strings.CutSuffix(entry.Name(), ".json")
			if !ok || !core.ValidMobileID(id) {
				continue
			}
			record, err := m.record(profile, id)
			if err != nil {
				return nil, err
			}
			catalog[id] = mobileRecordSummary(record)
		}
		m.catalog = catalog
	}
	for id, summary := range m.catalog {
		if run := m.active[id]; run != nil {
			summary = mobileRecordSummary(run.record)
			summary.Active = mobileRecordTurnActive(run.record)
		}
		summary.Running = m.running[id]
		summary.ClaudeDesktop = summary.Running && m.desktop[id]
		if granted[summary.Workspace] && !summary.Deleted && summary.Archived == archived {
			if summary.CustomTitle != "" {
				summary.Title = summary.CustomTitle
			}
			list = append(list, summary)
		}
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].Pinned != list[j].Pinned {
			return list[i].Pinned
		}
		return list[i].UpdatedAt.After(list[j].UpdatedAt)
	})
	return list, nil
}

func (m *mobileCLIStore) create(profile, workspace, id string) (core.MobileSession, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	record, err := m.record(profile, id)
	if err == nil {
		if record.Deleted || record.Archived {
			return core.MobileSession{}, errors.New("此会话已归档或删除，请从已归档会话恢复或新建会话")
		}
		if record.Workspace != workspace {
			return core.MobileSession{}, errors.New("创建请求已用于其他项目")
		}
		return snapshotMobileRecord(record), nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return core.MobileSession{}, err
	}
	record = &core.MobileRecord{
		MobileSession: core.MobileSession{
			MobileSummary: core.MobileSummary{ID: id, Workspace: workspace, Title: "新会话"},
			Turns:         []core.MobileTurn{},
		},
		CLIID: uuid.NewString(),
	}
	record.Generation = m.epochLocked()
	touchMobileRecord(record)
	err = core.WritePrivate(mobileRecordPath(profile, id), record)
	if err == nil && m.catalog != nil {
		m.catalog[id] = mobileRecordSummary(record)
	}
	return snapshotMobileRecord(record), err
}

func mobileTrim(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	for limit > 0 && !utf8.RuneStart(text[limit]) {
		limit--
	}
	return text[:limit]
}

func (m *mobileCLIStore) hasActiveTurns() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, run := range m.active {
		if run.cancel != nil {
			return true
		}
	}
	return false
}

func (m *mobileCLIStore) hasActiveAccountTurn(accountID string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, run := range m.active {
		if run.cancel != nil && run.record.Account.ID == accountID {
			return true
		}
	}
	return false
}

func (m *mobileCLIStore) activeAccounts() map[string]int {
	m.mu.Lock()
	defer m.mu.Unlock()
	count := map[string]int{}
	for _, run := range m.active {
		if run.cancel != nil {
			count[run.record.Account.ID]++
		}
	}
	return count
}

func (m *mobileCLIStore) stopAll() {
	m.mu.Lock()
	done := make([]chan struct{}, 0, len(m.active))
	for _, run := range m.active {
		if run.cancel != nil {
			run.cancel()
			if run.done != nil {
				done = append(done, run.done)
			}
		}
	}
	m.mu.Unlock()
	for _, ch := range done {
		<-ch
	}
}

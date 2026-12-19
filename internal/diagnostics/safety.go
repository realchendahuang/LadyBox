package diagnostics

import (
	"encoding/json"
	"io"
	"os"
	"path/filepath"
)

type safetyAccountExitEvidence struct {
	AccountID   string `json:"account_id"`
	ExitClass   string `json:"exit_class,omitempty"`
	CountryCode string `json:"country_code,omitempty"`
	State       string `json:"state,omitempty"`
	Revoked     bool   `json:"revoked,omitempty"`
	Reason      string `json:"reason,omitempty"`
	CheckedAt   string `json:"checked_at,omitempty"`
}

// Exclude run identities, configuration hashes and future private fields.
type safetyEvidence struct {
	Policy           string                      `json:"policy"`
	CreatedAt        string                      `json:"created_at"`
	GuestClockSkewMs *int64                      `json:"guest_clock_skew_ms,omitempty"`
	AccountExits     []safetyAccountExitEvidence `json:"account_exits,omitempty"`
	Checks           []struct {
		ID        string `json:"id"`
		Title     string `json:"title"`
		State     string `json:"state"`
		Critical  bool   `json:"critical"`
		Evidence  string `json:"evidence"`
		Remedy    string `json:"remedy,omitempty"`
		CheckedAt string `json:"checked_at"`
	} `json:"checks"`
}

func (s *Store) safetySnapshot() ([]byte, string) {
	f, err := privateFile(filepath.Join(filepath.Dir(s.dir), "last-safety-report.json"), os.O_RDONLY)
	if os.IsNotExist(err) {
		return nil, "no saved report"
	}
	if err != nil {
		return nil, "saved report unavailable"
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, (128<<10)+1))
	var report safetyEvidence
	if err != nil || len(data) > 128<<10 || json.Unmarshal(data, &report) != nil || report.CreatedAt == "" || len(report.Checks) == 0 {
		return nil, "saved report invalid or oversized"
	}
	report.Policy, report.CreatedAt = Redact(report.Policy), Redact(report.CreatedAt)
	for i := range report.AccountExits {
		ae := &report.AccountExits[i]
		ae.AccountID = Redact(ae.AccountID)
		ae.ExitClass = Redact(ae.ExitClass)
		ae.CountryCode = Redact(ae.CountryCode)
		ae.State = Redact(ae.State)
		ae.Reason = Redact(ae.Reason)
		ae.CheckedAt = Redact(ae.CheckedAt)
	}
	for i := range report.Checks {
		c := &report.Checks[i]
		c.ID, c.Title, c.State = Redact(c.ID), Redact(c.Title), Redact(c.State)
		c.Evidence, c.Remedy, c.CheckedAt = Redact(c.Evidence), Redact(c.Remedy), Redact(c.CheckedAt)
	}
	data, _ = json.MarshalIndent(report, "", "  ")
	return data, "saved report; compare created_at with incident time"
}

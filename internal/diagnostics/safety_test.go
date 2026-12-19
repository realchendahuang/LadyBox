package diagnostics

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestExportSafetyEvidenceRedactsAndExcludesPrivateFields(t *testing.T) {
	profile := t.TempDir()
	report := `{"policy":"cage-safety/2","created_at":"2026-11-07T04:00:00Z","configuration":"private-config-hash","run_id":"private-run-id","future_secret":"never-export","checks":[{"id":"guest_settings","title":"系统时区与语言","state":"failed","critical":true,"evidence":"locale invalid token=sample-private-token /home/alice/private 203.0.113.8","remedy":"重新应用设置","checked_at":"2026-11-07T04:00:01Z"}]}`
	if err := os.WriteFile(filepath.Join(profile, "last-safety-report.json"), []byte(report), 0600); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := New(profile).Export(&out, "test", nil, "offline"); err != nil {
		t.Fatal(err)
	}
	z, err := zip.NewReader(bytes.NewReader(out.Bytes()), int64(out.Len()))
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, f := range z.File {
		if f.Name != "safety/latest-report.json" {
			continue
		}
		found = true
		r, _ := f.Open()
		data, _ := io.ReadAll(r)
		r.Close()
		var value safetyEvidence
		if json.Unmarshal(data, &value) != nil || len(value.Checks) != 1 || value.Checks[0].State != "failed" || !strings.Contains(value.Checks[0].Evidence, "locale invalid") {
			t.Fatalf("evidence lost or JSON damaged: %s", data)
		}
		for _, secret := range []string{"private-config-hash", "private-run-id", "never-export", "sample-private-token", "alice", "203.0.113.8"} {
			if bytes.Contains(data, []byte(secret)) {
				t.Fatalf("export leaked %s", secret)
			}
		}
	}
	if !found {
		t.Fatal("offline export omitted saved safety report")
	}
	if err := os.WriteFile(filepath.Join(profile, "last-safety-report.json"), []byte("broken"), 0600); err != nil {
		t.Fatal(err)
	}
	out.Reset()
	if err := New(profile).Export(&out, "test", nil, "offline"); err != nil {
		t.Fatal("invalid report blocked host logs", err)
	}
}

func TestExportSafetyEvidenceRedactsClockSkewAndAccountExitHealth(t *testing.T) {
	profile := t.TempDir()
	report := `{
		"policy":"cage-safety/2",
		"created_at":"2026-11-07T04:00:00Z",
		"guest_clock_skew_ms":3450,
		"account_exits":[
			{
				"account_id":"acct-1",
				"exit_class":"residential",
				"country_code":"US",
				"state":"failed",
				"revoked":true,
				"reason":"exit drifted to 203.0.113.99 token=sk-ant-secret /Users/bob/private",
				"checked_at":"2026-11-07T04:00:02Z"
			}
		],
		"checks":[
			{"id":"guest_clock","title":"客机时钟","state":"failed","critical":true,"evidence":"skew 3450ms","checked_at":"2026-11-07T04:00:01Z"}
		]
	}`
	if err := os.WriteFile(filepath.Join(profile, "last-safety-report.json"), []byte(report), 0o600); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := New(profile).Export(&out, "test", nil, "offline"); err != nil {
		t.Fatal(err)
	}
	z, err := zip.NewReader(bytes.NewReader(out.Bytes()), int64(out.Len()))
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range z.File {
		if f.Name != "safety/latest-report.json" {
			continue
		}
		r, _ := f.Open()
		data, _ := io.ReadAll(r)
		r.Close()
		var value safetyEvidence
		if err := json.Unmarshal(data, &value); err != nil {
			t.Fatalf("unmarshal exported safety report: %v\n%s", err, data)
		}
		if value.GuestClockSkewMs == nil || *value.GuestClockSkewMs != 3450 {
			t.Fatalf("expected guest_clock_skew_ms=3450, got %+v", value.GuestClockSkewMs)
		}
		if len(value.AccountExits) != 1 || value.AccountExits[0].AccountID != "acct-1" || !value.AccountExits[0].Revoked {
			t.Fatalf("unexpected account_exits: %+v", value.AccountExits)
		}
		for _, secret := range []string{"203.0.113.99", "sk-ant-secret", "bob"} {
			if bytes.Contains(data, []byte(secret)) {
				t.Fatalf("account_exits leaked secret %q in %s", secret, data)
			}
		}
		return
	}
	t.Fatal("safety/latest-report.json missing from export")
}

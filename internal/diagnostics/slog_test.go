package diagnostics

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"os"
	"strings"
	"testing"
)

type secretStringer struct {
	val string
}

func (s secretStringer) String() string { return s.val }

type dynamicValuer struct {
	val string
}

func (d dynamicValuer) LogValue() slog.Value { return slog.StringValue(d.val) }

func TestSlogLoggerRedactsAndRecordsEvents(t *testing.T) {
	store := New(t.TempDir())
	logger := NewSlogLogger(store, &slog.HandlerOptions{
		Level:     slog.LevelDebug,
		AddSource: true,
	}).With("source", "workbench", "method", "POST")

	logger.Debug("debug trace", "attempt", 1)
	logger.Info("request ok", "path", "/Users/alice/private/file.txt", "cached", false)
	logger.Warn("auth header warning",
		"Authorization", "Bearer super-secret-bearer",
		"x-api-key", "sk-secretkey123456",
		"cookie", "session=cookie-secret",
		"client_secret", "client-secret-value",
		"password", "hunter2",
		"token", "tok-abc-123",
	)
	logger.Error("upstream failed",
		"url", "https://user:pass@secret.example.com/sub?token=url-secret",
		"err", errors.New("dial 203.0.113.8: token=err-secret user@example.com"),
		"stringer", secretStringer{val: "198.51.100.4:8080"},
		"valuer", dynamicValuer{val: "password=valuer-secret"},
		slog.Group("nested",
			slog.String("refresh-token", "refresh-secret"),
			slog.String("note", "safe-note"),
		),
		slog.Group("empty_group"),
	)

	events := readEvents(t, store)
	if len(events) != 4 {
		t.Fatalf("got %d events, want 4: %+v", len(events), events)
	}
	wantLevels := []string{"debug", "info", "warn", "error"}
	for i, ev := range events {
		if ev.Level != wantLevels[i] {
			t.Fatalf("event %d level = %q, want %q", i, ev.Level, wantLevels[i])
		}
		if ev.Source != "workbench" {
			t.Fatalf("event %d source = %q, want workbench", i, ev.Source)
		}
	}
	if !strings.Contains(events[1].Message, "method=POST") {
		t.Fatalf("safe attribute was altered or lost: %q", events[1].Message)
	}
	if !strings.Contains(events[1].Message, "cached=false") {
		t.Fatalf("boolean flag unexpectedly redacted: %q", events[1].Message)
	}
	if !strings.Contains(events[3].Message, "nested/note=safe-note") {
		t.Fatalf("nested safe attribute missing: %q", events[3].Message)
	}
	if strings.Contains(events[3].Message, "empty_group") {
		t.Fatalf("empty group should be omitted: %q", events[3].Message)
	}

	var all string
	for _, ev := range events {
		all += ev.Message + "\n"
	}
	for _, leaked := range []string{
		"alice",
		"super-secret-bearer",
		"sk-secretkey123456",
		"cookie-secret",
		"client-secret-value",
		"hunter2",
		"tok-abc-123",
		"secret.example.com",
		"url-secret",
		"203.0.113.8",
		"err-secret",
		"user@example.com",
		"198.51.100.4",
		"valuer-secret",
		"refresh-secret",
	} {
		if strings.Contains(all, leaked) {
			t.Errorf("slog output leaked %q:\n%s", leaked, all)
		}
	}
	if wd, err := os.Getwd(); err == nil && strings.Contains(all, wd) {
		t.Errorf("AddSource leaked working directory %q:\n%s", wd, all)
	}

	var bundle bytes.Buffer
	if err := store.Export(&bundle, "test", nil, "offline"); err != nil {
		t.Fatalf("Export failed: %v", err)
	}
	archive, err := zip.NewReader(bytes.NewReader(bundle.Bytes()), int64(bundle.Len()))
	if err != nil {
		t.Fatal(err)
	}
	var exported string
	for _, f := range archive.File {
		rc, _ := f.Open()
		b, _ := io.ReadAll(rc)
		rc.Close()
		exported += string(b)
	}
	if !strings.Contains(exported, "nested/note=safe-note") {
		t.Fatalf("exported archive missing slog event: %s", exported)
	}
}

func TestSlogHandlerLevelAndDefaultFallback(t *testing.T) {
	prev := Default()
	SetDefault(nil)
	t.Cleanup(func() { SetDefault(prev) })

	// Nil store with nil Default must safely no-op.
	logger := NewSlogLogger(nil, nil).WithGroup("svc")
	logger.Info("ignored when no default store")

	store := New(t.TempDir())
	SetDefault(store)
	logger.Debug("filtered below info")
	logger.Warn("captured after SetDefault", "credentials", "top-secret")

	events := readEvents(t, store)
	if len(events) != 1 {
		t.Fatalf("got %d events, want 1: %+v", len(events), events)
	}
	if events[0].Level != "warn" || !strings.Contains(events[0].Message, "svc/credentials=[redacted]") {
		t.Fatalf("unexpected event: %+v", events[0])
	}
}

func TestRedactAttrWithStdlibJSONHandlerAndCustomReplaceAttr(t *testing.T) {
	var buf bytes.Buffer
	h := slog.NewJSONHandler(&buf, &slog.HandlerOptions{
		ReplaceAttr: RedactAttr,
	})
	l := slog.New(h)
	l.Info("token=inline-secret",
		"http.method", "GET",
		"has_password", false,
		"password", "p@ss",
		"err", errors.New("connect https://priv.example/api?token=abc"),
	)
	out := buf.String()
	if !strings.Contains(out, `"http.method":"GET"`) || !strings.Contains(out, `"has_password":false`) {
		t.Errorf("JSON handler modified safe keys/bools: %s", out)
	}
	for _, secret := range []string{"inline-secret", "p@ss", "priv.example", "abc"} {
		if strings.Contains(out, secret) {
			t.Errorf("JSON handler leaked %q: %s", secret, out)
		}
	}

	store := New(t.TempDir())
	ch := NewSlogHandler(store, &slog.HandlerOptions{
		ReplaceAttr: func(_ []string, a slog.Attr) slog.Attr {
			if a.Key == "drop_me" {
				return slog.Attr{}
			}
			if a.Key == "renamed" {
				return slog.String("password", "user-injected-secret")
			}
			return a
		},
	}).WithSource("proxy")
	if !ch.Enabled(context.Background(), slog.LevelInfo) {
		t.Fatal("expected info level enabled")
	}
	slog.New(ch).Info("checked", "drop_me", "yes", "renamed", "raw")

	events := readEvents(t, store)
	if len(events) != 1 {
		t.Fatalf("got %d events, want 1", len(events))
	}
	if events[0].Source != "proxy" {
		t.Fatalf("source = %q, want proxy", events[0].Source)
	}
	if strings.Contains(events[0].Message, "drop_me") || strings.Contains(events[0].Message, "user-injected-secret") {
		t.Fatalf("custom ReplaceAttr bypassed drop/redaction: %q", events[0].Message)
	}
	if !strings.Contains(events[0].Message, "password=[redacted]") {
		t.Fatalf("renamed sensitive key was not redacted: %q", events[0].Message)
	}
}

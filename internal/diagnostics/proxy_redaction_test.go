package diagnostics

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const proxyFailure = `time="2026-11-14T10:20:30+08:00" level=warning msg="[TCP] dial CAGE (match Match/) 192.0.2.8:63839 --> api.github.com:443 error: static.example-provider.io:1337 connect error: dns resolve failed: context deadline exceeded"`

func TestRedactProxyAddresses(t *testing.T) {
	for _, tc := range []struct{ input, want string }{
		{"static.example-provider.io:1337 api.github.com", "[host] [host]"},
		{"STATIC.EXAMPLE-PROVIDER.IO:1337 xn--bcher-kva.example.", "[host] [host]"},
		{"edge.xn--p1ai:443 _gateway.example:1337", "[host] [host]"},
		{"192.0.2.8:63839", "[ip]"},
		{"[ip]:63839 --> static.example-provider.io:1337", "[ip] --> [host]"},
		{"[2001:db8::1]:443 [fe80::1%en0]:53", "[ip] [ip]"},
		{"2001:db8:1234:5678:90ab:cdef:1234:5678 2001:db8::1 ::1 ::", "[ip] [ip] [ip] [ip]"},
		{"[::ffff:192.0.2.8]:443 ::ffff:192.0.2.8", "[ip] [ip]"},
		{"proxy 0123456789abcdef01234567 uuid=12345678-1234-1234-1234-123456789abc", "proxy [redacted id] uuid=[redacted id]"},
		{"https://sub.example-provider.io/sub?token=private-subscription token=private-token", "[url] token=[redacted]"},
		{"Could not connect to 10.0.2.2:7890 (10.0.2.2). - connect (110: Connection timed out)", "Could not connect to [ip] ([ip]). - connect (110: Connection timed out)"},
		{"Err:1 https://deb.debian.org/debian trixie InRelease", "Err:1 [url] trixie InRelease"},
		{"E: Unable to locate package ripgrep", "E: Unable to locate package ripgrep"},
		{"2026-11-14T10:20:30+08:00 v0.1.7 HTTP 502 dns resolve failed: context deadline exceeded", "2026-11-14T10:20:30+08:00 v0.1.7 HTTP 502 dns resolve failed: context deadline exceeded"},
		{"private-key: supersecretwgkey psk=mypskvalue short-id: 1a2b3c4d", "private-key: [redacted] psk=[redacted] short-id: [redacted]"},
		{"failed reading config.json in main.go: os.ErrNotExist", "failed reading config.json in main.go: os.ErrNotExist"},
		{"context.DeadlineExceeded while opening settings.yaml", "context.DeadlineExceeded while opening settings.yaml"},
		{"Proxy.Corp.Com Example.Com sub.domain.json myproxy.app provider.sh vendor.so node.rs site.md host.py", "[host] [host] [host] [host] [host] [host] [host] [host] [host]"},
		{"2026-11-29T08:00:00Z warn cookie: sessionKey=abc; cf_clearance=xyz; _cfuvid=123", "2026-11-29T08:00:00Z warn cookie: [redacted]"},
		{`2026-11-29T08:00:00Z Authorization: Digest username="alice", response="deadbeef"`, "2026-11-29T08:00:00Z Authorization: [redacted]"},
		{`{"cookie":"a=1; b=2","ok":true}`, `{"cookie":[redacted],"ok":true}`},
		{"open /Users/alice/secret/file.txt failed with permission denied", "open [home path] failed with permission denied"},
		{"open /Users/alice/My Drive/Secret Project/key.pem failed with permission denied", "open [home path] failed with permission denied"},
		{`open "/Users/alice/My Project/secret file.txt": denied`, `open "[home path]": denied`},
		{`C:\Users\John Doe\My Docs\secret.pem failed with error`, "[home path] failed with error"},
		{"  password: my secret passphrase with spaces", "  password: [redacted]"},
		{"exit ASN AS14061 and AS13335", "exit ASN [asn] and [asn]"},
		{`{"oauth": true, "max_token": 4096}`, `{"oauth": true, "max_token": 4096}`},
		{"max_token=4096 has_password=false token_count=42", "max_token=4096 has_password=false token_count=42"},
		{`{"auth":"secret-val","token":"tok-val","oauth":true}`, `{"auth":[redacted],"token":[redacted],"oauth":true}`},
		{"token=secret1,password=secret2;auth_token=secret3", "token=[redacted],password=[redacted];auth_token=[redacted]"},
		{`LC_ALL 不一致（期望 "en_US.UTF-8"，实际 ""）`, `LC_ALL 不一致（期望 "en_US.UTF-8"，实际 ""）`},
		{"locales zh_CN.UTF-8 ja_JP.UTF-8 fil_PH.UTF-8 C.UTF-8 POSIX.UTF-8 proxy.utf secret-node.utf", "locales zh_CN.UTF-8 ja_JP.UTF-8 fil_PH.UTF-8 C.UTF-8 POSIX.UTF-8 [host] [host]"},
		{"GET /callback?code=oauth-secret-code-123&state=pkce-state-456", "GET /callback?code=[redacted]&state=[redacted]"},
		{"sessionKey=claude-web-session-secret cf_clearance=cf-clearance-tok", "sessionKey=[redacted] cf_clearance=[redacted]"},
	} {
		t.Run(tc.input, func(t *testing.T) {
			got := Redact(tc.input)
			if got != tc.want {
				t.Fatalf("got %q, want %q", got, tc.want)
			}
			if Redact(got) != got {
				t.Fatal("repeated redaction changed the output")
			}
		})
	}
}

func assertProxyFailureRedacted(t *testing.T, text string) {
	t.Helper()
	for _, secret := range []string{"192.0.2.8", "63839", "api.github.com", "static.example-provider.io", "1337"} {
		if strings.Contains(text, secret) {
			t.Errorf("leaked %q: %s", secret, text)
		}
	}
	for _, evidence := range []string{"2026-11-14T10:20:30+08:00", "warning", "[TCP]", "dns resolve failed: context deadline exceeded"} {
		if !strings.Contains(text, evidence) {
			t.Errorf("lost diagnostic evidence %q: %s", evidence, text)
		}
	}
}

func TestProxyStreamsRedactBeforeStorageAndSink(t *testing.T) {
	for _, source := range []string{"proxy", "proxy-validation"} {
		t.Run(source, func(t *testing.T) {
			store := New(t.TempDir())
			var sink strings.Builder
			stream := NewStream(store, source, "error", func(line string) { sink.WriteString(line) })
			// Producers can split hostnames and credentials between writes.
			for _, b := range []byte(proxyFailure + "\n") {
				if _, err := stream.Write([]byte{b}); err != nil {
					t.Fatal(err)
				}
			}
			if err := stream.Close(); err != nil {
				t.Fatal(err)
			}
			assertProxyFailureRedacted(t, sink.String())
			events := readEvents(t, store)
			if len(events) != 1 || events[0].Source != source || events[0].Level != "warn" {
				t.Fatalf("unexpected records: %+v", events)
			}
			assertProxyFailureRedacted(t, events[0].Message)
		})
	}
}

func TestStreamConsumerKeepsStoredRecordsRedacted(t *testing.T) {
	store := New(t.TempDir())
	var sink, consumed strings.Builder
	stream := NewStreamWithConsumer(store, "task/setup", "info", func(line string) { sink.WriteString(line) }, func(line string) bool {
		consumed.WriteString(line)
		return true
	})
	if _, err := stream.Write([]byte(proxyFailure + "\n")); err != nil {
		t.Fatal(err)
	}
	if err := stream.Close(); err != nil {
		t.Fatal(err)
	}
	if consumed.String() != proxyFailure || sink.Len() != 0 {
		t.Fatal("internal consumer did not receive the original complete line or failed to suppress display")
	}
	events := readEvents(t, store)
	if len(events) != 1 {
		t.Fatalf("consumed line was lost from diagnostic storage: %+v", events)
	}
	assertProxyFailureRedacted(t, events[0].Message)
}

func TestExportRedactsLegacyProxyMessages(t *testing.T) {
	store := New(t.TempDir())
	if err := store.Clean(); err != nil {
		t.Fatal(err)
	}
	var legacy bytes.Buffer
	for _, source := range []string{"proxy", "proxy-validation"} {
		message := strings.Replace(proxyFailure, "192.0.2.8", "[ip]", 1)
		if err := json.NewEncoder(&legacy).Encode(Event{Time: time.Now().UTC().Format(time.RFC3339Nano), Level: "warn", Source: source, Message: message}); err != nil {
			t.Fatal(err)
		}
	}
	// Simulate a log retained from a version with incomplete redaction.
	if err := os.WriteFile(filepath.Join(store.dir, "events.jsonl"), legacy.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	var bundle bytes.Buffer
	if err := store.Export(&bundle, "test", []byte(proxyFailure), "collected"); err != nil {
		t.Fatal(err)
	}
	archive, err := zip.NewReader(bytes.NewReader(bundle.Bytes()), int64(bundle.Len()))
	if err != nil {
		t.Fatal(err)
	}
	checked := 0
	for _, file := range archive.File {
		if file.Name != "logs/events.jsonl" && file.Name != "guest/services.log" {
			continue
		}
		r, err := file.Open()
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(r)
		r.Close()
		if err != nil {
			t.Fatal(err)
		}
		assertProxyFailureRedacted(t, string(data))
		checked++
	}
	if checked != 2 {
		t.Fatal("export omitted diagnostic logs")
	}
}

func TestGuestRunnerRedactsProxyAddresses(t *testing.T) {
	if _, err := exec.LookPath("uv"); err != nil {
		t.Skip("uv unavailable")
	}
	t.Setenv("UV_CACHE_DIR", t.TempDir())
	script := filepath.Join(t.TempDir(), "runner.py")
	if err := os.WriteFile(script, []byte(GuestRunner()), 0600); err != nil {
		t.Fatal(err)
	}
	input := proxyFailure + "\n[::ffff:192.0.2.8]:443 fe80::1%en0 0123456789abcdef01234567 token=private-token\nProxy.Corp.Com myproxy.app provider.sh config.json os.ErrNotExist\n2026-11-29T08:00:00Z cookie: a=1; b=2\n" + `{"oauth": true, "max_token": 4096, "auth": "secret"}` + "\nopen /Users/alice/My Drive/Secret Project/key.pem failed"
	cmd := exec.Command("uv", "run", "--no-project", "python", script, "/bin/sh", "-c", `printf '%s\n' "$1"`, "sh", input)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("guest runner failed: %s: %v", stderr.String(), err)
	}
	assertProxyFailureRedacted(t, string(out))
	if want := Redact(input) + "\n"; string(out) != want {
		t.Fatalf("host and guest redaction differ: got %q, want %q", out, want)
	}
}

func TestGuestRunnerDeterministic(t *testing.T) {
	first := GuestRunner()
	for i := 0; i < 16; i++ {
		if got := GuestRunner(); got != first {
			t.Fatalf("GuestRunner output is non-deterministic on iteration %d", i)
		}
	}
}

func TestStreamPrivateKeyRecoveryOnTimestampAndLineLimit(t *testing.T) {
	s := New(t.TempDir())
	w := s.Stream("proxy", "info")
	// 1. Unterminated BEGIN followed by a timestamped log line recovers immediately.
	_, _ = w.Write([]byte("-----BEGIN PRIVATE KEY-----\nsecret-line-1\n2026-11-29T08:00:00Z recovered-after-timestamp\n"))
	// 2. Unterminated BEGIN followed by >maxPrivateKeyLines non-timestamped lines recovers after the cap.
	var burst strings.Builder
	burst.WriteString("-----BEGIN PRIVATE KEY-----\n")
	for i := 0; i < maxPrivateKeyLines+2; i++ {
		burst.WriteString("payload-line\n")
	}
	burst.WriteString("recovered-after-cap\n")
	_, _ = w.Write([]byte(burst.String()))
	_ = w.Close()

	var messages []string
	for _, e := range readEvents(t, s) {
		messages = append(messages, e.Message)
	}
	joined := strings.Join(messages, "\n")
	if strings.Contains(joined, "secret-line-1") {
		t.Fatalf("private key payload leaked: %s", joined)
	}
	if !strings.Contains(joined, "recovered-after-timestamp") {
		t.Fatalf("stream did not recover on timestamped log line: %s", joined)
	}
	if !strings.Contains(joined, "recovered-after-cap") {
		t.Fatalf("stream did not recover after maxPrivateKeyLines cap: %s", joined)
	}
}

func TestRedactJSONPreservesNumericMetricsAndRedactsSecrets(t *testing.T) {
	input := `{
  "oauth": true,
  "has_password": false,
  "token_count": 42,
  "max_tokens": 8192,
  "providers_with_secret_count": 3,
  "token_latency_ms": 12.5,
  "password": 123456,
  "token": 987654,
  "otp_token": 654321,
  "custom_api_key": 111222,
  "string_token_count": "leaked-string-secret",
  "api_key": "sk-secretkey12345678",
  "sessionKey": "claude-session-cookie-val",
  "cf_clearance": "cf-clearance-val",
  "note": "{\"oauth\": true, \"max_token\": 4096, \"auth\": \"inline-secret\"}"
}`
	out := RedactJSON([]byte(input))
	var parsed map[string]any
	if err := json.Unmarshal(out, &parsed); err != nil {
		t.Fatalf("RedactJSON produced invalid JSON: %v\n%s", err, out)
	}
	if parsed["oauth"] != true || parsed["has_password"] != false {
		t.Fatalf("boolean fields altered: %+v", parsed)
	}
	if parsed["token_count"] != float64(42) || parsed["max_tokens"] != float64(8192) || parsed["providers_with_secret_count"] != float64(3) || parsed["token_latency_ms"] != 12.5 {
		t.Fatalf("safe numeric metrics were unexpectedly redacted: %+v", parsed)
	}
	for _, secretKey := range []string{"password", "token", "otp_token", "custom_api_key", "string_token_count", "api_key", "sessionKey", "cf_clearance"} {
		if parsed[secretKey] != "[redacted]" {
			t.Fatalf("sensitive field %q was not redacted: got %#v", secretKey, parsed[secretKey])
		}
	}
	note, _ := parsed["note"].(string)
	if !strings.Contains(note, `"oauth": true`) || !strings.Contains(note, `"max_token": 4096`) {
		t.Fatalf("left-boundary regression mangled safe fields in string: %q", note)
	}
	if strings.Contains(note, "inline-secret") {
		t.Fatalf("inline auth secret leaked in note: %q", note)
	}
}

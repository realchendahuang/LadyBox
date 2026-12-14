package managedproxy

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestImportRejectsPluginCAStrPrivateKeyStrAndLocalPathFileSockUnixFields(t *testing.T) {
	cases := []struct {
		name   string
		fields string
	}{
		{"plugin", `plugin: v2ray-plugin`},
		{"plugin-upper", `PLUGIN: obfs`},
		{"plugin-opts", `plugin-opts: {mode: websocket, host: private.example}`},
		{"plugin-opts-underscore", `Plugin_Opts: {mode: tls}`},
		{"plugin-custom-prefix", `plugin-args: "--exec=/bin/sh"`},
		{"ca-str", `ca-str: "-----BEGIN CERTIFICATE-----\nprivate-ca\n-----END CERTIFICATE-----"`},
		{"ca-str-underscore", `CA_STR: private-ca`},
		{"certificate-str", `certificate-str: private-cert`},
		{"private-key-str", `private-key-str: private-key-material`},
		{"private-key-str-underscore", `PRIVATE_KEY_STR: private-key-material`},
		{"nested-dialer-proxy", `xhttp-opts: {download-settings: {dialer-proxy: DIRECT}}`},
		{"nested-dialer-proxy-variant", `smux: {DIALER_PROXY: DIRECT}`},
		{"file-key", `cert-file: /private/cert.pem`},
		{"file-key-nested", `tls-opts: {key_file: /private/key.pem}`},
		{"sock-key", `control-sock: /private/control.sock`},
		{"socket-key-nested", `transport-opts: {socket: /private/app.sock}`},
		{"unix-key", `unix-addr: /private/agent.sock`},
		{"unix-key-nested", `extra: {UNIX_DOMAIN: /private/agent.sock}`},
		{"custom-path-key", `secret-path: /private/secret`},
		{"header-ca-str", `ws-opts: {headers: {ca-str: private-ca}}`},
		{"header-plugin", `ws-opts: {headers: {plugin: private-plugin}}`},
		{"header-private-key-str", `ws-opts: {headers: {private-key-str: private-key}}`},
		{"header-dialer-proxy", `ws-opts: {headers: {dialer-proxy: DIRECT}}`},
		{"path-file-uri", `ws-opts: {path: "file:///private/etc/passwd"}`},
		{"path-traversal", `ws-opts: {path: "/ws/../../private/passwd"}`},
		{"path-backslash", `ws-opts: {path: "/ws\\..\\private"}`},
		{"path-non-scalar-map", `ws-opts: {path: {nested: private-value}}`},
		{"path-list-traversal", `http-opts: {path: ["/", "/../../private/secret"]}`},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			data := "proxies: [{name: bad, type: ss, server: example.com, port: 8388, cipher: aes-128-gcm, password: secret, " + tc.fields + "}]"
			if _, err := Parse([]byte(data), "sec-test"); err == nil {
				t.Fatalf("expected %s (%s) to be rejected", tc.name, tc.fields)
			} else if strings.Contains(err.Error(), "private") {
				t.Fatalf("error leaked private value for %s: %v", tc.name, err)
			}
		})
	}
}

func TestUnsafeFieldDirectRejectsDialerProxyAndAllowsSafeURLPaths(t *testing.T) {
	if !unsafeField("dialer-proxy", "DIRECT") {
		t.Fatal("unsafeField must reject dialer-proxy directly")
	}
	if !unsafeField("DIALER_PROXY", "node-1") {
		t.Fatal("unsafeField must reject DIALER_PROXY directly")
	}
	if !unsafeField("plugin", "obfs") || !unsafeField("plugin-opts", map[string]any{"mode": "http"}) {
		t.Fatal("unsafeField must reject plugin and plugin-opts")
	}
	if !unsafeField("ca-str", "pem") || !unsafeField("private-key-str", "pem") {
		t.Fatal("unsafeField must reject ca-str and private-key-str")
	}
	if unsafeField("path", "/tunnel?ed=2048") {
		t.Fatal("unsafeField rejected valid relative URL path")
	}
	if unsafeField("path", []any{"/", "/api/v1"}) {
		t.Fatal("unsafeField rejected valid URL path slice")
	}
	if unsafeField("headers", map[string]any{"Host": "cdn.example", "X-Original-Path": "/tunnel"}) {
		t.Fatal("unsafeField rejected legitimate HTTP header containing 'path'")
	}
}

func fakeExitError(t *testing.T, code int) error {
	t.Helper()
	runErr := exec.Command("/bin/sh", "-c", "exit $1", "--", strconv.Itoa(code)).Run()
	if runErr == nil {
		t.Fatalf("expected exit code %d error", code)
	}
	return runErr
}

func TestStopContextUsesAbsoluteLaunchctlHandlesExit113AndTimeout(t *testing.T) {
	if launchctlBinary != "/bin/launchctl" {
		t.Fatalf("launchctlBinary = %q, want /bin/launchctl", launchctlBinary)
	}

	writePlist := func(t *testing.T, profile string) {
		t.Helper()
		if err := os.MkdirAll(Dir(profile), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(servicePath(profile), []byte("<plist/>"), 0o600); err != nil {
			t.Fatal(err)
		}
	}

	t.Run("exit 113 on print treats service as already stopped", func(t *testing.T) {
		profile := t.TempDir()
		writePlist(t, profile)
		var calls [][]string
		t.Cleanup(SetLaunchctlRunnerForTesting(func(_ context.Context, args ...string) error {
			calls = append(calls, append([]string(nil), args...))
			return fakeExitError(t, 113)
		}))

		if err := StopContext(context.Background(), profile); err != nil {
			t.Fatalf("expected nil on exit 113, got: %v", err)
		}
		if len(calls) != 1 || calls[0][0] != "print" {
			t.Fatalf("expected single launchctl print call, got: %v", calls)
		}
	})

	t.Run("non-113 error on print fails closed", func(t *testing.T) {
		profile := t.TempDir()
		writePlist(t, profile)
		t.Cleanup(SetLaunchctlRunnerForTesting(func(_ context.Context, args ...string) error {
			return fakeExitError(t, 1)
		}))

		if err := StopContext(context.Background(), profile); err == nil {
			t.Fatal("expected error when launchctl print fails with non-113 exit code")
		}
	})

	t.Run("bootout exit 113 race succeeds cleanly", func(t *testing.T) {
		profile := t.TempDir()
		writePlist(t, profile)
		var calls [][]string
		t.Cleanup(SetLaunchctlRunnerForTesting(func(_ context.Context, args ...string) error {
			calls = append(calls, append([]string(nil), args...))
			if len(args) > 0 && args[0] == "bootout" {
				return fakeExitError(t, 113)
			}
			return nil
		}))

		if err := StopContext(context.Background(), profile); err != nil {
			t.Fatalf("expected nil on bootout exit 113, got: %v", err)
		}
		if len(calls) != 2 || calls[0][0] != "print" || calls[1][0] != "bootout" {
			t.Fatalf("unexpected launchctl call sequence: %v", calls)
		}
	})

	t.Run("timeout bounds hung launchctl call", func(t *testing.T) {
		profile := t.TempDir()
		writePlist(t, profile)
		t.Cleanup(SetLaunchctlRunnerForTesting(func(ctx context.Context, _ ...string) error {
			<-ctx.Done()
			return ctx.Err()
		}))

		ctx, cancel := context.WithTimeout(context.Background(), 80*time.Millisecond)
		defer cancel()
		start := time.Now()
		err := StopContext(ctx, profile)
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected DeadlineExceeded error, got: %v", err)
		}
		if elapsed := time.Since(start); elapsed > 2*time.Second {
			t.Fatalf("StopContext took too long to time out: %v", elapsed)
		}
	})

	t.Run("default Stop installs bounded deadline", func(t *testing.T) {
		profile := t.TempDir()
		writePlist(t, profile)
		var hasDeadline bool
		t.Cleanup(SetLaunchctlRunnerForTesting(func(ctx context.Context, _ ...string) error {
			_, hasDeadline = ctx.Deadline()
			return fakeExitError(t, 113)
		}))

		if err := Stop(profile); err != nil {
			t.Fatalf("Stop failed: %v", err)
		}
		if !hasDeadline {
			t.Fatal("Stop did not attach a timeout deadline to launchctl context")
		}
	})

	t.Run("Start does not silently trust unreadable BoundInterface config", func(t *testing.T) {
		profile := t.TempDir()
		cfgPath := filepath.Join(Dir(profile), "config.yaml")
		if err := os.MkdirAll(Dir(profile), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(cfgPath, []byte(":::invalid-yaml\n\t["), 0o600); err != nil {
			t.Fatal(err)
		}
		if bound, err := BoundInterface(cfgPath); err == nil || bound != "" {
			t.Fatalf("expected BoundInterface to return error on invalid YAML, got bound=%q err=%v", bound, err)
		}
	})
}

package workbench

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/pem"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"golang.org/x/crypto/ssh"
)

func grantRootTestGate(t *testing.T, gate *cage.EgressGate) {
	t.Helper()
	state := gate.Status()
	report := cage.SafetyReport{
		Policy:        cage.SafetyPolicyVersion,
		ID:            "test-gate",
		RunID:         state.RunID,
		CheckID:       state.CheckID,
		Configuration: state.Configuration,
		CreatedAt:     time.Now(),
	}
	for _, check := range []string{
		"egress_policy", "proxy_transport", "dns_transport", "guest_settings",
		"browser_settings", "filesystem_boundary", "management_boundary",
		"fail_closed", "udp_policy", "ipv6_policy", "exit_consistency",
	} {
		report.Checks = append(report.Checks, cage.SafetyCheck{
			ID:        check,
			Title:     check,
			Critical:  true,
			State:     cage.CheckPassed,
			Evidence:  "isolated fixture",
			CheckedAt: report.CreatedAt,
		})
	}
	if err := gate.Grant(report); err != nil {
		t.Fatal(err)
	}
}

type rootMacWorkspaceGuest struct {
	s *Server
}

func newRootMacWorkspaceGuest(t *testing.T, commandFn func(ssh.Channel, string) (uint32, bool)) *rootMacWorkspaceGuest {
	t.Helper()
	if _, err := os.Stat(core.SSHExecutable()); err != nil {
		t.Skip("OpenSSH is unavailable")
	}
	s := testServer(t)
	s.setMacOSGuest(&guestos.MacOSProfile{Instance: "mac", User: "devuser"})
	hostPath, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err = core.WritePrivate(filepath.Join(s.profile, "environment.json"), map[string]string{"directory": hostPath}); err != nil {
		t.Fatal(err)
	}
	prefs := s.envSvc.GetPreferences()
	prefs.Workspace = hostPath
	s.envSvc.SetPreferences(prefs)
	s.envSvc.SetReady(true)

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	_, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(key)
	if err != nil {
		t.Fatal(err)
	}
	config := &ssh.ServerConfig{NoClientAuth: true}
	config.AddHostKey(signer)
	instDir := s.envSvc.InstanceDir()
	if err = os.MkdirAll(instDir, 0700); err != nil {
		t.Fatal(err)
	}
	identity, err := ssh.MarshalPrivateKey(key, "workspace-fixture")
	if err != nil {
		t.Fatal(err)
	}
	if err = os.MkdirAll(filepath.Join(s.profile, "state", "lima", "_config"), 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(s.profile, "state", "lima", "_config", "user"), pem.EncodeToMemory(identity), 0600); err != nil {
		t.Fatal(err)
	}
	for name, value := range map[string]string{
		"state/lima/mac/ssh.config": fmt.Sprintf("Port %d\nUser devuser\n", listener.Addr().(*net.TCPAddr).Port),
		"macos-known-hosts":         "cage-macos " + string(ssh.MarshalAuthorizedKey(signer.PublicKey())),
	} {
		if err = os.WriteFile(filepath.Join(s.profile, name), []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err = core.WritePrivate(filepath.Join(instDir, "cage-running.json"), map[string]int{"pid": os.Getpid()}); err != nil {
		t.Fatal(err)
	}

	var active sync.WaitGroup
	acceptDone := make(chan struct{})
	go func() {
		defer close(acceptDone)
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			active.Add(1)
			go func() {
				defer active.Done()
				server, channels, requests, err := ssh.NewServerConn(conn, config)
				if err != nil {
					_ = conn.Close()
					return
				}
				defer server.Close()
				go ssh.DiscardRequests(requests)
				for incoming := range channels {
					channel, requests, err := incoming.Accept()
					if err != nil {
						return
					}
					for req := range requests {
						if req.Type != "exec" {
							_ = req.Reply(true, nil)
							continue
						}
						var command struct{ Command string }
						if ssh.Unmarshal(req.Payload, &command) != nil {
							_ = req.Reply(false, nil)
							break
						}
						_ = req.Reply(true, nil)
						go ssh.DiscardRequests(requests)
						status := uint32(1)
						if commandFn != nil {
							if st, handled := commandFn(channel, command.Command); handled {
								status = st
							}
						}
						_, _ = channel.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{status}))
						break
					}
					_ = channel.Close()
				}
			}()
		}
	}()
	t.Cleanup(func() {
		s.envSvc.SetClosing(true)
		_ = listener.Close()
		<-acceptDone
		active.Wait()
	})
	return &rootMacWorkspaceGuest{s: s}
}

func TestMacOSLocaleKeepsSecondaryLanguages(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("uses native macOS defaults")
	}
	domain := filepath.Join(t.TempDir(), "regional-preferences")
	run := func(name string, args ...string) string {
		t.Helper()
		out, err := exec.Command(name, args...).CombinedOutput()
		if err != nil {
			t.Fatalf("preference operation %s: %v, %s", name, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	apply := func(locale string) { run("/bin/bash", "-c", macosLocaleSH, "ws-locale", domain, locale) }
	apply("ja_JP")
	if got := run("/usr/bin/defaults", "read", domain, "AppleLocale"); got != "ja_JP" {
		t.Fatalf("new preferences: %q", got)
	}
	run("/usr/bin/defaults", "write", domain, "AppleLanguages", "-array", "fr-FR", "en-US", "ja-JP")
	apply("en_US")
	apply("en_US")
	if got := run("/usr/bin/plutil", "-extract", "AppleLanguages", "json", "-o", "-", domain+".plist"); got != `["en-US","fr-FR","ja-JP"]` {
		t.Fatalf("updated preferences: %q", got)
	}
}

func TestMacOSRegionWaitsForPreferenceAndRuntime(t *testing.T) {
	var applied atomic.Bool
	var samples atomic.Int32
	g := newRootMacWorkspaceGuest(t, func(ch ssh.Channel, command string) (uint32, bool) {
		if strings.Contains(command, "ws-locale") && strings.Contains(command, "NSGlobalDomain") && strings.Contains(command, "en_US") {
			applied.Store(true)
			return 0, true
		}
		if strings.Contains(command, "result.system_timezone") && applied.Load() {
			zone, language := "America/Los_Angeles", "en-US"
			switch samples.Add(1) {
			case 1:
				zone = "GMT"
			case 2:
				language = "fr-FR"
			}
			fmt.Fprintf(ch, `{"tz":%q,"system_timezone":"America/Los_Angeles","system_locale":"en_US","system_language":%q,"process_locale":"en-US"}`, zone, language)
			return 0, true
		}
		return 1, true
	})
	cfg := cage.DefaultConfig()
	cfg.Timezone = "America/Los_Angeles"
	ctx, cancel := context.WithTimeout(t.Context(), 8*time.Second)
	defer cancel()
	if err := g.s.envSvc.SyncMacOSRegion(ctx, cfg); err != nil || samples.Load() != 3 {
		t.Fatalf("startup observations=%d, err=%v", samples.Load(), err)
	}
}

func TestMacOSStartAndControllerReconnectRequireFreshNetworkCheck(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("native Mac startup uses the host shell and OpenSSH")
	}
	for _, tc := range []struct {
		name                 string
		start, paused, setup bool
	}{
		{"cold start", true, false, false},
		{"cold start retains pause", true, true, false},
		{"first setup starts offline", true, false, true},
		{"controller adopts running guest", false, false, false},
		{"controller adopts paused guest", false, true, false},
		{"controller adopts unfinished setup", false, false, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g := newRootMacWorkspaceGuest(t, func(_ ssh.Channel, command string) (uint32, bool) {
				return 0, strings.Contains(command, "uname -s")
			})
			s := g.s
			s.envSvc.SetReady(false)
			if tc.setup {
				s.macosGuest.SetupID = "awaiting-first-setup"
				s.setMacOSGuest(s.macosGuest)
			}
			if err := core.WritePrivate(filepath.Join(s.profile, "network-intent.json"), map[string]any{"paused": tc.paused}); err != nil {
				t.Fatal(err)
			}
			if err := s.safetySvc.RestoreNetworkIntent(); err != nil {
				t.Fatal(err)
			}
			pvBefore := s.safetySvc.PauseVersion()
			cfg, err := core.LoadConfig(s.configPath)
			if err != nil {
				t.Fatal(err)
			}
			gate, err := cage.NewEgressGate(cfg)
			if err != nil {
				t.Fatal(err)
			}
			stop, err := cage.StartGateControl(s.configPath, s.envSvc.InstanceDir(), gate)
			if err != nil {
				t.Fatal(err)
			}
			defer stop()
			if err = gate.BeginCheck(); err != nil {
				t.Fatal(err)
			}
			grantRootTestGate(t, gate)
			// Preserve the same configuration fingerprint and old report, but
			// reject the new check before any proxy process or external traffic.
			store, err := managedproxy.Load(s.profile)
			if err != nil {
				t.Fatal(err)
			}
			store.Selected = ""
			if err = store.Save(s.profile); err != nil {
				t.Fatal(err)
			}
			checkFailure := cfg.RequireManagedProxy(s.profile)
			if checkFailure == nil {
				t.Fatal("fixture still has a selected exit")
			}
			wantCheck := !tc.paused && !tc.setup
			if tc.start {
				marker := filepath.Join(s.envSvc.InstanceDir(), "cage-running.json")
				if err := os.Remove(marker); err != nil {
					t.Fatal(err)
				}
				exe := filepath.Join(t.TempDir(), "cage")
				s.setProfilePaths(s.profile, s.configPath, exe)
				script := fmt.Sprintf("#!/bin/sh\n[ \"$*\" = 'guest-os macos start' ] || exit 1\nprintf '{\"pid\":%d}' > '%s'\n", os.Getpid(), marker)
				if err := os.WriteFile(exe, []byte(script), 0700); err != nil {
					t.Fatal(err)
				}
				s.setJobForTest(Job{ID: "starting", Kind: "start", Running: true})
				err := s.envSvc.StartMacOSGuest()
				if wantCheck && (err == nil || err.Error() != checkFailure.Error()) || !wantCheck && err != nil {
					t.Fatalf("start result = %v, want fresh check = %t", err, wantCheck)
				}
			} else {
				if !s.envSvc.OpTryLock() {
					t.Fatal("operation lock busy")
				}
				err := s.envSvc.AttachMacOSGuest()
				job := s.envSvc.Snapshot()
				s.envSvc.OpUnlock()
				defer s.envSvc.CloseJobs()
				if err != nil {
					t.Fatal(err)
				}
				if (job.Running && job.Kind == "network-recovery") != wantCheck {
					t.Fatalf("controller reconnect job = %+v, want fresh check = %t", job, wantCheck)
				}
				if wantCheck {
					if result := awaitJobIdle(t, s); result.Error != checkFailure.Error() {
						t.Fatalf("reconnect completed without the expected proxy check: %+v", result)
					}
				}
			}
			if state := gate.Status(); !s.envSvc.IsReady() || state.Mode != cage.GateClosed || !time.Now().After(state.Until) || s.safetySvc.NetworkPaused() != tc.paused || s.safetySvc.PauseVersion() != pvBefore {
				t.Fatalf("ready=%t mode=%s paused=%t generation=%d", s.envSvc.IsReady(), state.Mode, s.safetySvc.NetworkPaused(), s.safetySvc.PauseVersion())
			}
		})
	}
}

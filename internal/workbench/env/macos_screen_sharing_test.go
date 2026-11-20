package env

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
	"golang.org/x/sync/errgroup"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestos"
)

func TestScreenSharingIsolationError(t *testing.T) {
	if err := screenSharingIsolationError(cage.GateStatus{Mode: cage.GateClosed}, nil); err != nil {
		t.Fatalf("closed gate should be isolated: %v", err)
	}
	for _, mode := range []string{cage.GateOpen, cage.GateChecking, "", "unknown"} {
		if !errors.Is(screenSharingIsolationError(cage.GateStatus{Mode: mode}, nil), errScreenSharingNotIsolated) {
			t.Errorf("mode %q should be refused", mode)
		}
	}
	if !errors.Is(screenSharingIsolationError(cage.GateStatus{Mode: cage.GateClosed}, errors.New("offline")), errScreenSharingGateUnknown) {
		t.Fatal("a gate read failure must be refused")
	}
}

func TestSetupSharingSatisfied(t *testing.T) {
	usable := MacOSScreenSharingStatus{Usable: true, Authorized: cage.CheckUnknown}
	if setupSharingSatisfied(usable, false) {
		t.Fatal("usable but unverified authorization should still need the settings toggle")
	}
	if !setupSharingSatisfied(usable, true) {
		t.Fatal("confirming the settings toggle should complete first setup")
	}
	authorized := MacOSScreenSharingStatus{Usable: true, Authorized: cage.CheckPassed}
	if !setupSharingSatisfied(authorized, false) {
		t.Fatal("an authorized usable session should pass without a repeated toggle")
	}
	denied := MacOSScreenSharingStatus{Usable: false, Authorized: cage.CheckFailed}
	if setupSharingSatisfied(denied, true) {
		t.Fatal("a denied handshake must not be treated as complete")
	}
}

func TestAssembleScreenSharingStatus(t *testing.T) {
	denied := assembleScreenSharingStatus(true, true, nil, screenSharingRFBResult{
		Greeting:  "RFB 003.008",
		Handshake: true,
		Denied:    true,
		Reason:    "Screen Sharing is not allowed on localhost",
	}, nil)
	if denied.Usable || denied.State != cage.CheckFailed || denied.Authorized != cage.CheckFailed {
		t.Fatalf("denied handshake: %+v", denied)
	}
	if !strings.Contains(denied.Summary, "系统尚未允许") {
		t.Fatalf("denied summary: %s", denied.Summary)
	}

	ok := assembleScreenSharingStatus(true, true, nil, screenSharingRFBResult{
		Greeting:  "RFB 003.008",
		Handshake: true,
		Types:     2,
	}, nil)
	if !ok.Usable || ok.State != cage.CheckPassed || ok.Authorized != cage.CheckUnknown {
		t.Fatalf("successful handshake: %+v", ok)
	}
	if !strings.Contains(ok.Summary, "RFB 握手成功") || !strings.Contains(ok.Summary, "不被允许") {
		t.Fatalf("successful summary should still guide the toggle: %s", ok.Summary)
	}

	down := assembleScreenSharingStatus(false, false, nil, screenSharingRFBResult{Unreachable: true}, errScreenSharingUnreachable)
	if down.Usable || down.State != cage.CheckFailed {
		t.Fatalf("service down: %+v", down)
	}
}

func TestReadScreenSharingRFB(t *testing.T) {
	t.Run("security types", func(t *testing.T) {
		client, server := net.Pipe()
		defer client.Close()
		go func() {
			defer server.Close()
			_, _ = server.Write([]byte("RFB 003.008\n"))
			var echoed [12]byte
			if _, err := io.ReadFull(server, echoed[:]); err != nil {
				return
			}
			_, _ = server.Write([]byte{2, 30, 33})
		}()
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		result, err := readScreenSharingRFB(ctx, client)
		if err != nil || !result.Handshake || result.Denied || result.Types != 2 || result.Greeting != "RFB 003.008" {
			t.Fatalf("types: %+v err=%v", result, err)
		}
	})
	t.Run("security type list must be complete", func(t *testing.T) {
		wire := struct {
			io.Reader
			io.Writer
		}{
			bytes.NewReader(append([]byte("RFB 003.008\n"), 2, 30)), io.Discard,
		}
		result, err := readScreenSharingRFB(t.Context(), wire)
		if err == nil || result.Handshake {
			t.Fatalf("truncated type list accepted: %+v, %v", result, err)
		}
	})
	t.Run("RFB 3.3 single security type", func(t *testing.T) {
		wire := struct {
			io.Reader
			io.Writer
		}{
			bytes.NewReader(append([]byte("RFB 003.003\n"), 0, 0, 0, 30)), io.Discard,
		}
		result, err := readScreenSharingRFB(t.Context(), wire)
		if err != nil || !result.Handshake || result.Denied || result.Types != 1 {
			t.Fatalf("3.3 security type: %+v, %v", result, err)
		}
	})
	t.Run("not allowed reason", func(t *testing.T) {
		reason := "屏幕共享在 localhost 上不被允许"
		client, server := net.Pipe()
		defer client.Close()
		go func() {
			defer server.Close()
			_, _ = server.Write([]byte("RFB 003.008\n"))
			var echoed [12]byte
			_, _ = io.ReadFull(server, echoed[:])
			payload := append([]byte{0}, 0, 0, 0, 0)
			binary.BigEndian.PutUint32(payload[1:], uint32(len(reason)))
			_, _ = server.Write(append(payload, []byte(reason)...))
		}()
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		result, err := readScreenSharingRFB(ctx, client)
		if err != nil || !result.Handshake || !result.Denied || result.Reason != reason {
			t.Fatalf("denied: %+v err=%v", result, err)
		}
	})
	t.Run("hang up after version", func(t *testing.T) {
		client, server := net.Pipe()
		defer client.Close()
		go func() {
			_, _ = server.Write([]byte("RFB 003.008\n"))
			var echoed [12]byte
			_, _ = io.ReadFull(server, echoed[:])
			_ = server.Close()
		}()
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		result, err := readScreenSharingRFB(ctx, client)
		if err != nil || !result.Handshake || !result.Denied || !strings.Contains(result.Reason, "系统设置") {
			t.Fatalf("hang up: %+v err=%v", result, err)
		}
	})
}

func TestOpenMacOSScreenSharingActions(t *testing.T) {
	h := newTestHarness(t)

	if w := h.req(http.MethodPost, "/api/environment/macos-screen-sharing", h.svc.origin, "{}", true, true); w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), errScreenSharingNotMacOS.Error()) {
		t.Fatalf("without a macOS guest: %d %s", w.Code, w.Body.String())
	}

	h.svc.macosGuest = &guestos.MacOSProfile{Instance: "mac", User: "blue"}
	if w := h.req(http.MethodPost, "/api/environment/macos-screen-sharing", h.svc.origin, `{"action":"open"}`, true, true); w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), errScreenSharingNotReady.Error()) {
		t.Fatalf("not ready: %d %s", w.Code, w.Body.String())
	}

	h.svc.SetReady(true)
	var enabled int
	h.svc.screenSharing = macOSScreenSharing{
		gate: func(context.Context) (cage.GateStatus, error) {
			return cage.GateStatus{Mode: cage.GateOpen}, nil
		},
		enable: func(context.Context) error {
			enabled++
			return nil
		},
		inspect: func(context.Context) (MacOSScreenSharingStatus, error) {
			return assembleScreenSharingStatus(true, true, nil, screenSharingRFBResult{Greeting: "RFB 003.008", Handshake: true, Types: 1}, nil), nil
		},
	}

	if w := h.req(http.MethodPost, "/api/environment/macos-screen-sharing", h.svc.origin, `{"action":"enable"}`, true, true); w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), errScreenSharingNotIsolated.Error()) {
		t.Fatalf("enable with open gate: %d %s", w.Code, w.Body.String())
	}
	if enabled != 0 {
		t.Fatal("enable ran while the guest was not isolated")
	}

	h.svc.screenSharing.gate = func(context.Context) (cage.GateStatus, error) {
		return cage.GateStatus{Mode: cage.GateChecking}, nil
	}
	if w := h.req(http.MethodPost, "/api/environment/macos-screen-sharing", h.svc.origin, `{"action":"enable"}`, true, true); w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), errScreenSharingNotIsolated.Error()) {
		t.Fatalf("enable while checking: %d %s", w.Code, w.Body.String())
	}

	h.svc.screenSharing.gate = func(context.Context) (cage.GateStatus, error) {
		return cage.GateStatus{}, errors.New("missing")
	}
	if w := h.req(http.MethodPost, "/api/environment/macos-screen-sharing", h.svc.origin, `{"action":"enable"}`, true, true); w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), errScreenSharingGateUnknown.Error()) {
		t.Fatalf("enable with unknown gate: %d %s", w.Code, w.Body.String())
	}

	if w := h.req(http.MethodPost, "/api/environment/macos-screen-sharing", h.svc.origin, `{"action":"check"}`, true, false); w.Code != http.StatusForbidden {
		t.Fatalf("untrusted view: %d %s", w.Code, w.Body.String())
	}

	h.svc.screenSharing.gate = func(context.Context) (cage.GateStatus, error) {
		return cage.GateStatus{Mode: cage.GateOpen}, nil
	}
	if w := h.req(http.MethodPost, "/api/environment/macos-screen-sharing", h.svc.origin, `{"action":"check"}`, true, true); w.Code != http.StatusOK {
		t.Fatalf("status check with gate open: %d %s", w.Code, w.Body.String())
	}
	var status MacOSScreenSharingStatus
	if err := json.Unmarshal(h.req(http.MethodPost, "/api/environment/macos-screen-sharing", h.svc.origin, `{"action":"check"}`, true, true).Body.Bytes(), &status); err != nil || !status.Usable || status.State != cage.CheckPassed {
		t.Fatalf("status payload: %+v", status)
	}

	h.svc.screenSharing.gate = func(context.Context) (cage.GateStatus, error) {
		return cage.GateStatus{Mode: cage.GateClosed}, nil
	}
	w := h.req(http.MethodPost, "/api/environment/macos-screen-sharing", h.svc.origin, `{"action":"enable"}`, true, true)
	if w.Code != http.StatusOK || enabled != 1 {
		t.Fatalf("isolated enable: %d %s enabled=%d", w.Code, w.Body.String(), enabled)
	}
	if err := json.Unmarshal(w.Body.Bytes(), &status); err != nil || !strings.Contains(status.Summary, "已重新启用") || !status.Usable {
		t.Fatalf("enable payload: %s", w.Body.String())
	}

	if w := h.req(http.MethodPost, "/api/environment/macos-screen-sharing", h.svc.origin, `{"action":"repair"}`, true, true); w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), errScreenSharingBadAction.Error()) {
		t.Fatalf("unknown action: %d %s", w.Code, w.Body.String())
	}
}

func TestOpenMacOSScreenSharingTunnel(t *testing.T) {
	h := newTestHarness(t)
	connections, shutdown := startScreenSharingGuest(t, h.svc)
	h.svc.macosGuest = &guestos.MacOSProfile{Instance: "mac", User: "blue"}
	h.svc.SetReady(true)
	var opened []string

	h.svc.screenSharing = macOSScreenSharing{
		gate: func(context.Context) (cage.GateStatus, error) {
			return cage.GateStatus{Mode: cage.GateClosed}, nil
		},
		open: func(url string) error {
			opened = append(opened, url)
			return nil
		},
	}

	w := h.req(http.MethodPost, "/api/environment/macos-screen-sharing", h.svc.origin, `{"action":"open"}`, true, true)
	if w.Code != http.StatusOK {
		t.Fatalf("isolated open: %d %s", w.Code, w.Body.String())
	}
	var reply struct {
		OK      bool   `json:"ok"`
		Address string `json:"address"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &reply); err != nil || !reply.OK || !strings.HasPrefix(reply.Address, "127.0.0.1:") {
		t.Fatalf("reply: %s", w.Body.String())
	}
	if len(opened) != 1 || opened[0] != "vnc://"+reply.Address {
		t.Fatalf("open url: %q", opened)
	}

	w = h.req(http.MethodPost, "/api/environment/macos-screen-sharing", h.svc.origin, `{}`, true, true)
	if w.Code != http.StatusOK {
		t.Fatalf("reuse: %d %s", w.Code, w.Body.String())
	}
	if connections.Load() != 1 {
		t.Fatalf("tunnel was recreated: starts=%d", connections.Load())
	}
	if len(opened) != 2 {
		t.Fatalf("reuse should reopen the client: %q", opened)
	}

	h.safety.PublishGate(cage.GateStatus{Mode: cage.GateOpen, RunID: "run", Epoch: 1})
	h.svc.screenSharing.mu.Lock()
	alive := h.svc.screenSharing.aliveLocked()
	port := h.svc.screenSharing.port
	h.svc.screenSharing.mu.Unlock()
	if !alive || port == 0 {
		t.Fatal("opening the gate tore down a daily-use tunnel")
	}

	h.svc.screenSharing.gate = func(context.Context) (cage.GateStatus, error) {
		return cage.GateStatus{Mode: cage.GateOpen}, nil
	}
	w = h.req(http.MethodPost, "/api/environment/macos-screen-sharing", h.svc.origin, `{"action":"open"}`, true, true)
	if w.Code != http.StatusOK {
		t.Fatalf("open after grant: %d %s", w.Code, w.Body.String())
	}
	if connections.Load() != 1 {
		t.Fatalf("grant recreated the tunnel: starts=%d", connections.Load())
	}

	h.svc.closeMacOSScreenSharing()
	shutdown()
	w = h.req(http.MethodPost, "/api/environment/macos-screen-sharing", h.svc.origin, `{"action":"open"}`, true, true)
	if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), errScreenSharingUnreachable.Error()) {
		t.Fatalf("unreachable guest: %d %s", w.Code, w.Body.String())
	}
}

func TestMacOSSharingMaintenanceRequiresIsolation(t *testing.T) {
	h := newTestHarness(t, func(d *Deps) {
		d.MacOSGuest = &guestos.MacOSProfile{Instance: "mac", User: "blue"}
	})
	h.svc.SetReady(true)
	h.svc.screenSharing = macOSScreenSharing{gate: func(context.Context) (cage.GateStatus, error) {
		return cage.GateStatus{Mode: cage.GateOpen}, nil
	}}
	w := h.req(http.MethodPost, "/api/macos/maintenance", h.svc.origin, `{"action":"open","maintenance":"sharing"}`, true, true)
	if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), errScreenSharingNotIsolated.Error()) {
		t.Fatalf("sharing maintenance with open gate: %d %s", w.Code, w.Body.String())
	}
}

func TestCloseMacOSScreenSharingOnStop(t *testing.T) {
	h := newTestHarness(t)
	_, shutdown := startScreenSharingGuest(t, h.svc)
	defer shutdown()
	h.svc.macosGuest = &guestos.MacOSProfile{Instance: "mac", User: "blue"}
	h.svc.SetReady(true)
	rfb, err := h.svc.inspectMacOSScreenSharingRFB(t.Context())
	if err != nil || !rfb.Handshake || rfb.Denied || rfb.Types != 1 {
		t.Fatalf("status via SSH stdio: %+v, %v", rfb, err)
	}
	port, err := h.svc.ensureMacOSScreenSharingTunnel(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	done := h.svc.screenSharing.done
	h.svc.closeMacOSScreenSharing()
	select {
	case <-done:
	default:
		t.Fatal("stop returned before the SSH process was reaped")
	}
	conn, err := net.DialTimeout("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)), time.Second)
	if err == nil {
		_ = conn.Close()
		t.Fatal("the local forward still accepts connections after stop")
	}
}

func writeScreenSharingSSHConfig(t *testing.T, s *Service, port int) {
	t.Helper()
	dir := filepath.Join(s.profile, "state", "lima", "mac")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	cfg := "Host lima-mac\n User wsprovision\n Port " + strconv.Itoa(port) + "\n"
	if err := os.WriteFile(filepath.Join(dir, "ssh.config"), []byte(cfg), 0600); err != nil {
		t.Fatal(err)
	}
}

func startScreenSharingGuest(t *testing.T, s *Service) (*atomic.Int32, func()) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("macOS guest tunnels use the host's Unix OpenSSH client")
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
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
	writeScreenSharingSSHConfig(t, s, ln.Addr().(*net.TCPAddr).Port)
	if err := os.WriteFile(filepath.Join(s.profile, "macos-known-hosts"), []byte("cage-macos "+string(ssh.MarshalAuthorizedKey(signer.PublicKey()))), 0600); err != nil {
		t.Fatal(err)
	}
	var connections atomic.Int32
	var clients errgroup.Group
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			clients.Go(func() error {
				defer conn.Close()
				server, channels, requests, err := ssh.NewServerConn(conn, config)
				if err != nil {
					return nil
				}
				defer server.Close()
				connections.Add(1)
				if server.User() != "blue" {
					t.Errorf("unexpected SSH user %q", server.User())
					return nil
				}
				go ssh.DiscardRequests(requests)
				for incoming := range channels {
					var target struct {
						Host       string
						Port       uint32
						Origin     string
						OriginPort uint32
					}
					if incoming.ChannelType() != "direct-tcpip" || ssh.Unmarshal(incoming.ExtraData(), &target) != nil || target.Host != "127.0.0.1" || target.Port != 5900 {
						_ = incoming.Reject(ssh.Prohibited, "unexpected destination")
						continue
					}
					channel, reqs, err := incoming.Accept()
					if err != nil {
						return nil
					}
					go ssh.DiscardRequests(reqs)
					fmt.Fprint(channel, "RFB 003.889\n")
					var reply [12]byte
					if _, err = io.ReadFull(channel, reply[:]); err == nil && string(reply[:]) == "RFB 003.008\n" {
						_, _ = channel.Write([]byte{1, 30})
					}
					_ = channel.Close()
				}
				return nil
			})
		}
	}()
	shutdown := func() {
		s.closeMacOSScreenSharing()
		_ = ln.Close()
		<-stopped
		_ = clients.Wait()
	}
	t.Cleanup(shutdown)
	return &connections, shutdown
}

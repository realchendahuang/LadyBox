//go:build darwin

package vzengine

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime/cgo"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestd"
	"github.com/sylvinus/agent-vm/internal/host"
)

const sampleResourceRaw = `MemTotal: 4194304
MemAvailable: 3145728
SwapTotal: 1048576
SwapFree: 1048576
oom_kill 0
balloon_inflate 0
balloon_deflate 0
some avg10=0.00 avg60=0.00 avg300=0.00 total=0
cpu 100 0 50 9850 0 0 0 0
boot 11111111-2222-3333-4444-555555555555
page_size 4096
`

func serveMockGuestdNDJSON(conn net.Conn, handler func(req guestd.Request) (any, error)) {
	defer conn.Close()
	scanner := bufio.NewScanner(conn)
	scanner.Buffer(make([]byte, 64<<10), 16<<20)
	for scanner.Scan() {
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 {
			continue
		}
		var req guestd.Request
		if err := json.Unmarshal(line, &req); err != nil {
			continue
		}
		res, err := handler(req)
		var resp guestd.Response
		resp.ID = req.ID
		if err != nil {
			resp.OK = false
			resp.Error = err.Error()
		} else {
			raw, mErr := json.Marshal(res)
			if mErr != nil {
				resp.OK = false
				resp.Error = mErr.Error()
			} else {
				resp.OK = true
				resp.Result = raw
			}
		}
		wire, _ := json.Marshal(resp)
		wire = append(wire, '\n')
		if _, wErr := conn.Write(wire); wErr != nil {
			return
		}
	}
}

func TestPersistentVsockRPCReusesSingleConnectionAndReconnects(t *testing.T) {
	var dialCount atomic.Int32
	var mu sync.Mutex
	var serverConns []net.Conn

	rpc := newPersistentVsockRPC(func(ctx context.Context) (net.Conn, error) {
		n := dialCount.Add(1)
		c, s := net.Pipe()
		mu.Lock()
		serverConns = append(serverConns, s)
		mu.Unlock()
		go serveMockGuestdNDJSON(s, func(req guestd.Request) (any, error) {
			if req.Method == "ping" {
				return guestd.PingResult{Protocol: 1, Version: fmt.Sprintf("gen-%d", n), PID: int(n)}, nil
			}
			return nil, fmt.Errorf("unknown method %q", req.Method)
		})
		return c, nil
	})
	defer rpc.Close()

	// Multiple calls must reuse a single persistent AF_VSOCK connection.
	for i := 0; i < 4; i++ {
		var out guestd.PingResult
		if err := rpc.Call(context.Background(), "ping", nil, &out); err != nil {
			t.Fatalf("call %d failed: %v", i, err)
		}
		if out.Version != "gen-1" {
			t.Fatalf("call %d got %q, want gen-1", i, out.Version)
		}
	}
	if got := dialCount.Load(); got != 1 {
		t.Fatalf("expected 1 vsock dial across 4 calls, got %d", got)
	}
	if !rpc.IsConnected() {
		t.Fatalf("expected IsConnected() == true")
	}

	// Simulate dropped guest stream and verify automatic reconnect.
	mu.Lock()
	_ = serverConns[0].Close()
	mu.Unlock()

	// Give client readLoop a brief moment to observe EOF, or let Call retry transparently.
	time.Sleep(20 * time.Millisecond)

	var out2 guestd.PingResult
	if err := rpc.Call(context.Background(), "ping", nil, &out2); err != nil {
		t.Fatalf("reconnect call failed: %v", err)
	}
	if out2.Version != "gen-2" {
		t.Fatalf("after reconnect got %q, want gen-2", out2.Version)
	}
	if got := dialCount.Load(); got != 2 {
		t.Fatalf("expected 2 vsock dials after reconnect, got %d", got)
	}
}

func TestReadGuestResourcesPrefersZeroForkRPC(t *testing.T) {
	var sampleCalls, execCalls atomic.Int32
	var dialCount atomic.Int32

	rpc := newPersistentVsockRPC(func(ctx context.Context) (net.Conn, error) {
		dialCount.Add(1)
		c, s := net.Pipe()
		go serveMockGuestdNDJSON(s, func(req guestd.Request) (any, error) {
			switch req.Method {
			case "resources.sample":
				sampleCalls.Add(1)
				return guestd.ResourcesSampleResult{
					MemTotalBytes:     4 << 30,
					MemAvailableBytes: 3 << 30,
					Raw:               sampleResourceRaw,
				}, nil
			case "exec":
				execCalls.Add(1)
				return nil, fmt.Errorf("unexpected exec fallback")
			default:
				return nil, fmt.Errorf("unknown method %q", req.Method)
			}
		})
		return c, nil
	})
	defer rpc.Close()

	for i := 0; i < 3; i++ {
		raw, err := rpc.ReadGuestResources(context.Background(), cage.ResourceProbeScript)
		if err != nil {
			t.Fatalf("ReadGuestResources(%d) failed: %v", i, err)
		}
		sample, err := cage.ParseResources(raw)
		if err != nil {
			t.Fatalf("cage.ParseResources failed: %v (raw=%q)", err, string(raw))
		}
		if sample.Total != 4<<30 || sample.Available != 3<<30 {
			t.Fatalf("unexpected parsed sample: %+v", sample)
		}
	}
	if dialCount.Load() != 1 {
		t.Fatalf("expected 1 persistent connection, got %d", dialCount.Load())
	}
	if sampleCalls.Load() != 3 || execCalls.Load() != 0 {
		t.Fatalf("expected 3 resources.sample calls and 0 exec calls, got sample=%d exec=%d",
			sampleCalls.Load(), execCalls.Load())
	}
}

func TestReadGuestResourcesFallsBackToExecOnLegacyGuestd(t *testing.T) {
	var sampleCalls, execCalls atomic.Int32
	var legacyMode atomic.Bool
	legacyMode.Store(true)

	var mu sync.Mutex
	var lastServer net.Conn

	rpc := newPersistentVsockRPC(func(ctx context.Context) (net.Conn, error) {
		c, s := net.Pipe()
		mu.Lock()
		lastServer = s
		mu.Unlock()
		go serveMockGuestdNDJSON(s, func(req guestd.Request) (any, error) {
			switch req.Method {
			case "resources.sample":
				sampleCalls.Add(1)
				if legacyMode.Load() {
					return nil, fmt.Errorf("unknown method %q", req.Method)
				}
				return guestd.ResourcesSampleResult{
					MemTotalBytes:     4 << 30,
					MemAvailableBytes: 3 << 30,
					Raw:               sampleResourceRaw,
				}, nil
			case "exec":
				execCalls.Add(1)
				var er guestd.ExecRequest
				if err := json.Unmarshal(req.Params, &er); err != nil {
					return nil, err
				}
				// Guard against the old bug passing probeScript to /bin/cat.
				if len(er.Cmd) > 0 && er.Cmd[0] == "/bin/cat" {
					return nil, fmt.Errorf("regression: passed probe script to /bin/cat")
				}
				if strings.TrimSpace(er.Script) != strings.TrimSpace(cage.ResourceProbeScript) {
					return nil, fmt.Errorf("unexpected exec script: %q", er.Script)
				}
				if len(er.Cmd) != 3 || er.Cmd[0] != "/bin/sh" || er.Cmd[1] != "-c" || er.Cmd[2] != cage.ResourceProbeScript {
					return nil, fmt.Errorf("unexpected exec cmd: %#v", er.Cmd)
				}
				return guestd.ExecResult{
					Code:   0,
					Stdout: []byte(sampleResourceRaw),
				}, nil
			default:
				return nil, fmt.Errorf("unknown method %q", req.Method)
			}
		})
		return c, nil
	})
	defer rpc.Close()

	// Call twice against legacy guestd: first discovers unknown method and falls back,
	// second uses cached legacy flag directly without retrying resources.sample.
	for i := 0; i < 2; i++ {
		raw, err := rpc.ReadGuestResources(context.Background(), cage.ResourceProbeScript)
		if err != nil {
			t.Fatalf("legacy ReadGuestResources(%d) failed: %v", i, err)
		}
		if _, err := cage.ParseResources(raw); err != nil {
			t.Fatalf("legacy ParseResources(%d) failed: %v", i, err)
		}
	}
	if sampleCalls.Load() != 1 || execCalls.Load() != 2 {
		t.Fatalf("expected 1 resources.sample probe + 2 exec fallbacks, got sample=%d exec=%d",
			sampleCalls.Load(), execCalls.Load())
	}

	// Simulate ws-sessiond in-place upgrade & restart: reconnect must re-enable resources.sample.
	legacyMode.Store(false)
	mu.Lock()
	_ = lastServer.Close()
	mu.Unlock()
	disconnectDeadline := time.Now().Add(time.Second)
	for rpc.IsConnected() && time.Now().Before(disconnectDeadline) {
		time.Sleep(5 * time.Millisecond)
	}

	if _, err := rpc.ReadGuestResources(context.Background(), cage.ResourceProbeScript); err != nil {
		t.Fatalf("post-upgrade ReadGuestResources failed: %v", err)
	}
	if sampleCalls.Load() != 2 || execCalls.Load() != 2 {
		t.Fatalf("expected upgraded connection to switch back to resources.sample, got sample=%d exec=%d",
			sampleCalls.Load(), execCalls.Load())
	}
}

func TestReadGuestFileRawViaRPCChunkedAndSHA256Verified(t *testing.T) {
	payload := bytes.Repeat([]byte("KERNEL-IMAGE-CHUNK-DATA-0123456789abcdef"), 2000)
	const mockChunkSize = 15000

	t.Run("multi_chunk_success", func(t *testing.T) {
		var calls atomic.Int32
		rpc := newPersistentVsockRPC(func(ctx context.Context) (net.Conn, error) {
			c, s := net.Pipe()
			go serveMockGuestdNDJSON(s, func(req guestd.Request) (any, error) {
				if req.Method != "file.read_raw" {
					return nil, fmt.Errorf("unknown method %q", req.Method)
				}
				calls.Add(1)
				var fr guestd.FileReadRawRequest
				if err := json.Unmarshal(req.Params, &fr); err != nil {
					return nil, err
				}
				if fr.Path != "/boot/vmlinuz-6.12.0-arm64" {
					return nil, fmt.Errorf("unexpected path %q", fr.Path)
				}
				end := int(fr.Offset) + mockChunkSize
				eof := false
				if end >= len(payload) {
					end = len(payload)
					eof = true
				}
				chunk := payload[fr.Offset:end]
				sum := sha256.Sum256(chunk)
				return guestd.FileReadRawResult{
					DataBase64: base64.StdEncoding.EncodeToString(chunk),
					SHA256:     hex.EncodeToString(sum[:]),
					Size:       int64(len(payload)),
					EOF:        eof,
				}, nil
			})
			return c, nil
		})
		defer rpc.Close()

		got, err := readGuestFileRawViaRPC(context.Background(), rpc, "/boot/vmlinuz-6.12.0-arm64")
		if err != nil {
			t.Fatalf("readGuestFileRawViaRPC failed: %v", err)
		}
		if !bytes.Equal(got, payload) {
			t.Fatalf("payload mismatch: got %d bytes want %d", len(got), len(payload))
		}
		if calls.Load() < 2 {
			t.Fatalf("expected multi-chunk reads, got %d calls", calls.Load())
		}
	})

	t.Run("sha256_mismatch_rejected", func(t *testing.T) {
		rpc := newPersistentVsockRPC(func(ctx context.Context) (net.Conn, error) {
			c, s := net.Pipe()
			go serveMockGuestdNDJSON(s, func(req guestd.Request) (any, error) {
				return guestd.FileReadRawResult{
					DataBase64: base64.StdEncoding.EncodeToString([]byte("corrupted")),
					SHA256:     strings.Repeat("0", 64),
					Size:       9,
					EOF:        true,
				}, nil
			})
			return c, nil
		})
		defer rpc.Close()

		if _, err := readGuestFileRawViaRPC(context.Background(), rpc, "/boot/vmlinuz-6.12.0-arm64"); err == nil {
			t.Fatalf("expected sha256 mismatch error")
		}
	})
}

func TestBuildCIDataISOIncludesVsockPTYFlag(t *testing.T) {
	cfg := &InstanceConfig{
		Name:         "inst-pty",
		WorkUser:     "dev",
		WorkHome:     "/home/dev",
		Timezone:     "Etc/UTC",
		Rosetta:      true,
		FastSuspend:  true,
		DirectKernel: true,
	}
	cfg.normalize("inst-pty")
	ud := buildCloudInitUserData(cfg, "ssh-ed25519 AAAA test", "host1", "", "")
	if !strings.Contains(ud, "--vsock-pty 9003") {
		t.Fatalf("expected cidata user-data to enable --vsock-pty 9003, got:\n%s", ud)
	}
	if !strings.Contains(ud, "Description=Native Vsock Control Daemon") || strings.Contains(ud, "LadyBox Native Vsock") {
		t.Fatalf("expected neutral ws-sessiond.service description in cidata user-data")
	}
	if !strings.Contains(wsSessiondServiceUnit, "--vsock-pty 9003") || !strings.Contains(wsSessiondServiceUnit, "--vsock-maintbridge 18961") {
		t.Fatalf("expected wsSessiondServiceUnit to enable --vsock-pty 9003 and --vsock-maintbridge 18961")
	}
	if !strings.Contains(ud, "--vsock-maintbridge 18961") {
		t.Fatalf("expected cidata user-data to enable --vsock-maintbridge 18961")
	}
	if !strings.Contains(wsSessiondServiceUnit, "Description=Native Vsock Control Daemon") || strings.Contains(strings.ToLower(wsSessiondServiceUnit), "ladybox") {
		t.Fatalf("expected neutral wsSessiondServiceUnit description without brand leak")
	}
	if !strings.Contains(wsSessiondServiceUnit, "TimeoutStopSec=3s") || !strings.Contains(ud, "TimeoutStopSec=3s") {
		t.Fatalf("expected TimeoutStopSec=3s in both wsSessiondServiceUnit and cidata user-data")
	}
	if !strings.Contains(wsSessiondServiceUnit, "EnvironmentFile=-/etc/workbench/environment") || !strings.Contains(ud, "EnvironmentFile=-/etc/workbench/environment") {
		t.Fatalf("expected EnvironmentFile=-/etc/workbench/environment in both wsSessiondServiceUnit and cidata user-data")
	}
	if !strings.Contains(wsSessiondServiceUnit, "EnvironmentFile=-/etc/workbench/userdata-homes.env") || !strings.Contains(ud, "EnvironmentFile=-/etc/workbench/userdata-homes.env") {
		t.Fatalf("expected EnvironmentFile=-/etc/workbench/userdata-homes.env in both wsSessiondServiceUnit and cidata user-data")
	}
}

func TestColdBootInitStripsLegacyLimaNetplanDNS(t *testing.T) {
	script := buildColdBootInstanceInitScript(&InstanceConfig{Name: "migrated-lima"})
	const startMarker = "<<'PY_NETPLAN_DNS' || np_rc=$?\n"
	const endMarker = "\nPY_NETPLAN_DNS"
	start := strings.Index(script, startMarker)
	if start < 0 {
		t.Fatal("buildColdBootInstanceInitScript missing PY_NETPLAN_DNS cleanup snippet")
	}
	pyCode := script[start+len(startMarker):]
	end := strings.Index(pyCode, endMarker)
	if end < 0 {
		t.Fatal("buildColdBootInstanceInitScript missing PY_NETPLAN_DNS end marker")
	}
	pyCode = pyCode[:end]

	tmpDir := t.TempDir()
	limaYAML := `network:
  version: 2
  ethernets:
    eth0:
      match:
        macaddress: "3c:7c:3f:ef:49:88"
      nameservers:
        addresses:
        - 192.168.5.2
      dhcp-identifier: "mac"
      dhcp4: true
      dhcp4-overrides:
        route-metric: 200
      set-name: "eth0"
`
	confinedYAML := `network:
  version: 2
  ethernets:
    eth0:
      nameservers:
        addresses:
        - 192.168.105.1
      dhcp4: true
`
	limaPath := filepath.Join(tmpDir, "50-cloud-init.yaml")
	confinedPath := filepath.Join(tmpDir, "60-confined.yaml")
	if err := os.WriteFile(limaPath, []byte(limaYAML), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(confinedPath, []byte(confinedYAML), 0o600); err != nil {
		t.Fatal(err)
	}

	cmd := exec.Command("python3", "-c", pyCode, tmpDir)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("expected exit 0 (changed) on legacy Lima netplan, got err=%v out=%s", err, string(out))
	}

	gotLima, err := os.ReadFile(limaPath)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(gotLima), "192.168.5.2") || strings.Contains(string(gotLima), "nameservers:") {
		t.Fatalf("expected legacy Lima nameservers block removed, got:\n%s", string(gotLima))
	}
	if !strings.Contains(string(gotLima), "dhcp4: true") || !strings.Contains(string(gotLima), `set-name: "eth0"`) {
		t.Fatalf("expected remaining netplan settings preserved, got:\n%s", string(gotLima))
	}

	gotConfined, err := os.ReadFile(confinedPath)
	if err != nil {
		t.Fatal(err)
	}
	if string(gotConfined) != confinedYAML {
		t.Fatalf("expected confined VZ netplan untouched, got:\n%s", string(gotConfined))
	}

	// Second run must be an idempotent no-op (exit code 10).
	cmd2 := exec.Command("python3", "-c", pyCode, tmpDir)
	err2 := cmd2.Run()
	var exitErr *exec.ExitError
	if !errors.As(err2, &exitErr) || exitErr.ExitCode() != 10 {
		t.Fatalf("expected exit code 10 (unchanged) on second run, got err=%v", err2)
	}
}

func TestVsockPipeBidirectionalLargeStream(t *testing.T) {
	a1, a2 := net.Pipe()
	b1, b2 := net.Pipe()
	defer a1.Close()
	defer b2.Close()

	done := make(chan struct{})
	go func() {
		defer close(done)
		pipeBidirectional(a2, b1)
		_ = a2.Close()
		_ = b1.Close()
	}()

	payload := bytes.Repeat([]byte("0123456789abcdef"), 160*1024) // 2.5 MiB
	wantHash := sha256.Sum256(payload)

	errCh := make(chan error, 1)
	go func() {
		_, err := a1.Write(payload)
		_ = a1.Close()
		errCh <- err
	}()

	got := make([]byte, len(payload))
	if _, err := io.ReadFull(b2, got); err != nil {
		t.Fatalf("read mirrored stream: %v", err)
	}
	_ = b2.Close()
	if wErr := <-errCh; wErr != nil {
		t.Fatalf("write stream: %v", wErr)
	}
	if sha256.Sum256(got) != wantHash {
		t.Fatalf("stream data integrity mismatch: got %d bytes want %d", len(got), len(payload))
	}
	<-done
}

type readTrackingConn struct {
	net.Conn
	readCalls   atomic.Int32
	lastReadLen atomic.Int32
}

func (c *readTrackingConn) Read(p []byte) (int, error) {
	c.readCalls.Add(1)
	c.lastReadLen.Store(int32(len(p)))
	return c.Conn.Read(p)
}

func TestBufferedConnDrainsResidualBytesThenSwitchesToDirectPassthrough(t *testing.T) {
	clientSide, serverSide := net.Pipe()
	defer clientSide.Close()
	defer serverSide.Close()

	tracked := &readTrackingConn{Conn: clientSide}

	// Simulate handshake + residual RFB greeting arriving in a single write so
	// bufio.Reader buffers the residual bytes.
	go func() {
		_, _ = serverSide.Write([]byte("OK\nRFB 003.008\n"))
	}()

	br := acquireVsockReader(tracked)
	line, err := br.ReadString('\n')
	if err != nil || strings.TrimSpace(line) != "OK" {
		t.Fatalf("handshake ReadString = %q, err = %v", line, err)
	}
	if br.Buffered() != len("RFB 003.008\n") {
		t.Fatalf("expected %d residual buffered bytes, got %d", len("RFB 003.008\n"), br.Buffered())
	}

	bc := newBufferedConn(tracked, br, true)
	if bc.direct.Load() {
		t.Fatalf("expected direct == false while residual bytes remain")
	}

	callsBeforeDrain := tracked.readCalls.Load()

	// Partial read of residual bytes must stay in-memory without touching tracked.Read.
	part1 := make([]byte, 4)
	n, err := bc.Read(part1)
	if err != nil || string(part1[:n]) != "RFB " {
		t.Fatalf("part1 Read = (%q, %v)", string(part1[:n]), err)
	}
	if bc.direct.Load() {
		t.Fatalf("expected direct == false before residual bytes finish draining")
	}
	if tracked.readCalls.Load() != callsBeforeDrain {
		t.Fatalf("expected 0 underlying Read calls while draining buffer")
	}

	// Drain remaining residual bytes ("003.008\n"): must release pooled reader immediately.
	part2 := make([]byte, 8)
	n, err = bc.Read(part2)
	if err != nil || string(part2[:n]) != "003.008\n" {
		t.Fatalf("part2 Read = (%q, %v)", string(part2[:n]), err)
	}
	if !bc.direct.Load() {
		t.Fatalf("expected direct == true immediately once Buffered() == 0")
	}
	bc.mu.Lock()
	rAfterDrain := bc.r
	bc.mu.Unlock()
	if rAfterDrain != nil {
		t.Fatalf("expected pooled bufio.Reader released to nil after draining")
	}

	// Subsequent large Read must pass caller's 64 KiB slice directly to underlying Conn
	// (NOT bufio's 4 KiB internal buffer).
	largePayload := bytes.Repeat([]byte{0xab}, 64<<10)
	go func() {
		_, _ = serverSide.Write(largePayload)
	}()
	callerBuf := make([]byte, 64<<10)
	n, err = bc.Read(callerBuf)
	if err != nil || n != len(largePayload) {
		t.Fatalf("direct Read = (%d, %v), want (%d, nil)", n, err, len(largePayload))
	}
	if got := tracked.lastReadLen.Load(); got != 64<<10 {
		t.Fatalf("underlying Read received slice len %d, want caller 65536 (zero bufio copy)", got)
	}
}

func TestBufferedConnConcurrentReadAndCloseRaceFree(t *testing.T) {
	for iter := 0; iter < 20; iter++ {
		c1, c2 := net.Pipe()
		withResidual := iter%2 == 0
		if withResidual {
			go func() {
				_, _ = c2.Write([]byte("OK\nresidual-bytes-in-buffer"))
			}()
		}
		var br *bufio.Reader
		if withResidual {
			br = acquireVsockReader(c1)
			_, _ = br.ReadString('\n')
		} else {
			br = acquireVsockReader(c1)
		}
		bc := newBufferedConn(c1, br, true)

		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			buf := make([]byte, 7)
			for {
				if _, err := bc.Read(buf); err != nil {
					return
				}
			}
		}()
		go func() {
			defer wg.Done()
			_ = bc.Close()
			_ = bc.Close()
		}()
		wg.Wait()
		_ = c2.Close()

		bc.mu.Lock()
		leakedReader := bc.r
		bc.mu.Unlock()
		if leakedReader != nil {
			t.Fatalf("iter %d: expected bc.r == nil after Close", iter)
		}
	}
}

func TestSetVsockReverseTargetKeepAliveAndDialGuestTCPViaVsock(t *testing.T) {
	tmpDir, err := os.MkdirTemp("/tmp", "lb-vsock-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(tmpDir) })

	startMockHASock := func(name string, acceptCounter *atomic.Int32, lastTarget *atomic.Value) string {
		sockPath := filepath.Join(tmpDir, name)
		ln, err := net.Listen("unix", sockPath)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = ln.Close() })

		mux := http.NewServeMux()
		mux.HandleFunc("/v1/vsock/reverse-target", func(w http.ResponseWriter, r *http.Request) {
			var body struct {
				HostAddr string `json:"host_addr"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			lastTarget.Store(body.HostAddr)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		})
		mux.HandleFunc("/v1/vsock/connect", func(w http.ResponseWriter, r *http.Request) {
			hj, ok := w.(http.Hijacker)
			if !ok {
				http.Error(w, "no hijack", http.StatusInternalServerError)
				return
			}
			conn, rw, err := hj.Hijack()
			if err != nil {
				return
			}
			defer conn.Close()
			_, _ = rw.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: ladybox-vsock\r\n\r\n")
			_ = rw.Flush()
			targetLine, err := rw.ReadString('\n')
			if err != nil {
				return
			}
			// Send OK\n and immediate greeting payload coalesced in one write.
			_, _ = conn.Write([]byte("OK\nCONNECTED:" + strings.TrimSpace(targetLine) + "\n"))
			_, _ = io.Copy(conn, rw)
		})

		srv := &http.Server{
			Handler: mux,
			ConnState: func(_ net.Conn, st http.ConnState) {
				if st == http.StateNew {
					acceptCounter.Add(1)
				}
			},
		}
		go func() { _ = srv.Serve(ln) }()
		t.Cleanup(func() { _ = srv.Close() })
		return sockPath
	}

	var acceptsA, acceptsB atomic.Int32
	var targetA, targetB atomic.Value
	sockA := startMockHASock("a.sock", &acceptsA, &targetA)
	sockB := startMockHASock("b.sock", &acceptsB, &targetB)

	for i := 0; i < 4; i++ {
		addr := fmt.Sprintf("127.0.0.1:%d", 41000+i)
		if err := SetVsockReverseTarget(context.Background(), sockA, addr); err != nil {
			t.Fatalf("SetVsockReverseTarget(sockA, %d): %v", i, err)
		}
	}
	if err := SetVsockReverseTarget(context.Background(), sockB, "127.0.0.1:52000"); err != nil {
		t.Fatalf("SetVsockReverseTarget(sockB): %v", err)
	}
	if got := acceptsA.Load(); got != 1 {
		t.Fatalf("expected HTTP keep-alive to reuse 1 connection on sockA across 4 calls, got %d", got)
	}
	if got := acceptsB.Load(); got != 1 {
		t.Fatalf("expected 1 connection on sockB, got %d", got)
	}
	if targetA.Load() != "127.0.0.1:41003" || targetB.Load() != "127.0.0.1:52000" {
		t.Fatalf("unexpected reverse targets: A=%v B=%v", targetA.Load(), targetB.Load())
	}

	stream, err := DialGuestTCPViaVsock(context.Background(), sockA, "127.0.0.1:15900")
	if err != nil {
		t.Fatalf("DialGuestTCPViaVsock failed: %v", err)
	}
	defer stream.Close()

	wantBanner := "CONNECTED:127.0.0.1:15900\n"
	gotBanner := make([]byte, len(wantBanner))
	if _, err := io.ReadFull(stream, gotBanner); err != nil {
		t.Fatalf("read coalesced banner: %v", err)
	}
	if string(gotBanner) != wantBanner {
		t.Fatalf("banner = %q, want %q", string(gotBanner), wantBanner)
	}

	bc, ok := stream.(*bufferedConn)
	if !ok || !bc.direct.Load() {
		t.Fatalf("expected DialGuestTCPViaVsock stream to switch to direct passthrough once banner drained")
	}

	echoPayload := []byte("zero-copy-passthrough-echo")
	if _, err := stream.Write(echoPayload); err != nil {
		t.Fatalf("write echo: %v", err)
	}
	gotEcho := make([]byte, len(echoPayload))
	if _, err := io.ReadFull(stream, gotEcho); err != nil {
		t.Fatalf("read echo: %v", err)
	}
	if !bytes.Equal(gotEcho, echoPayload) {
		t.Fatalf("echo = %q, want %q", string(gotEcho), string(echoPayload))
	}
}

func TestVsockSCMRightsZeroRelayPassAndFallbacks(t *testing.T) {
	tmpDir, err := os.MkdirTemp("/tmp", "vz-scm-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(tmpDir) })

	// Simulated guest vsock endpoint using real AF_UNIX SOCK_STREAM socketpairs.
	bridge := NewVsockBridge(nil, nil)
	defer bridge.Close()

	var dialFDCalls atomic.Int32
	bridge.dialFDFn = func(ctx context.Context, port uint32) (int, error) {
		dialFDCalls.Add(1)
		fds, spErr := unix.Socketpair(unix.AF_UNIX, unix.SOCK_STREAM, 0)
		if spErr != nil {
			return -1, spErr
		}
		unix.CloseOnExec(fds[0])
		unix.CloseOnExec(fds[1])
		guestFile := os.NewFile(uintptr(fds[1]), "mock-guest-vsock")
		guestConn, fcErr := net.FileConn(guestFile)
		_ = guestFile.Close()
		if fcErr != nil {
			_ = unix.Close(fds[0])
			return -1, fcErr
		}
		go func(c net.Conn, p uint32) {
			defer c.Close()
			_, _ = fmt.Fprintf(c, "PORT=%d\n", p)
			_, _ = io.Copy(c, c)
		}(guestConn, port)
		return fds[0], nil
	}

	// 1. Unix ha.sock end-to-end SCM_RIGHTS zero-relay FD passing.
	sockPath := filepath.Join(tmpDir, HostAgentSock)
	rawLn, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	var activeHASockConns atomic.Int32
	ln := &trackingListener{
		Listener: rawLn,
		onOpen:   func() { activeHASockConns.Add(1) },
		onClose:  func() { activeHASockConns.Add(-1) },
	}
	defer ln.Close()

	mux := http.NewServeMux()
	mux.HandleFunc("/v1/vsock/connect", bridge.HandleConnectHTTP)
	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	conn, err := DialVsockViaHASock(context.Background(), sockPath, VsockPortRPC)
	if err != nil {
		t.Fatalf("DialVsockViaHASock (SCM_RIGHTS) failed: %v", err)
	}
	defer conn.Close()

	// Verify ha.sock carrier connection was closed immediately while direct vsock stream stays alive!
	deadline := time.Now().Add(time.Second)
	for activeHASockConns.Load() > 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if got := activeHASockConns.Load(); got != 0 {
		t.Fatalf("expected 0 resident ha.sock connections after SCM_RIGHTS pass, got %d", got)
	}

	br := bufio.NewReader(conn)
	hdr, err := br.ReadString('\n')
	if err != nil || hdr != "PORT=9001\n" {
		t.Fatalf("unexpected direct stream header: %q (err=%v)", hdr, err)
	}
	payload := bytes.Repeat([]byte("scm-rights-zero-copy-"), 4096)
	go func() { _, _ = conn.Write(payload) }()
	got := make([]byte, len(payload))
	if _, err := io.ReadFull(br, got); err != nil || !bytes.Equal(got, payload) {
		t.Fatalf("direct SCM_RIGHTS roundtrip mismatch: err=%v", err)
	}

	// 2. Fallback on non-Unix TCP transport (httptest.Server) with identical HandleConnectHTTP + dialVsockOverConn.
	tcpSrv := httptest.NewServer(http.HandlerFunc(bridge.HandleConnectHTTP))
	defer tcpSrv.Close()

	tcpRaw, err := net.Dial("tcp", tcpSrv.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	fallbackConn, err := dialVsockOverConn(context.Background(), tcpRaw, VsockPortPTY)
	if err != nil {
		t.Fatalf("non-Unix TCP fallback failed: %v", err)
	}
	defer fallbackConn.Close()

	fbReader := bufio.NewReader(fallbackConn)
	fbHdr, err := fbReader.ReadString('\n')
	if err != nil || fbHdr != "PORT=9003\n" {
		t.Fatalf("unexpected TCP fallback header: %q (err=%v)", fbHdr, err)
	}

	// 3. Orphan FD leak guard: extra FDs or zero-byte/error ReadMsgUnix must close received FDs promptly.
	t.Run("orphan_fd_closed_on_extra_rights_or_missing_fd", func(t *testing.T) {
		sp, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_STREAM, 0)
		if err != nil {
			t.Fatal(err)
		}
		cFile := os.NewFile(uintptr(sp[0]), "c")
		sFile := os.NewFile(uintptr(sp[1]), "s")
		ucClient, _ := net.FileConn(cFile)
		ucServer, _ := net.FileConn(sFile)
		_ = cFile.Close()
		_ = sFile.Close()
		defer ucClient.Close()
		defer ucServer.Close()

		// Send 2 FDs in a single SCM_RIGHTS message; second FD must be closed immediately by receiver.
		fdPair1, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_STREAM, 0)
		if err != nil {
			t.Fatal(err)
		}
		fdPair2, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_STREAM, 0)
		if err != nil {
			t.Fatal(err)
		}
		defer unix.Close(fdPair1[1])
		defer unix.Close(fdPair2[1])

		rights := unix.UnixRights(fdPair1[0], fdPair2[0])
		_, _, err = ucServer.(*net.UnixConn).WriteMsgUnix([]byte{1}, rights, nil)
		_ = unix.Close(fdPair1[0])
		_ = unix.Close(fdPair2[0])
		if err != nil {
			t.Fatal(err)
		}

		keptFD, err := receiveVsockSCMFD(ucClient.(*net.UnixConn))
		if err != nil {
			t.Fatalf("receiveVsockSCMFD failed: %v", err)
		}
		defer unix.Close(keptFD)

		// Peer of fdPair2[1] must observe immediate EOF because orphan fdPair2[0] copy was closed!
		p2Peer := os.NewFile(uintptr(fdPair2[1]), "p2-peer")
		p2Conn, _ := net.FileConn(p2Peer)
		_ = p2Peer.Close()
		defer p2Conn.Close()
		_ = p2Conn.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
		var one [1]byte
		if _, rErr := p2Conn.Read(one[:]); rErr != io.EOF {
			t.Fatalf("expected extra received FD to be closed (EOF on peer), got err=%v", rErr)
		}
	})
}

func TestMultiPortVsockReverseTargetsIsolationAndForwarding(t *testing.T) {
	tmpDir, err := os.MkdirTemp("/tmp", "vz-rev-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(tmpDir) })

	// Start two independent host loopback servers: HostBridge (18970) and MaintBridge (18961).
	startEchoTagServer := func(tag string) string {
		ln, lErr := net.Listen("tcp", "127.0.0.1:0")
		if lErr != nil {
			t.Fatal(lErr)
		}
		t.Cleanup(func() { _ = ln.Close() })
		go func() {
			for {
				c, aErr := ln.Accept()
				if aErr != nil {
					return
				}
				go func(conn net.Conn) {
					defer conn.Close()
					_, _ = io.WriteString(conn, tag+"\n")
				}(c)
			}
		}()
		return ln.Addr().String()
	}

	hostBridgeAddr := startEchoTagServer("HOSTBRIDGE-18970")
	maintBridgeAddr := startEchoTagServer("MAINTBRIDGE-18961")

	bridge := NewVsockBridge(nil, nil)
	defer bridge.Close()

	sockPath := filepath.Join(tmpDir, HostAgentSock)
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	mux := http.NewServeMux()
	mux.HandleFunc("/v1/vsock/reverse-target", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			VsockPort uint32 `json:"vsock_port"`
			HostAddr  string `json:"host_addr"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		port := req.VsockPort
		if port == 0 {
			port = VsockPortHostBridge
		}
		if err := bridge.SetReverseTargetForPort(port, req.HostAddr); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"vsock_port":      port,
			"host_addr":       bridge.ReverseTargetForPort(port),
			"reverse_targets": bridge.ReverseTargets(),
		})
	})
	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	// Set default 18970 via SetVsockReverseTarget and 18961 via SetVsockReverseTargetForPort(instDir, ...).
	if err := SetVsockReverseTarget(context.Background(), sockPath, hostBridgeAddr); err != nil {
		t.Fatalf("SetVsockReverseTarget(18970): %v", err)
	}
	if err := SetVsockReverseTargetForPort(tmpDir, VsockPortMaintBridge, maintBridgeAddr); err != nil {
		t.Fatalf("SetVsockReverseTargetForPort(18961): %v", err)
	}

	if got := bridge.ReverseTarget(); got != hostBridgeAddr {
		t.Fatalf("ReverseTarget(18970) = %q, want %q", got, hostBridgeAddr)
	}
	if got := bridge.ReverseTargetForPort(VsockPortMaintBridge); got != maintBridgeAddr {
		t.Fatalf("ReverseTargetForPort(18961) = %q, want %q", got, maintBridgeAddr)
	}

	// Verify live FD forwarding for both ports concurrently without cross-talk.
	verifyPortForward := func(port uint32, wantLine string) {
		sp, spErr := unix.Socketpair(unix.AF_UNIX, unix.SOCK_STREAM, 0)
		if spErr != nil {
			t.Fatal(spErr)
		}
		clientFile := os.NewFile(uintptr(sp[0]), "guest-rev")
		clientConn, fcErr := net.FileConn(clientFile)
		_ = clientFile.Close()
		if fcErr != nil {
			_ = unix.Close(sp[1])
			t.Fatal(fcErr)
		}
		defer clientConn.Close()

		var fwdDone sync.WaitGroup
		fwdDone.Add(1)
		go func() {
			defer fwdDone.Done()
			bridge.forwardReverseFD(port, sp[1])
		}()
		line, rErr := bufio.NewReader(clientConn).ReadString('\n')
		_ = clientConn.Close()
		fwdDone.Wait()
		if rErr != nil || strings.TrimSpace(line) != wantLine {
			t.Fatalf("reverse port %d got %q (err=%v), want %q", port, line, rErr, wantLine)
		}
	}
	verifyPortForward(VsockPortHostBridge, "HOSTBRIDGE-18970")
	verifyPortForward(VsockPortMaintBridge, "MAINTBRIDGE-18961")

	// Clearing 18961 must NEVER clear 18970!
	if err := SetVsockReverseTargetForPort(tmpDir, VsockPortMaintBridge, ""); err != nil {
		t.Fatalf("clear 18961 failed: %v", err)
	}
	if bridge.ReverseTargetForPort(VsockPortMaintBridge) != "" {
		t.Fatalf("expected 18961 target cleared")
	}
	if bridge.ReverseTarget() != hostBridgeAddr {
		t.Fatalf("clearing 18961 clobbered 18970 target: got %q", bridge.ReverseTarget())
	}
	verifyPortForward(VsockPortHostBridge, "HOSTBRIDGE-18970")
}

type trackingListener struct {
	net.Listener
	onOpen  func()
	onClose func()
}

func (l *trackingListener) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	if l.onOpen != nil {
		l.onOpen()
	}
	return &trackingConn{Conn: c, onClose: l.onClose}, nil
}

type trackingConn struct {
	net.Conn
	closeOnce sync.Once
	onClose   func()
}

func (c *trackingConn) Unwrap() net.Conn {
	return c.Conn
}

func (c *trackingConn) Close() error {
	err := c.Conn.Close()
	c.closeOnce.Do(func() {
		if c.onClose != nil {
			c.onClose()
		}
	})
	return err
}

func TestCriticalCompactHookDropsGuestCachesWithCooldownAndBalloonLinkage(t *testing.T) {
	const (
		mib     = uint64(1 << 20)
		gib     = uint64(1 << 30)
		maximum = 8 * gib
	)

	var (
		prepareCalls atomic.Int32
		hangPrepare  atomic.Bool
		failPrepare  atomic.Bool
		cachesFreed  atomic.Bool
	)

	rpc := newPersistentVsockRPC(func(context.Context) (net.Conn, error) {
		clientConn, serverConn := net.Pipe()
		go func() {
			defer serverConn.Close()
			sc := bufio.NewScanner(serverConn)
			for sc.Scan() {
				var req guestd.Request
				if err := json.Unmarshal(sc.Bytes(), &req); err != nil {
					return
				}
				switch req.Method {
				case "system.prepare_suspend":
					prepareCalls.Add(1)
					if hangPrepare.Load() {
						time.Sleep(4 * time.Second)
						return
					}
					if failPrepare.Load() {
						resp, _ := json.Marshal(guestd.Response{ID: req.ID, OK: false, Error: "drop_caches busy"})
						_, _ = serverConn.Write(append(resp, '\n'))
						continue
					}
					cachesFreed.Store(true)
					res, _ := json.Marshal(guestd.PrepareSuspendResult{Synced: true, CachesDropped: true})
					resp, _ := json.Marshal(guestd.Response{ID: req.ID, OK: true, Result: res})
					_, _ = serverConn.Write(append(resp, '\n'))
				case "resources.sample":
					// Before PrepareSuspend: 4.5 GiB clean PageCache masks available RAM (Available = 2.0 GiB).
					// After PrepareSuspend drops clean PageCache: Available jumps to 6.5 GiB!
					availKiB := uint64(2 * 1024 * 1024)
					if cachesFreed.Load() {
						availKiB = 6*1024*1024 + 512*1024
					}
					raw := fmt.Sprintf(
						"MemTotal: 8257536\nMemAvailable: %d\nSwapTotal: 0\nSwapFree: 0\noom_kill 0\nballoon_inflate 0\nballoon_deflate 0\nsome avg10=0.00 avg60=0.00 avg300=0.00 total=0\ncpu 100 0 50 900 10 0 0 0 0 0\nboot 12345678-1234-1234-1234-123456789012\npage_size 4096\n",
						availKiB,
					)
					res, _ := json.Marshal(guestd.ResourcesSampleResult{Raw: raw})
					resp, _ := json.Marshal(guestd.Response{ID: req.ID, OK: true, Result: res})
					_, _ = serverConn.Write(append(resp, '\n'))
				}
			}
		}()
		return clientConn, nil
	})
	defer rpc.Close()

	var nowMu sync.Mutex
	curNow := time.Date(2026, 12, 3, 0, 0, 0, 0, time.UTC)
	advanceNow := func(d time.Duration) {
		nowMu.Lock()
		curNow = curNow.Add(d)
		nowMu.Unlock()
	}
	hook := newCriticalCompactHook(rpc, func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return curNow
	})

	dir := t.TempDir()
	evCh := make(chan int, 4)
	var curLevel atomic.Int32
	curLevel.Store(host.MemoryPressureNormal)
	targets := make(chan uint64, 4)

	stop := cage.StartResourceManagerWithOptions(
		context.Background(),
		dir,
		maximum,
		4,
		rpc.ReadGuestResources,
		func(_ context.Context, target uint64) error {
			select {
			case targets <- target:
			default:
			}
			return nil
		},
		cage.WithMemoryPressureSource(
			func() int { return int(curLevel.Load()) },
			func(ctx context.Context) <-chan int {
				out := make(chan int, 4)
				go func() {
					defer close(out)
					for {
						select {
						case <-ctx.Done():
							return
						case v := <-evCh:
							out <- v
						}
					}
				}()
				return out
			},
		),
		cage.WithCriticalCompactHook(hook),
	)
	defer stop()

	// 1. Trigger Critical pressure: PrepareSuspend runs FIRST, freeing guest PageCache so balloon compacts to 1920 MiB!
	curLevel.Store(host.MemoryPressureCritical)
	evCh <- host.MemoryPressureCritical

	select {
	case got := <-targets:
		want := 1792 * mib // 1792 MiB (without PageCache drop, target could not go below 6400 MiB!)
		if got != want {
			t.Fatalf("critical target after page-cache drop = %d MiB, want %d MiB", got>>20, want>>20)
		}
	case <-time.After(1500 * time.Millisecond):
		t.Fatal("StartResourceManagerWithOptions did not compact balloon on Critical pressure")
	}
	if prepareCalls.Load() != 1 {
		t.Fatalf("expected 1 PrepareSuspend RPC call on initial Critical event, got %d", prepareCalls.Load())
	}

	// 2. Cooldown debounce (<30s): direct hook calls within 30s must NOT re-invoke PrepareSuspend.
	advanceNow(10 * time.Second)
	if err := hook(context.Background()); err != nil {
		t.Fatalf("debounced hook returned error: %v", err)
	}
	advanceNow(19 * time.Second) // total 29s < 30s
	if err := hook(context.Background()); err != nil {
		t.Fatalf("debounced hook at 29s returned error: %v", err)
	}
	if prepareCalls.Load() != 1 {
		t.Fatalf("expected 30s cooldown to suppress repeat PrepareSuspend, got %d calls", prepareCalls.Load())
	}

	// 3. Cooldown elapsed (>=30s): next call invokes PrepareSuspend, and ignores RPC errors cleanly.
	advanceNow(2 * time.Second) // total 31s >= 30s
	failPrepare.Store(true)
	if err := hook(context.Background()); err != nil {
		t.Fatalf("hook should ignore PrepareSuspend errors, got %v", err)
	}
	if prepareCalls.Load() != 2 {
		t.Fatalf("expected PrepareSuspend invoked after >=30s cooldown, got %d", prepareCalls.Load())
	}

	// 4. Timeout bound (2s) & non-deadlocking shutdown: hanging guestd RPC returns within ~2s without blocking stop().
	failPrepare.Store(false)
	hangPrepare.Store(true)
	advanceNow(31 * time.Second)
	start := time.Now()
	if err := hook(context.Background()); err != nil {
		t.Fatalf("hanging hook returned error: %v", err)
	}
	if elapsed := time.Since(start); elapsed > 3200*time.Millisecond {
		t.Fatalf("expected 2s timeout on PrepareSuspend, took %v", elapsed)
	}
}

func TestResilientGuestResourceReaderTriggersRecoveryWithCooldown(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	var nowMu sync.Mutex
	curNow := time.Date(2026, 12, 3, 10, 0, 0, 0, time.UTC)
	nowFn := func() time.Time {
		nowMu.Lock()
		defer nowMu.Unlock()
		return curNow
	}
	advanceNow := func(d time.Duration) {
		nowMu.Lock()
		curNow = curNow.Add(d)
		nowMu.Unlock()
	}

	var shouldFail atomic.Bool
	shouldFail.Store(true)
	var recoverCalls atomic.Int32
	recoveredCh := make(chan struct{}, 4)

	reader := newResilientGuestResourceReader(
		ctx,
		func(context.Context, string) ([]byte, error) {
			if shouldFail.Load() {
				return nil, errors.New("connection reset by peer")
			}
			return []byte("ok"), nil
		},
		func(context.Context) error {
			recoverCalls.Add(1)
			recoveredCh <- struct{}{}
			return nil
		},
		3,
		45*time.Second,
		nowFn,
		nil,
	)

	// Failures 1 & 2 stay below threshold (3).
	for i := 0; i < 2; i++ {
		if _, err := reader(ctx, "probe"); err == nil {
			t.Fatalf("call %d unexpectedly succeeded", i+1)
		}
	}
	time.Sleep(30 * time.Millisecond)
	if recoverCalls.Load() != 0 {
		t.Fatalf("expected 0 recovery calls before threshold, got %d", recoverCalls.Load())
	}

	// Failure 3 triggers recovery once.
	if _, err := reader(ctx, "probe"); err == nil {
		t.Fatal("call 3 unexpectedly succeeded")
	}
	select {
	case <-recoveredCh:
	case <-time.After(time.Second):
		t.Fatal("expected automatic recovery on 3rd consecutive failure")
	}

	// Subsequent failures within 45s cooldown must NOT retrigger recovery.
	advanceNow(20 * time.Second)
	for i := 0; i < 3; i++ {
		_, _ = reader(ctx, "probe")
	}
	time.Sleep(30 * time.Millisecond)
	if recoverCalls.Load() != 1 {
		t.Fatalf("expected cooldown to suppress duplicate recovery, got %d calls", recoverCalls.Load())
	}

	// A successful probe resets the consecutive failure counter.
	shouldFail.Store(false)
	if data, err := reader(ctx, "probe"); err != nil || string(data) != "ok" {
		t.Fatalf("expected healthy probe to succeed, got data=%q err=%v", data, err)
	}

	// After cooldown elapses, failures 1 & 2 do not trigger recovery until the 3rd consecutive failure.
	advanceNow(30 * time.Second)
	shouldFail.Store(true)
	_, _ = reader(ctx, "probe")
	_, _ = reader(ctx, "probe")
	time.Sleep(30 * time.Millisecond)
	if recoverCalls.Load() != 1 {
		t.Fatalf("expected counter reset after success, got %d recovery calls", recoverCalls.Load())
	}
	_, _ = reader(ctx, "probe")
	select {
	case <-recoveredCh:
	case <-time.After(time.Second):
		t.Fatal("expected second automatic recovery after cooldown and 3 new failures")
	}
}

func TestVsockBridgeConcurrentDialBindAndCloseNoHandleUAF(t *testing.T) {
	for iter := 0; iter < 50; iter++ {
		var (
			dummyVM       int
			dummyQueue    int
			dummyListener int
			dummyDelegate int
		)
		var (
			handlesReleased  atomic.Bool
			listenerReleased atomic.Bool
			uafObserved      atomic.Bool
			boundMu          sync.Mutex
			boundPorts       = make(map[uint32]struct{})
			tornDownMu       sync.Mutex
			tornDownPorts    = make(map[uint32]struct{})
		)

		b := NewVsockBridge(nil, nil)
		b.vmPtr = unsafe.Pointer(&dummyVM)
		b.queuePtr = unsafe.Pointer(&dummyQueue)
		b.listenerPtr = unsafe.Pointer(&dummyListener)
		b.delegatePtr = unsafe.Pointer(&dummyDelegate)

		// Slow dial state verifies Close() is NOT blocked by in-flight dial waits
		// while still synchronizing handle retain/enqueue under b.mu.RLock.
		dialEntered := make(chan struct{}, 16)
		b.startConnectFn = func(vmPtr, queuePtr unsafe.Pointer, port uint32) *vsockDialState {
			if handlesReleased.Load() || vmPtr == nil || queuePtr == nil {
				uafObserved.Store(true)
			}
			st := &vsockDialState{ch: make(chan vsockFDResult, 1)}
			select {
			case dialEntered <- struct{}{}:
			default:
			}
			// Do not complete immediately on port 9001 so waitVsockDialState blocks until ctx cancel.
			if port != 9001 {
				st.ch <- vsockFDResult{fd: -1, err: errors.New("synthetic connect failure")}
			}
			return st
		}
		b.bindListenerPortFn = func(vmPtr, queuePtr, listenerPtr unsafe.Pointer, port uint32) error {
			if handlesReleased.Load() || listenerReleased.Load() || vmPtr == nil || queuePtr == nil || listenerPtr == nil {
				uafObserved.Store(true)
			}
			boundMu.Lock()
			boundPorts[port] = struct{}{}
			boundMu.Unlock()
			return nil
		}
		b.teardownListenerFn = func(vmPtr, queuePtr, listenerPtr, delegatePtr unsafe.Pointer, ports []uint32, _ cgo.Handle) {
			if handlesReleased.Load() {
				uafObserved.Store(true)
			}
			tornDownMu.Lock()
			for _, p := range ports {
				tornDownPorts[p] = struct{}{}
			}
			tornDownMu.Unlock()
			listenerReleased.Store(true)
		}
		b.releaseHandlesFn = func(vmPtr, queuePtr unsafe.Pointer) {
			handlesReleased.Store(true)
		}

		slowCtx, cancelSlow := context.WithCancel(context.Background())
		var wg sync.WaitGroup

		// Launch one blocking dial first so it is waiting on st.ch when Close runs.
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = b.DialFD(slowCtx, 9001)
		}()
		select {
		case <-dialEntered:
		case <-time.After(time.Second):
			cancelSlow()
			t.Fatal("timed out waiting for slow dial to enqueue")
		}

		// Hammer concurrent DialFD + SetReverseTargetForPort while Close() tears down.
		for g := 0; g < 4; g++ {
			port := uint32(19000 + g)
			wg.Add(2)
			go func(p uint32) {
				defer wg.Done()
				for i := 0; i < 8; i++ {
					_ = b.SetReverseTargetForPort(p+uint32(i*10), "127.0.0.1:18080")
				}
			}(port)
			go func(p uint32) {
				defer wg.Done()
				for i := 0; i < 8; i++ {
					_, _ = b.DialFD(context.Background(), p)
				}
			}(port)
		}

		closeDone := make(chan struct{})
		go func() {
			b.Close()
			close(closeDone)
		}()

		// Close must finish promptly even though the slow DialFD is still blocked on st.ch.
		select {
		case <-closeDone:
		case <-time.After(2 * time.Second):
			cancelSlow()
			t.Fatal("VsockBridge.Close() blocked on waiting DialFD")
		}
		cancelSlow()
		wg.Wait()

		if uafObserved.Load() {
			t.Fatalf("iter %d: observed CGo handle use after teardown/release", iter)
		}
		boundMu.Lock()
		tornDownMu.Lock()
		for p := range boundPorts {
			if _, ok := tornDownPorts[p]; !ok {
				t.Fatalf("iter %d: bound port %d missing from teardown snapshot (%v)", iter, p, tornDownPorts)
			}
		}
		tornDownMu.Unlock()
		boundMu.Unlock()
	}
}

type syncLogBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncLogBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncLogBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func TestVsockBridgeReverseConcurrencyLimitAndCloseTeardown(t *testing.T) {
	hostLn, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer hostLn.Close()

	var (
		hostConnsMu sync.Mutex
		hostConns   []net.Conn
		acceptedCh  = make(chan struct{}, 16)
	)
	go func() {
		for {
			c, aErr := hostLn.Accept()
			if aErr != nil {
				return
			}
			hostConnsMu.Lock()
			hostConns = append(hostConns, c)
			hostConnsMu.Unlock()
			acceptedCh <- struct{}{}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = io.Copy(io.Discard, conn)
			}(c)
		}
	}()
	t.Cleanup(func() {
		hostConnsMu.Lock()
		for _, c := range hostConns {
			_ = c.Close()
		}
		hostConnsMu.Unlock()
	})

	var logBuf syncLogBuffer
	logger := slog.New(slog.NewTextHandler(&logBuf, &slog.HandlerOptions{Level: slog.LevelWarn}))
	bridge := NewVsockBridge(nil, logger)
	bridge.maxReverseConnsOverride = 3
	if err := bridge.SetReverseTarget(hostLn.Addr().String()); err != nil {
		t.Fatal(err)
	}

	openGuestPair := func() (net.Conn, int) {
		t.Helper()
		sp, spErr := unix.Socketpair(unix.AF_UNIX, unix.SOCK_STREAM, 0)
		if spErr != nil {
			t.Fatal(spErr)
		}
		f := os.NewFile(uintptr(sp[0]), "guest-side")
		c, fcErr := net.FileConn(f)
		_ = f.Close()
		if fcErr != nil {
			_ = unix.Close(sp[1])
			t.Fatal(fcErr)
		}
		return c, sp[1]
	}

	// 1. Open 3 concurrent reverse connections up to the cap; all 3 connect cleanly.
	var activeGuest []net.Conn
	for i := 0; i < 3; i++ {
		gc, hostSideFD := openGuestPair()
		activeGuest = append(activeGuest, gc)
		bridge.acceptReverseFD(VsockPortHostBridge, hostSideFD)
		select {
		case <-acceptedCh:
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out waiting for reverse conn %d to connect", i)
		}
	}
	t.Cleanup(func() {
		for _, c := range activeGuest {
			_ = c.Close()
		}
	})

	// 2. Exceeding maxReverseConns must immediately close incoming FDs and log rate-limited warnings.
	for i := 0; i < 3; i++ {
		gc, hostSideFD := openGuestPair()
		bridge.acceptReverseFD(VsockPortHostBridge, hostSideFD)
		_ = gc.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
		buf := make([]byte, 1)
		if _, rErr := gc.Read(buf); !errors.Is(rErr, io.EOF) {
			_ = gc.Close()
			t.Fatalf("over-limit conn %d expected immediate EOF, got %v", i, rErr)
		}
		_ = gc.Close()
	}
	logs := logBuf.String()
	if got := strings.Count(logs, "vsock reverse connection limit reached"); got != 1 {
		t.Fatalf("expected 1 rate-limited warning for 3 rapid over-limit rejections, got %d (logs=%q)", got, logs)
	}

	// 3. Closing VsockBridge must cancel ctx and close all active reverse connections promptly.
	bridge.Close()
	for i, gc := range activeGuest {
		_ = gc.SetReadDeadline(time.Now().Add(time.Second))
		buf := make([]byte, 1)
		if _, rErr := gc.Read(buf); rErr == nil {
			t.Fatalf("active reverse conn %d still open after VsockBridge.Close()", i)
		}
	}

	// Wait briefly for reverse goroutines to finish releasing slots.
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		bridge.mu.RLock()
		slots := bridge.activeReverseSlots
		conns := len(bridge.activeReverseConns)
		bridge.mu.RUnlock()
		if slots == 0 && conns == 0 {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	bridge.mu.RLock()
	t.Fatalf("expected 0 active reverse slots/conns after Close, got slots=%d conns=%d", bridge.activeReverseSlots, len(bridge.activeReverseConns))
	bridge.mu.RUnlock()
}

func TestVsockDialRegistryCancelLateCallbackAndConcurrentRace(t *testing.T) {
	newPair := func() (peer net.Conn, dupFD int) {
		t.Helper()
		sp, err := unix.Socketpair(unix.AF_UNIX, unix.SOCK_STREAM, 0)
		if err != nil {
			t.Fatal(err)
		}
		f := os.NewFile(uintptr(sp[0]), "peer")
		c, err := net.FileConn(f)
		_ = f.Close()
		if err != nil {
			_ = unix.Close(sp[1])
			t.Fatal(err)
		}
		return c, sp[1]
	}

	reg := &vsockDialRegistry{pending: make(map[uintptr]*vsockDialState)}

	// 1. Normal completion delivers FD and clears registry.
	st1 := &vsockDialState{ch: make(chan vsockFDResult, 1)}
	tok1 := reg.register(st1)
	peer1, fd1 := newPair()
	defer peer1.Close()
	completeVsockConnectToken(reg, tok1, fd1, 0, "")
	gotFD, err := waitVsockDialState(context.Background(), st1)
	if err != nil || gotFD != fd1 {
		t.Fatalf("normal wait = (%d, %v), want (%d, nil)", gotFD, err, fd1)
	}
	_ = unix.Close(gotFD)
	if reg.len() != 0 {
		t.Fatalf("expected empty registry after normal completion, got %d", reg.len())
	}

	// 2. Abandoned dial (C callback never fires) reclaims entry immediately on ctx cancel.
	st2 := &vsockDialState{ch: make(chan vsockFDResult, 1)}
	tok2 := reg.register(st2)
	ctx2, cancel2 := context.WithCancel(context.Background())
	cancel2()
	if fd, wErr := waitVsockDialState(ctx2, st2); !errors.Is(wErr, context.Canceled) || fd != -1 {
		t.Fatalf("canceled wait = (%d, %v), want (-1, context.Canceled)", fd, wErr)
	}
	if reg.len() != 0 {
		t.Fatalf("expected registry reclaimed immediately on cancel, got %d", reg.len())
	}

	// 3. Late and duplicate C callbacks after abandon must NOT panic and MUST close the late FD.
	for attempt := 0; attempt < 2; attempt++ {
		latePeer, lateFD := newPair()
		completeVsockConnectToken(reg, tok2, lateFD, 0, "")
		_ = latePeer.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
		if _, rErr := latePeer.Read(make([]byte, 1)); !errors.Is(rErr, io.EOF) {
			_ = latePeer.Close()
			t.Fatalf("late callback %d did not close late FD: read err=%v", attempt, rErr)
		}
		_ = latePeer.Close()
	}

	// 4. Bridge Close() unblocks waiting DialFD immediately and reclaims its registry token.
	var dummyVM, dummyQueue int
	b := NewVsockBridge(nil, nil)
	b.vmPtr = unsafe.Pointer(&dummyVM)
	b.queuePtr = unsafe.Pointer(&dummyQueue)
	b.releaseHandlesFn = func(_, _ unsafe.Pointer) {}
	var tok4 atomic.Uint64
	b.startConnectFn = func(_, _ unsafe.Pointer, _ uint32) *vsockDialState {
		st := &vsockDialState{ch: make(chan vsockFDResult, 1)}
		tok4.Store(uint64(reg.register(st)))
		return st
	}
	dialErrCh := make(chan error, 1)
	go func() {
		_, dErr := b.DialFD(context.Background(), 9001)
		dialErrCh <- dErr
	}()
	deadline := time.Now().Add(time.Second)
	for tok4.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if tok4.Load() == 0 {
		t.Fatal("timed out waiting for DialFD to register token")
	}
	b.Close()
	select {
	case dErr := <-dialErrCh:
		if dErr == nil {
			t.Fatal("expected DialFD error on VsockBridge.Close()")
		}
	case <-time.After(time.Second):
		t.Fatal("DialFD remained blocked after VsockBridge.Close()")
	}
	if reg.len() != 0 {
		t.Fatalf("expected bridge Close() to reclaim dial token, got len=%d", reg.len())
	}

	// 5. Concurrent cancel vs C callback race under -race: no panic, no leak, every FD closed.
	for iter := 0; iter < 100; iter++ {
		st := &vsockDialState{ch: make(chan vsockFDResult, 1)}
		tok := reg.register(st)
		peer, fd := newPair()
		ctx, cancel := context.WithCancel(context.Background())

		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			got, wErr := waitVsockDialState(ctx, st)
			if wErr == nil && got >= 0 {
				_ = unix.Close(got)
			}
		}()
		go func() {
			defer wg.Done()
			if iter%2 == 0 {
				cancel()
				completeVsockConnectToken(reg, tok, fd, 0, "")
			} else {
				completeVsockConnectToken(reg, tok, fd, 0, "")
				cancel()
			}
		}()
		wg.Wait()
		cancel()

		_ = peer.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
		if _, rErr := peer.Read(make([]byte, 1)); !errors.Is(rErr, io.EOF) {
			_ = peer.Close()
			t.Fatalf("iter %d: socketpair FD was leaked (peer read err=%v)", iter, rErr)
		}
		_ = peer.Close()
	}
	if reg.len() != 0 {
		t.Fatalf("expected 0 remaining tokens after concurrent race test, got %d", reg.len())
	}
}

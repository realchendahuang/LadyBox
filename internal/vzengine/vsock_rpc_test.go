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
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestd"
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
	time.Sleep(20 * time.Millisecond)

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
	if !strings.Contains(wsSessiondServiceUnit, "--vsock-pty 9003") {
		t.Fatalf("expected wsSessiondServiceUnit to enable --vsock-pty 9003")
	}
	if !strings.Contains(wsSessiondServiceUnit, "Description=Native Vsock Control Daemon") || strings.Contains(strings.ToLower(wsSessiondServiceUnit), "ladybox") {
		t.Fatalf("expected neutral wsSessiondServiceUnit description without brand leak")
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

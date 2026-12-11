package guestd

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	_ "time/tzdata"
	"unicode/utf8"

	"github.com/sylvinus/agent-vm/internal/version"
	"golang.org/x/sys/unix"
)

const (
	defaultMaxStdout      = 1 << 20
	maxAllowedStdout      = 16 << 20
	defaultMaxStderr      = 64 << 10
	maxAllowedStderr      = 4 << 20
	maxUserStateJSONBytes = 1 << 20 // 1 MiB ceiling for user-writable JSON state files
	defaultExecTimout     = 30 * time.Second
	maxExecTimeoutSec     = 3600
	maxStreamConcurrency  = 32
)

// readRegularFileLimited atomically opens path without following symlinks or
// blocking on FIFOs/devices, verifies it is a regular file, and caps reads to
// maxBytes (at most maxUserStateJSONBytes when maxBytes <= 0).
func readRegularFileLimited(path string, maxBytes int64) ([]byte, error) {
	if maxBytes <= 0 {
		maxBytes = maxUserStateJSONBytes
	}
	fd, err := unix.Open(path, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(fd), path)
	if f == nil {
		_ = unix.Close(fd)
		return nil, errors.New("failed to wrap file descriptor")
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, errors.New("not a regular file")
	}
	if info.Size() > maxBytes {
		return nil, errors.New("file exceeds maximum allowed size")
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(raw)) > maxBytes {
		return nil, errors.New("file exceeds maximum allowed size")
	}
	return raw, nil
}

// ServeStream handles NDJSON RPC requests concurrently on r/w until EOF or ctx cancellation.
func ServeStream(ctx context.Context, r io.Reader, w io.Writer) error {
	streamCtx, cancelStream := context.WithCancel(ctx)
	var wg sync.WaitGroup
	defer func() {
		// Cancel all in-flight RPC handlers (including long-running exec child groups)
		// immediately upon stream EOF or error before waiting for goroutines to exit.
		cancelStream()
		wg.Wait()
	}()

	var writeMu sync.Mutex
	send := func(resp Response) {
		if streamCtx.Err() != nil {
			return
		}
		wire, err := json.Marshal(resp)
		if err != nil {
			return
		}
		wire = append(wire, '\n')
		writeMu.Lock()
		_, _ = w.Write(wire)
		writeMu.Unlock()
	}

	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 64<<10), 64<<20)

	sem := make(chan struct{}, maxStreamConcurrency)

	for scanner.Scan() {
		if streamCtx.Err() != nil {
			return streamCtx.Err()
		}
		line := append([]byte(nil), scanner.Bytes()...)
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		var req Request
		if err := json.Unmarshal(line, &req); err != nil {
			send(Response{OK: false, Error: "invalid_json"})
			continue
		}
		select {
		case sem <- struct{}{}:
		case <-streamCtx.Done():
			return streamCtx.Err()
		}
		wg.Add(1)
		go func(rq Request) {
			defer func() {
				<-sem
				wg.Done()
			}()
			res, err := dispatch(streamCtx, rq.Method, rq.Params)
			if streamCtx.Err() != nil {
				return
			}
			if err != nil {
				send(Response{ID: rq.ID, OK: false, Error: err.Error()})
				return
			}
			raw, err := json.Marshal(res)
			if err != nil {
				send(Response{ID: rq.ID, OK: false, Error: "marshal_error"})
				return
			}
			send(Response{ID: rq.ID, OK: true, Result: raw})
		}(req)
	}
	return scanner.Err()
}

// ServeUnix listens on a Unix domain socket (0600) and serves NDJSON RPC sessions.
func ServeUnix(ctx context.Context, sockPath string) error {
	if err := os.MkdirAll(filepath.Dir(sockPath), 0o700); err != nil {
		return err
	}
	_ = os.Remove(sockPath)
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		return err
	}
	_ = os.Chmod(sockPath, 0o600)
	defer func() {
		_ = ln.Close()
		_ = os.Remove(sockPath)
	}()

	stop := context.AfterFunc(ctx, func() { _ = ln.Close() })
	defer stop()

	for {
		conn, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return err
		}
		go func(c net.Conn) {
			defer c.Close()
			_ = ServeStream(ctx, c, c)
		}(conn)
	}
}

func dispatch(ctx context.Context, method string, params json.RawMessage) (any, error) {
	switch method {
	case "ping":
		return PingResult{
			Protocol:     ProtocolVersion,
			Version:      version.Version,
			PID:          os.Getpid(),
			Capabilities: []string{CapExecV2, CapFileWriteAtomic, CapMaintBridge, CapBrowserOpenBridge, CapIDEGit},
		}, nil
	case "exec":
		var req ExecRequest
		if len(params) > 0 {
			if err := json.Unmarshal(params, &req); err != nil {
				return nil, errors.New("invalid exec request")
			}
		}
		return handleExec(ctx, req)
	case "device.system":
		return handleDeviceSystem(), nil
	case "safety.probe":
		var req SafetyProbeRequest
		if len(params) > 0 {
			if err := json.Unmarshal(params, &req); err != nil {
				return nil, errors.New("invalid safety.probe request")
			}
		}
		return handleSafetyProbe(ctx, req), nil
	case "ide.rpc":
		var req IDERPCRequest
		if len(params) > 0 {
			if err := json.Unmarshal(params, &req); err != nil {
				return nil, errors.New("invalid ide.rpc request")
			}
		}
		return handleIDERPC(ctx, req)
	case "ide.sessions":
		var req IDESessionsRequest
		if len(params) > 0 {
			if err := json.Unmarshal(params, &req); err != nil {
				return nil, errors.New("invalid ide.sessions request")
			}
		}
		return handleIDESessions(req), nil
	case "ide.git_diff":
		var req IDEGitDiffRequest
		if len(params) > 0 {
			if err := json.Unmarshal(params, &req); err != nil {
				return nil, errors.New("invalid ide.git_diff request")
			}
		}
		return handleIDEGitDiff(ctx, req)
	case "ide.git_revert":
		var req IDEGitRevertRequest
		if len(params) > 0 {
			if err := json.Unmarshal(params, &req); err != nil {
				return nil, errors.New("invalid ide.git_revert request")
			}
		}
		return handleIDEGitRevert(ctx, req)
	case "clock.check":
		return ClockCheckResult{
			UnixTimeMs: time.Now().UnixMilli(),
			Timezone:   guestEnvOrProcess(readWorkbenchEnv(), "TZ"),
		}, nil
	case "clock.slew", "clock.sync":
		var req ClockSlewRequest
		if len(params) > 0 {
			if err := json.Unmarshal(params, &req); err != nil {
				return nil, errors.New("invalid clock.slew request")
			}
		}
		return handleClockSlew(ctx, req)
	case "resources.sample":
		return handleResourcesSample()
	case "system.prepare_suspend":
		return handlePrepareSuspend()
	case "file.read_raw":
		var req FileReadRawRequest
		if len(params) > 0 {
			if err := json.Unmarshal(params, &req); err != nil {
				return nil, errors.New("invalid file.read_raw request")
			}
		}
		return handleFileReadRaw(req)
	case "file.write_atomic":
		var req FileWriteAtomicRequest
		if len(params) > 0 {
			if err := json.Unmarshal(params, &req); err != nil {
				return nil, errors.New("invalid file.write_atomic request")
			}
		}
		return handleFileWriteAtomic(req)
	case "claude.quotas":
		var req ClaudeQuotasRequest
		if len(params) > 0 {
			if err := json.Unmarshal(params, &req); err != nil {
				return nil, errors.New("invalid claude.quotas request")
			}
		}
		return handleClaudeQuotas(req)
	case "env.versions":
		return handleEnvVersions(ctx), nil
	case "cli.channel":
		var req CLIChannelRequest
		if err := json.Unmarshal(params, &req); err != nil {
			return nil, errors.New("invalid cli.channel request")
		}
		return handleCLIChannel(ctx, req)
	default:
		return nil, fmt.Errorf("unknown method %q", method)
	}
}

type boundedBuffer struct {
	buf   bytes.Buffer
	limit int
}

func (b *boundedBuffer) Write(p []byte) (int, error) {
	if b.limit <= 0 {
		return len(p), nil
	}
	remain := b.limit - b.buf.Len()
	if remain > 0 {
		if len(p) <= remain {
			_, _ = b.buf.Write(p)
		} else {
			_, _ = b.buf.Write(p[:remain])
		}
	}
	return len(p), nil
}

func handleExec(ctx context.Context, req ExecRequest) (ExecResult, error) {
	hasScript := strings.TrimSpace(req.Script) != ""
	hasCmd := len(req.Cmd) > 0 && strings.TrimSpace(req.Cmd[0]) != ""
	if !hasScript && !hasCmd {
		return ExecResult{}, errors.New("empty script")
	}
	if hasCmd {
		for _, arg := range req.Cmd {
			if strings.ContainsRune(arg, 0) {
				return ExecResult{}, errors.New("command contains NUL byte")
			}
		}
	}
	wd := strings.TrimSpace(req.Workdir)
	if strings.ContainsRune(wd, 0) {
		return ExecResult{}, errors.New("workdir contains NUL byte")
	}

	var (
		targetUser *user.User
		shell      string
		cred       *syscall.Credential
		switching  bool
	)
	if strings.TrimSpace(req.User) != "" {
		var uErr error
		targetUser, shell, cred, switching, uErr = resolvePTYUser(req.User)
		if uErr != nil {
			return ExecResult{}, uErr
		}
	}

	timeout := defaultExecTimout
	if req.TimeoutSec > 0 {
		sec := req.TimeoutSec
		if sec > maxExecTimeoutSec {
			sec = maxExecTimeoutSec
		}
		timeout = time.Duration(sec) * time.Second
	}
	maxOut := req.MaxStdout
	if maxOut <= 0 {
		maxOut = defaultMaxStdout
	} else if maxOut > maxAllowedStdout {
		maxOut = maxAllowedStdout
	}
	maxErr := req.MaxStderr
	if maxErr <= 0 {
		maxErr = defaultMaxStderr
	} else if maxErr > maxAllowedStderr {
		maxErr = maxAllowedStderr
	}
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	var cmd *exec.Cmd
	if hasScript {
		cmd = exec.CommandContext(runCtx, "/bin/bash", "--noprofile", "--norc", "-c", req.Script)
	} else {
		cmd = exec.CommandContext(runCtx, req.Cmd[0], req.Cmd[1:]...)
	}
	configureExecProcessGroupWithCred(cmd, cred)

	if targetUser != nil || len(req.Env) > 0 {
		cmd.Env = buildExecEnv(targetUser, shell, switching, req.Env)
	}
	if wd != "" {
		cmd.Dir = wd
	} else if targetUser != nil && targetUser.HomeDir != "" {
		if st, statErr := os.Stat(targetUser.HomeDir); statErr == nil && st.IsDir() {
			cmd.Dir = targetUser.HomeDir
		}
	}
	if len(req.Stdin) > 0 {
		cmd.Stdin = bytes.NewReader(req.Stdin)
	}

	stdout := &boundedBuffer{limit: maxOut}
	stderr := &boundedBuffer{limit: maxErr}
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	err := cmd.Run()
	code := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			code = exitErr.ExitCode()
		} else if errors.Is(err, exec.ErrWaitDelay) && cmd.ProcessState != nil && runCtx.Err() == nil {
			code = cmd.ProcessState.ExitCode()
		} else {
			code = 1
			if stderr.buf.Len() == 0 && runCtx.Err() == nil {
				_, _ = stderr.Write([]byte(err.Error() + "\n"))
			}
		}
		if code == 0 && runCtx.Err() != nil {
			code = 1
		}
	}
	return ExecResult{
		Code:   code,
		Stdout: stdout.buf.Bytes(),
		Stderr: stderr.buf.Bytes(),
	}, nil
}

func handleDeviceSystem() DeviceSystemResult {
	hostname, _ := os.Hostname()
	username := ""
	home := ""
	if u := resolveGuestWorkUser(); u != nil {
		username = u.Username
		home = u.HomeDir
	}
	leaks := []string{}
	if os.Getenv("container_uuid") != "" {
		leaks = append(leaks, "env:container_uuid")
	}
	if raw, err := os.ReadFile("/etc/hosts"); err == nil && strings.Contains(string(raw), "host.lima.internal") {
		leaks = append(leaks, "hosts:host.lima.internal")
	}
	if raw, err := os.ReadFile("/sys/class/dmi/id/sys_vendor"); err == nil && strings.Contains(strings.ToLower(strings.TrimSpace(string(raw))), "qemu") {
		leaks = append(leaks, "dmi:QEMU")
	}
	return DeviceSystemResult{
		Hostname:     hostname,
		Username:     username,
		Home:         home,
		SandboxLeaks: leaks,
	}
}

func tcpConnected(ctx context.Context, network, addr string) bool {
	dialCtx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	c, err := (&net.Dialer{}).DialContext(dialCtx, network, addr)
	if err != nil {
		return false
	}
	_ = c.Close()
	return true
}

func udpAttempt(addr string, payload []byte) bool {
	c, err := net.DialTimeout("udp4", addr, time.Second)
	if err != nil {
		return false
	}
	defer c.Close()
	_, err = c.Write(payload)
	return err == nil
}

func ipv6LinkProbeAttempt(runID, checkID string) bool {
	if runID == "" || checkID == "" {
		return false
	}
	ifaces, err := net.Interfaces()
	if err != nil {
		return false
	}
	payload := []byte("Workbench IPv6 link probe v1 " + runID + " " + checkID)
	sent := false
	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		hasLinkLocal := false
		for _, a := range addrs {
			if ipNet, ok := a.(*net.IPNet); ok && ipNet.IP != nil && ipNet.IP.To4() == nil && ipNet.IP.IsLinkLocalUnicast() {
				hasLinkLocal = true
				break
			}
		}
		if !hasLinkLocal {
			continue
		}
		dst, err := net.ResolveUDPAddr("udp6", "[ff02::2%"+iface.Name+"]:49417")
		if err != nil {
			continue
		}
		conn, err := net.DialUDP("udp6", nil, dst)
		if err != nil {
			continue
		}
		_, werr := conn.Write(payload)
		_ = conn.Close()
		if werr == nil {
			sent = true
		}
	}
	return sent
}

var resolverConfPaths = []string{"/etc/resolv.conf", "/run/systemd/resolve/resolv.conf"}

func observeResolvers(managementHost string) ResolverObservation {
	servers := map[string]struct{}{}
	readable := 0
	for _, p := range resolverConfPaths {
		data, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		readable++
		for _, line := range strings.Split(string(data), "\n") {
			fields := strings.Fields(line)
			if len(fields) >= 2 && fields[0] == "nameserver" {
				ipStr, _, _ := strings.Cut(fields[1], "%")
				servers[ipStr] = struct{}{}
			}
		}
	}
	if readable == 0 {
		cnt := -1
		confined := false
		return ResolverObservation{Count: &cnt, Confined: &confined}
	}
	var allowedPrefix netip.Prefix
	if managementHost != "" {
		if pfx, err := netip.ParsePrefix(managementHost + "/24"); err == nil {
			allowedPrefix = pfx.Masked()
		}
	}
	confined := len(servers) > 0
	var unconfined []string
	for s := range servers {
		addr, err := netip.ParseAddr(s)
		if err != nil {
			confined = false
			unconfined = append(unconfined, s)
			continue
		}
		if !addr.IsLoopback() && (!allowedPrefix.IsValid() || !allowedPrefix.Contains(addr)) {
			confined = false
			unconfined = append(unconfined, s)
		}
	}
	sort.Strings(unconfined)
	cnt := len(servers)
	return ResolverObservation{Count: &cnt, Confined: &confined, Unconfined: unconfined}
}

func probeDiagnosticHTTP(ctx context.Context, path string) NetworkObservation {
	tr := &http.Transport{Proxy: nil, DisableKeepAlives: true}
	defer tr.CloseIdleConnections()
	client := &http.Client{Transport: tr, Timeout: 16 * time.Second}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://192.0.2.254"+path, nil)
	if err != nil {
		return NetworkObservation{Status: 0}
	}
	resp, err := client.Do(req)
	if err != nil {
		return NetworkObservation{Status: 0}
	}
	defer resp.Body.Close()
	obs := NetworkObservation{Status: resp.StatusCode}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if err == nil && len(body) > 0 {
		_ = json.Unmarshal(body, &obs)
		obs.Status = resp.StatusCode
	}
	return obs
}

func handleSafetyProbe(ctx context.Context, req SafetyProbeRequest) SafetyProbeResult {
	var res SafetyProbeResult
	if req.Stage == "boundary" || req.Stage == "environment" {
		now := time.Now()
		ms := now.UnixMilli()
		res.UnixTimeMs = &ms
		wbEnv := readWorkbenchEnv()
		res.TZ = guestEnvOrProcess(wbEnv, "TZ")
		res.Lang = guestEnvOrProcess(wbEnv, "LANG")
		res.LCAll = guestEnvOrProcess(wbEnv, "LC_ALL")
		if raw, err := os.ReadFile("/etc/timezone"); err == nil {
			res.SystemTimezone = strings.TrimSpace(string(raw))
		}
		if target, err := os.Readlink("/etc/localtime"); err == nil {
			res.LocaltimeTarget = target
		}
		if tzData, err := os.ReadFile("/etc/localtime"); err == nil {
			if loc, lerr := time.LoadLocationFromTZData("localtime", tzData); lerr == nil {
				_, sysOff := now.In(loc).Zone()
				res.UTCOffsetSystem = &sysOff
			}
		}
		if res.UTCOffsetSystem == nil && res.SystemTimezone != "" {
			if loc, err := time.LoadLocation(res.SystemTimezone); err == nil {
				_, sysOff := now.In(loc).Zone()
				res.UTCOffsetSystem = &sysOff
			}
		}
		if res.TZ != "" {
			if loc, err := time.LoadLocation(res.TZ); err == nil {
				_, actualOff := now.In(loc).Zone()
				res.UTCOffsetActual = &actualOff
			}
		}
		if res.UTCOffsetActual == nil {
			if res.UTCOffsetSystem != nil {
				sysOff := *res.UTCOffsetSystem
				res.UTCOffsetActual = &sysOff
			} else {
				_, actualOff := now.Zone()
				res.UTCOffsetActual = &actualOff
			}
		}
		if req.Timezone != "" {
			if loc, err := time.LoadLocation(req.Timezone); err == nil {
				_, expOff := now.In(loc).Zone()
				res.UTCOffsetExpected = &expOff
			}
		}
		// Validate configured locale exists via `locale -a` against LC_ALL / LANG.
		targetLocale := res.LCAll
		if targetLocale == "" {
			targetLocale = res.Lang
		}
		res.LocaleValid = targetLocale != ""
		if out, err := exec.CommandContext(ctx, "locale", "-a").Output(); err == nil && targetLocale != "" {
			want := strings.ToLower(strings.ReplaceAll(targetLocale, "-", ""))
			matched := false
			for _, line := range strings.Split(string(out), "\n") {
				cand := strings.ToLower(strings.ReplaceAll(strings.TrimSpace(line), "-", ""))
				if cand != "" && cand == want {
					matched = true
					break
				}
			}
			res.LocaleValid = matched
		}
	}

	if req.Stage == "boundary" {
		var wg sync.WaitGroup
		var mu sync.Mutex
		run := func(fn func()) {
			wg.Add(1)
			go func() {
				defer wg.Done()
				fn()
			}()
		}

		run(func() {
			v := tcpConnected(ctx, "tcp4", "1.1.1.1:443")
			mu.Lock()
			res.PublicConnected = v
			mu.Unlock()
		})
		run(func() {
			v := tcpConnected(ctx, "tcp4", net.JoinHostPort(req.ManagementHost, strconv.Itoa(req.ControlPort)))
			mu.Lock()
			res.ManagementConnected = v
			mu.Unlock()
		})
		run(func() {
			v := tcpConnected(ctx, "tcp4", "169.254.169.254:80")
			mu.Lock()
			res.LinkLocalConnected = &v
			mu.Unlock()
		})
		if req.ProxyHost != "" && req.ProxyPort > 0 {
			run(func() {
				netName := "tcp4"
				if strings.Contains(req.ProxyHost, ":") {
					netName = "tcp6"
				}
				v := tcpConnected(ctx, netName, net.JoinHostPort(req.ProxyHost, strconv.Itoa(req.ProxyPort)))
				mu.Lock()
				res.ProxyEndpointConnected = &v
				mu.Unlock()
			})
		}
		run(func() {
			v := tcpConnected(ctx, "tcp6", "[2606:4700:4700::1111]:443")
			mu.Lock()
			res.IPv6Connected = v
			mu.Unlock()
		})
		run(func() {
			v := tcpConnected(ctx, "tcp4", "1.1.1.1:53")
			mu.Lock()
			res.DNSTCPConnected = &v
			mu.Unlock()
		})
		run(func() {
			v := tcpConnected(ctx, "tcp4", "1.1.1.1:853")
			mu.Lock()
			res.DoTConnected = &v
			mu.Unlock()
		})
		run(func() {
			v := udpAttempt("1.1.1.1:3478", []byte("Cage network boundary probe"))
			mu.Lock()
			res.UDPAttempted = v
			mu.Unlock()
		})
		run(func() {
			v := udpAttempt("1.1.1.1:53", []byte("Cage DNS boundary probe"))
			mu.Lock()
			res.DNSUDPAttempted = v
			mu.Unlock()
		})
		run(func() {
			obs := observeResolvers(req.ManagementHost)
			mu.Lock()
			res.Resolvers = obs
			mu.Unlock()
		})
		run(func() {
			resolveCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
			defer cancel()
			_, err := net.DefaultResolver.LookupHost(resolveCtx, req.Nonce+".example.com")
			mu.Lock()
			res.PublicDNSAnswered = err == nil
			mu.Unlock()
		})
		run(func() {
			routes := -1
			if out, err := exec.CommandContext(ctx, "ip", "-j", "-6", "route", "show", "default").Output(); err == nil {
				var list []any
				if json.Unmarshal(out, &list) == nil {
					routes = len(list)
				}
			}
			globalAddrs := -1
			if out, err := exec.CommandContext(ctx, "ip", "-j", "-6", "addr", "show", "scope", "global").Output(); err == nil {
				var links []struct {
					AddrInfo []any `json:"addr_info"`
				}
				if json.Unmarshal(out, &links) == nil {
					globalAddrs = 0
					for _, l := range links {
						globalAddrs += len(l.AddrInfo)
					}
				}
			}
			linkAttempted := ipv6LinkProbeAttempt(req.RunID, req.CheckID)
			mu.Lock()
			res.IPv6DefaultRoutes = routes
			res.IPv6GlobalAddresses = &globalAddrs
			res.IPv6LinkProbeAttempted = linkAttempted
			mu.Unlock()
		})

		wg.Wait()

		// Private file probe (via non-interactive sudo to ensure even root cannot traverse host).
		res.PrivateFile = "unknown"
		if req.PrivateFile != "" {
			cmd := exec.CommandContext(ctx, "sudo", "-n", "test", "-r", req.PrivateFile)
			err := cmd.Run()
			if err == nil {
				res.PrivateFile = "readable"
			} else {
				var exitErr *exec.ExitError
				if errors.As(err, &exitErr) && exitErr.ExitCode() == 1 {
					res.PrivateFile = "unreachable"
				}
			}
		}

		// Shared file round-trip challenge verification.
		if req.SharedFile != "" && req.Challenge != "" {
			if st, err := os.Lstat(req.SharedFile); err == nil && st.Mode().IsRegular() {
				if raw, err := os.ReadFile(req.SharedFile); err == nil && string(raw) == req.Challenge {
					if err := os.WriteFile(req.SharedFile, []byte(req.Challenge+":guest"), 0o600); err == nil {
						res.SharedFile = true
					}
				}
			}
		}
	}

	if req.Stage == "network" {
		res.Egress = probeDiagnosticHTTP(ctx, "/egress")
		res.DNS = probeDiagnosticHTTP(ctx, "/dns")
	}

	return res
}

func resolveCompanionSocket(runtimeDir, folder string) (string, string) {
	if runtimeDir == "" {
		runtimeDir = "/run/workbench-ide"
	}
	norm := ""
	if trimmed := strings.TrimSpace(folder); trimmed != "" {
		norm = filepath.Clean(trimmed)
		if len(norm) > 1 {
			norm = strings.TrimRight(norm, "/")
		}
	}
	if norm != "" {
		sum := sha256.Sum256([]byte(norm))
		candidate := filepath.Join(runtimeDir, "folder-"+hex.EncodeToString(sum[:8])+".sock")
		if _, err := os.Stat(candidate); err == nil {
			return candidate, ""
		}
		// Never fall back to latest.sock when a specific folder was requested:
		// doing so would dispatch commands into a different project window.
		return "", "folder_socket_not_ready"
	}
	defaultSock := filepath.Join(runtimeDir, "default.sock")
	latestSock := filepath.Join(runtimeDir, "latest.sock")
	if _, err := os.Stat(defaultSock); err == nil {
		return defaultSock, ""
	}
	if resolved, err := filepath.EvalSymlinks(latestSock); err == nil && resolved != "" {
		if _, err := os.Stat(resolved); err == nil {
			return resolved, ""
		}
	}
	return "", "ide_not_connected"
}

func marshalIDERPCError(msg string) json.RawMessage {
	raw, _ := json.Marshal(map[string]any{
		"ok":    false,
		"error": msg,
	})
	return json.RawMessage(raw)
}

func handleIDERPC(ctx context.Context, req IDERPCRequest) (json.RawMessage, error) {
	sock, errCode := resolveCompanionSocket(req.RuntimeDir, req.Folder)
	if sock == "" {
		if errCode == "" {
			errCode = "ide_not_connected"
		}
		return marshalIDERPCError(errCode), nil
	}
	dialCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	conn, err := (&net.Dialer{}).DialContext(dialCtx, "unix", sock)
	if err != nil {
		// Return business JSON so host ide.Service does not redundantly fall back to SSH ws-ide-rpc.
		return marshalIDERPCError("ide_socket_error: " + err.Error()), nil
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))

	wire, err := json.Marshal(map[string]any{
		"method": req.Method,
		"params": req.Params,
	})
	if err != nil {
		return nil, err
	}
	wire = append(wire, '\n')
	if _, err := conn.Write(wire); err != nil {
		return marshalIDERPCError("ide_socket_error: " + err.Error()), nil
	}
	reader := bufio.NewReaderSize(io.LimitReader(conn, 128<<10), 16<<10)
	line, err := reader.ReadBytes('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return marshalIDERPCError("ide_socket_error: " + err.Error()), nil
	}
	trimmed := bytes.TrimSpace(line)
	if len(trimmed) == 0 {
		return json.RawMessage(`{"ok":false,"error":"empty_companion_reply"}`), nil
	}
	return json.RawMessage(trimmed), nil
}

var (
	sessionIDRe          = regexp.MustCompile(`^[a-zA-Z0-9._:-]{1,128}$`)
	xmlTagRe             = regexp.MustCompile(`(?s)<(?:system-reminder|ide_[^>\s]+|command-[^>\s]+|local-command-[^>\s]+)[^>]*>.*?</[^>]+>|<[^>]+>`)
	projectKeyNonAlnumRe = regexp.MustCompile(`[^a-zA-Z0-9]`)
)

type cliChannelState struct {
	running bool
	active  bool
}

func hasTruthyApprovals(raw any) bool {
	switch v := raw.(type) {
	case nil:
		return false
	case bool:
		return v
	case []any:
		return len(v) > 0
	case map[string]any:
		return len(v) > 0
	case string:
		return strings.TrimSpace(v) != ""
	case float64:
		return v != 0
	default:
		return true
	}
}

func loadCLIChannelStates(cfgDir string) map[string]cliChannelState {
	out := map[string]cliChannelState{}
	_, home, err := resolveGuestWorkUserHome()
	if err != nil || home == "" {
		return out
	}
	root := filepath.Join(home, ".local", "share", "workbench", "cli-channels")
	entries, err := os.ReadDir(root)
	if err != nil {
		return out
	}
	resolvedCfg := filepath.Clean(strings.TrimSpace(cfgDir))
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		statePath := filepath.Join(root, entry.Name(), "state.json")
		raw, err := readRegularFileLimited(statePath, maxUserStateJSONBytes)
		if err != nil {
			continue
		}
		var st struct {
			CLIID     string `json:"cli_id"`
			Config    string `json:"config"`
			PID       int    `json:"pid"`
			Closed    bool   `json:"closed"`
			Busy      bool   `json:"busy"`
			Approvals any    `json:"approvals"`
		}
		if json.Unmarshal(raw, &st) != nil || st.CLIID == "" {
			continue
		}
		if cfg := strings.TrimSpace(st.Config); cfg != "" && filepath.Clean(cfg) != resolvedCfg {
			continue
		}
		alive := pidAlive(st.PID) && !st.Closed
		out[st.CLIID] = cliChannelState{
			running: alive,
			active:  alive && (st.Busy || hasTruthyApprovals(st.Approvals)),
		}
	}
	return out
}

type sessionSummaryCacheEntry struct {
	modTimeNano int64
	size        int64
	cwd         string
	title       string
	turnEnded   bool
}

var (
	sessionSummaryCacheMu sync.RWMutex
	sessionSummaryCache   = map[string]sessionSummaryCacheEntry{}
)

func cachedSessionSummary(path string, info os.FileInfo) (cwd, title string, turnEnded bool, size int64) {
	mtime := info.ModTime().UnixNano()
	sz := info.Size()
	sessionSummaryCacheMu.RLock()
	if cached, ok := sessionSummaryCache[path]; ok && cached.modTimeNano == mtime && cached.size == sz {
		sessionSummaryCacheMu.RUnlock()
		return cached.cwd, cached.title, cached.turnEnded, sz
	}
	sessionSummaryCacheMu.RUnlock()

	cwd, title, turnEnded, size = summarizeSessionJSONL(path, sz)
	sessionSummaryCacheMu.Lock()
	if len(sessionSummaryCache) > 2048 {
		clear(sessionSummaryCache)
	}
	sessionSummaryCache[path] = sessionSummaryCacheEntry{
		modTimeNano: mtime,
		size:        sz,
		cwd:         cwd,
		title:       title,
		turnEnded:   turnEnded,
	}
	sessionSummaryCacheMu.Unlock()
	return cwd, title, turnEnded, size
}

func handleIDESessions(req IDESessionsRequest) IDESessionsResult {
	maxPer := req.MaxPerProject
	if maxPer <= 0 {
		maxPer = 50
	}
	cfgDir := resolveClaudeConfigDir(req.ConfigDir)
	res := IDESessionsResult{
		ConfigDir: cfgDir,
		Sessions:  []IDESessionEntry{},
	}
	projectsDir := filepath.Join(cfgDir, "projects")
	folders, err := os.ReadDir(projectsDir)
	if err != nil {
		return res
	}
	states := loadCLIChannelStates(cfgDir)
	now := time.Now()
	byWorkspace := map[string][]IDESessionEntry{}
	seenPaths := map[string]struct{}{}
	for _, folder := range folders {
		if !folder.IsDir() {
			continue
		}
		files, err := os.ReadDir(filepath.Join(projectsDir, folder.Name()))
		if err != nil {
			continue
		}
		for _, f := range files {
			if f.IsDir() || !strings.HasSuffix(f.Name(), ".jsonl") {
				continue
			}
			id := strings.TrimSuffix(f.Name(), ".jsonl")
			if !sessionIDRe.MatchString(id) {
				continue
			}
			fullPath := filepath.Join(projectsDir, folder.Name(), f.Name())
			info, err := os.Lstat(fullPath)
			if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
				continue
			}
			seenPaths[fullPath] = struct{}{}
			cwd, title, turnEnded, size := cachedSessionSummary(fullPath, info)
			matched := matchAllowedWorkspace(cwd, folder.Name(), req.Workspaces)
			if matched == "" {
				continue
			}
			if title == "" {
				title = id
			}
			guestFolder := matched
			if cleanCWD := strings.TrimSpace(cwd); cleanCWD != "" {
				guestFolder = filepath.Clean(cleanCWD)
			}
			cliState := states[id]
			modAge := now.Sub(info.ModTime())
			recentlyWritten := !turnEnded && modAge <= 8*time.Second
			recentlyActive := !turnEnded && modAge <= 4*time.Second
			byWorkspace[matched] = append(byWorkspace[matched], IDESessionEntry{
				ID:          id,
				Title:       title,
				Workspace:   matched,
				GuestFolder: guestFolder,
				UpdatedAt:   float64(info.ModTime().UnixNano()) / 1e9,
				SizeBytes:   size,
				Running:     cliState.running || recentlyWritten,
				Active:      cliState.active || recentlyActive,
			})
		}
	}
	sessionSummaryCacheMu.Lock()
	for cachedPath := range sessionSummaryCache {
		if strings.HasPrefix(cachedPath, projectsDir+string(filepath.Separator)) {
			if _, stillPresent := seenPaths[cachedPath]; !stillPresent {
				delete(sessionSummaryCache, cachedPath)
			}
		}
	}
	sessionSummaryCacheMu.Unlock()
	for _, list := range byWorkspace {
		sort.SliceStable(list, func(i, j int) bool { return list[i].UpdatedAt > list[j].UpdatedAt })
		if len(list) > maxPer {
			list = list[:maxPer]
		}
		res.Sessions = append(res.Sessions, list...)
	}
	sort.SliceStable(res.Sessions, func(i, j int) bool { return res.Sessions[i].UpdatedAt > res.Sessions[j].UpdatedAt })
	return res
}

func resolveClaudeConfigDir(requested string) string {
	if s := strings.TrimSpace(requested); s != "" {
		return s
	}
	if s := strings.TrimSpace(os.Getenv("CLAUDE_CONFIG_DIR")); s != "" {
		return s
	}
	if raw, err := os.ReadFile("/etc/workbench/ide-account.env"); err == nil {
		for _, line := range strings.Split(string(raw), "\n") {
			k, v, ok := strings.Cut(strings.TrimSpace(line), "=")
			if ok && strings.TrimSpace(k) == "CLAUDE_CONFIG_DIR" {
				cleaned := strings.Trim(strings.TrimSpace(v), `"'`)
				if cleaned != "" {
					return cleaned
				}
			}
		}
	}
	_, home, _ := resolveGuestWorkUserHome()
	return filepath.Join(home, ".claude")
}

func truncateRunes(s string, maxRunes int) string {
	if maxRunes <= 3 || utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	runes := []rune(s)
	return string(runes[:maxRunes-3]) + "..."
}

func cleanTitleText(s string) string {
	compact := strings.Join(strings.Fields(s), " ")
	return truncateRunes(compact, 120)
}

func jsonlLineMightBeRelevant(raw []byte, needCWD, needPrompt bool) bool {
	if bytes.Contains(raw, []byte("custom-title")) || bytes.Contains(raw, []byte("ai-title")) {
		return true
	}
	if bytes.Contains(raw, []byte("stop_reason")) || bytes.Contains(raw, []byte("turn_duration")) || bytes.Contains(raw, []byte("stop_hook_summary")) {
		return true
	}
	if bytes.Contains(raw, []byte(`"assistant"`)) || bytes.Contains(raw, []byte(`"user"`)) || bytes.Contains(raw, []byte(`"progress"`)) || bytes.Contains(raw, []byte(`"result"`)) {
		return true
	}
	if needCWD && bytes.Contains(raw, []byte(`"cwd"`)) {
		return true
	}
	if needPrompt && bytes.Contains(raw, []byte(`"message"`)) {
		return true
	}
	return false
}

func updateTurnEnded(row map[string]any, rowType string, current bool) bool {
	switch rowType {
	case "user":
		if meta, _ := row["isMeta"].(bool); !meta {
			return false
		}
		return current
	case "progress":
		return false
	case "assistant":
		var stopReason string
		if msg, ok := row["message"].(map[string]any); ok {
			stopReason, _ = msg["stop_reason"].(string)
		} else {
			stopReason, _ = row["stop_reason"].(string)
		}
		switch stopReason {
		case "end_turn", "stop_sequence", "max_tokens":
			return true
		default:
			return false
		}
	case "system":
		subtype, _ := row["subtype"].(string)
		if subtype == "turn_duration" || subtype == "stop_hook_summary" {
			return true
		}
		return current
	case "result":
		return true
	default:
		return current
	}
}

func scanBoundedJSONLRange(r io.Reader, maxBytes int64, maxLineBytes int, skipFirstPartial bool, visit func(line []byte, bytesRead int64)) {
	const chunkSize = 64 << 10
	chunk := make([]byte, chunkSize)
	var buf []byte
	var totalRead int64
	dropping := false
	firstLine := skipFirstPartial
	remaining := maxBytes

	for remaining > 0 {
		toRead := int64(chunkSize)
		if remaining < toRead {
			toRead = remaining
		}
		n, err := r.Read(chunk[:toRead])
		if n > 0 {
			remaining -= int64(n)
			data := chunk[:n]
			start := 0
			for {
				idx := bytes.IndexByte(data[start:], '\n')
				if idx == -1 {
					piece := data[start:]
					if !dropping {
						if len(buf)+len(piece) <= maxLineBytes {
							buf = append(buf, piece...)
						} else {
							buf = buf[:0]
							dropping = true
						}
					}
					totalRead += int64(len(piece))
					break
				}
				piece := data[start : start+idx]
				start += idx + 1
				totalRead += int64(len(piece)) + 1
				if dropping {
					dropping = false
					firstLine = false
					continue
				}
				if firstLine {
					buf = buf[:0]
					firstLine = false
					continue
				}
				var line []byte
				if len(buf) > 0 {
					if len(buf)+len(piece) <= maxLineBytes {
						buf = append(buf, piece...)
						line = bytes.TrimSpace(buf)
					}
					if len(line) > 0 {
						visit(line, totalRead)
					}
					buf = buf[:0]
				} else if len(piece) <= maxLineBytes {
					if trimmed := bytes.TrimSpace(piece); len(trimmed) > 0 {
						visit(trimmed, totalRead)
					}
				}
			}
		}
		if err != nil {
			break
		}
	}
	if len(buf) > 0 && !dropping && !firstLine {
		if trimmed := bytes.TrimSpace(buf); len(trimmed) > 0 {
			visit(trimmed, totalRead)
		}
	}
}

func summarizeSessionJSONL(path string, size int64) (cwd, title string, turnEnded bool, outSize int64) {
	const (
		headLimit       = 64 << 10
		middleScanLimit = 2 << 20
		tailLimit       = 64 << 10
		maxLineBytes    = 256 << 10
	)
	outSize = size
	f, err := os.Open(path)
	if err != nil {
		return "", "", false, size
	}
	defer f.Close()

	var customTitle, aiTitle, firstPrompt string
	processLine := func(rawLine []byte, forceParse bool) {
		if !forceParse && !jsonlLineMightBeRelevant(rawLine, cwd == "", firstPrompt == "") {
			return
		}
		var row map[string]any
		if json.Unmarshal(rawLine, &row) != nil {
			return
		}
		if cwd == "" {
			if s, ok := row["cwd"].(string); ok {
				cwd = s
			}
		}
		rowType, _ := row["type"].(string)
		switch rowType {
		case "custom-title":
			if s, ok := row["customTitle"].(string); ok {
				if cleaned := cleanTitleText(s); cleaned != "" {
					customTitle = cleaned
				}
			}
		case "ai-title":
			if s, ok := row["aiTitle"].(string); ok {
				if cleaned := cleanTitleText(s); cleaned != "" {
					aiTitle = cleaned
				}
			}
		case "user":
			if firstPrompt == "" {
				firstPrompt = extractPreviewText(row)
			}
		}
		turnEnded = updateTurnEnded(row, rowType, turnEnded)
	}

	headBudget := min(size, int64(middleScanLimit))
	scanBoundedJSONLRange(f, headBudget, maxLineBytes, false, func(line []byte, bytesRead int64) {
		processLine(line, bytesRead <= headLimit)
	})

	if size > middleScanLimit {
		off := max(int64(middleScanLimit), size-tailLimit)
		if _, err := f.Seek(off, io.SeekStart); err == nil {
			scanBoundedJSONLRange(f, size-off, maxLineBytes, true, func(line []byte, _ int64) {
				processLine(line, false)
			})
		}
	}

	switch {
	case customTitle != "":
		return cwd, customTitle, turnEnded, outSize
	case aiTitle != "":
		return cwd, aiTitle, turnEnded, outSize
	default:
		return cwd, firstPrompt, turnEnded, outSize
	}
}

func extractPreviewText(row map[string]any) string {
	if meta, _ := row["isMeta"].(bool); meta {
		return ""
	}
	var content any
	if msg, ok := row["message"].(map[string]any); ok {
		content = msg["content"]
	} else {
		content = row["content"]
	}
	clean := func(s string) string {
		s = xmlTagRe.ReplaceAllString(s, " ")
		s = strings.Join(strings.Fields(s), " ")
		return truncateRunes(s, 120)
	}
	switch v := content.(type) {
	case string:
		return clean(v)
	case []any:
		var parts []string
		for _, item := range v {
			m, ok := item.(map[string]any)
			if ok && m["type"] == "text" {
				if t, ok := m["text"].(string); ok {
					if c := clean(t); c != "" {
						parts = append(parts, c)
					}
				}
			}
		}
		return clean(strings.Join(parts, " "))
	}
	return ""
}

func matchAllowedWorkspace(cwd, folderName string, allowed []string) string {
	if cwd != "" {
		cleanCWD := filepath.Clean(strings.TrimSpace(cwd))
		best := ""
		bestLen := -1
		for _, root := range allowed {
			if root == "" {
				continue
			}
			cleanRoot := filepath.Clean(strings.TrimSpace(root))
			if cleanCWD == cleanRoot || strings.HasPrefix(cleanCWD, cleanRoot+"/") {
				if len(cleanRoot) > bestLen {
					best = root
					bestLen = len(cleanRoot)
				}
			}
		}
		if best != "" {
			return best
		}
	}
	if cwd == "" && folderName != "" {
		for _, root := range allowed {
			key := projectKeyNonAlnumRe.ReplaceAllString(filepath.Clean(strings.TrimSpace(root)), "-")
			if key == folderName {
				return root
			}
		}
	}
	return ""
}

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
	"time"
	_ "time/tzdata"

	"github.com/sylvinus/agent-vm/internal/version"
)

const (
	defaultMaxStdout  = 1 << 20
	defaultMaxStderr  = 64 << 10
	defaultExecTimout = 30 * time.Second
)

// ServeStream handles NDJSON RPC requests concurrently on r/w until EOF or ctx cancellation.
func ServeStream(ctx context.Context, r io.Reader, w io.Writer) error {
	var writeMu sync.Mutex
	send := func(resp Response) {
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
	scanner.Buffer(make([]byte, 64<<10), 8<<20)

	var wg sync.WaitGroup
	defer wg.Wait()

	for scanner.Scan() {
		if ctx.Err() != nil {
			return ctx.Err()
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
		wg.Add(1)
		go func(rq Request) {
			defer wg.Done()
			res, err := dispatch(ctx, rq.Method, rq.Params)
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
			Protocol: ProtocolVersion,
			Version:  version.Version,
			PID:      os.Getpid(),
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
	case "clock.check":
		return ClockCheckResult{
			UnixTimeMs: time.Now().UnixMilli(),
			Timezone:   os.Getenv("TZ"),
		}, nil
	case "clock.slew":
		var req ClockSlewRequest
		if len(params) > 0 {
			if err := json.Unmarshal(params, &req); err != nil {
				return nil, errors.New("invalid clock.slew request")
			}
		}
		return handleClockSlew(ctx, req)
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
	if strings.TrimSpace(req.Script) == "" {
		return ExecResult{}, errors.New("empty script")
	}
	timeout := defaultExecTimout
	if req.TimeoutSec > 0 && req.TimeoutSec <= 300 {
		timeout = time.Duration(req.TimeoutSec) * time.Second
	}
	maxOut := req.MaxStdout
	if maxOut <= 0 || maxOut > defaultMaxStdout {
		maxOut = defaultMaxStdout
	}
	maxErr := req.MaxStderr
	if maxErr <= 0 || maxErr > defaultMaxStderr {
		maxErr = defaultMaxStderr
	}
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	cmd := exec.CommandContext(runCtx, "/bin/bash", "--noprofile", "--norc", "-c", req.Script)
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
		} else {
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
	if u, err := user.Current(); err == nil && u != nil {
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

func observeResolvers(managementHost string) ResolverObservation {
	servers := map[string]struct{}{}
	readable := 0
	for _, p := range []string{"/etc/resolv.conf", "/run/systemd/resolve/resolv.conf"} {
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
	for s := range servers {
		addr, err := netip.ParseAddr(s)
		if err != nil {
			confined = false
			continue
		}
		if !addr.IsLoopback() && (!allowedPrefix.IsValid() || !allowedPrefix.Contains(addr)) {
			confined = false
		}
	}
	cnt := len(servers)
	return ResolverObservation{Count: &cnt, Confined: &confined}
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
		res.TZ = os.Getenv("TZ")
		res.Lang = os.Getenv("LANG")
		res.LCAll = os.Getenv("LC_ALL")
		if raw, err := os.ReadFile("/etc/timezone"); err == nil {
			res.SystemTimezone = strings.TrimSpace(string(raw))
		}
		if target, err := os.Readlink("/etc/localtime"); err == nil {
			res.LocaltimeTarget = target
		}
		_, actualOff := now.Zone()
		res.UTCOffsetActual = &actualOff
		if res.SystemTimezone != "" {
			if loc, err := time.LoadLocation(res.SystemTimezone); err == nil {
				_, sysOff := now.In(loc).Zone()
				res.UTCOffsetSystem = &sysOff
			}
		}
		if req.Timezone != "" {
			if loc, err := time.LoadLocation(req.Timezone); err == nil {
				_, expOff := now.In(loc).Zone()
				res.UTCOffsetExpected = &expOff
			}
		}
		// Validate configured locale exists via `locale -a` or LC_ALL.
		res.LocaleValid = res.Lang != "" || res.LCAll != ""
		if out, err := exec.CommandContext(ctx, "locale", "-a").Output(); err == nil && res.LCAll != "" {
			want := strings.ToLower(strings.ReplaceAll(res.LCAll, "-", ""))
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

func resolveCompanionSocket(runtimeDir, folder string) string {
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
			return candidate
		}
	}
	defaultSock := filepath.Join(runtimeDir, "default.sock")
	latestSock := filepath.Join(runtimeDir, "latest.sock")
	if norm == "" {
		if _, err := os.Stat(defaultSock); err == nil {
			return defaultSock
		}
	}
	if resolved, err := filepath.EvalSymlinks(latestSock); err == nil && resolved != "" {
		return resolved
	}
	if _, err := os.Stat(defaultSock); err == nil {
		return defaultSock
	}
	return ""
}

func handleIDERPC(ctx context.Context, req IDERPCRequest) (json.RawMessage, error) {
	sock := resolveCompanionSocket(req.RuntimeDir, req.Folder)
	if sock == "" {
		return json.RawMessage(`{"ok":false,"error":"ide_not_connected"}`), nil
	}
	dialCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	conn, err := (&net.Dialer{}).DialContext(dialCtx, "unix", sock)
	if err != nil {
		return nil, fmt.Errorf("ide_socket_error: %w", err)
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
		return nil, err
	}
	reader := bufio.NewReaderSize(io.LimitReader(conn, 128<<10), 16<<10)
	line, err := reader.ReadBytes('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, err
	}
	trimmed := bytes.TrimSpace(line)
	if len(trimmed) == 0 {
		return json.RawMessage(`{"ok":false,"error":"empty_companion_reply"}`), nil
	}
	return json.RawMessage(trimmed), nil
}

var (
	sessionIDRe = regexp.MustCompile(`^[a-zA-Z0-9._:-]{1,128}$`)
	xmlTagRe    = regexp.MustCompile(`(?s)<(?:system-reminder|ide_[^>\s]+|command-[^>\s]+|local-command-[^>\s]+)[^>]*>.*?</[^>]+>|<[^>]+>`)
)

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
	byWorkspace := map[string][]IDESessionEntry{}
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
			if err != nil || !info.Mode().IsRegular() {
				continue
			}
			cwd, title, size := summarizeSessionJSONL(fullPath, info.Size())
			matched := matchAllowedWorkspace(cwd, folder.Name(), req.Workspaces)
			if matched == "" {
				continue
			}
			if title == "" {
				title = id
			}
			byWorkspace[matched] = append(byWorkspace[matched], IDESessionEntry{
				ID:          id,
				Title:       title,
				Workspace:   matched,
				GuestFolder: matched,
				UpdatedAt:   float64(info.ModTime().UnixNano()) / 1e9,
				SizeBytes:   size,
			})
		}
	}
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
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".claude")
}

func summarizeSessionJSONL(path string, size int64) (cwd, title string, outSize int64) {
	const headLimit = 64 << 10
	const tailLimit = 32 << 10
	outSize = size
	f, err := os.Open(path)
	if err != nil {
		return "", "", size
	}
	defer f.Close()

	head := make([]byte, min(size, headLimit))
	n, _ := io.ReadFull(f, head)
	combined := head[:n]
	if size > headLimit {
		off := max(int64(headLimit), size-tailLimit)
		if _, err := f.Seek(off, io.SeekStart); err == nil {
			tail := make([]byte, size-off)
			tn, _ := io.ReadFull(f, tail)
			combined = append(combined, '\n')
			combined = append(combined, tail[:tn]...)
		}
	}
	var customTitle, firstPrompt string
	for _, rawLine := range bytes.Split(combined, []byte{'\n'}) {
		rawLine = bytes.TrimSpace(rawLine)
		if len(rawLine) == 0 {
			continue
		}
		var row map[string]any
		if json.Unmarshal(rawLine, &row) != nil {
			continue
		}
		if cwd == "" {
			if s, ok := row["cwd"].(string); ok {
				cwd = s
			}
		}
		rowType, _ := row["type"].(string)
		switch rowType {
		case "custom-title":
			if s, ok := row["customTitle"].(string); ok && strings.TrimSpace(s) != "" {
				customTitle = strings.TrimSpace(s)
			}
		case "user":
			if firstPrompt == "" {
				firstPrompt = extractPreviewText(row)
			}
		}
	}
	if customTitle != "" {
		return cwd, customTitle, outSize
	}
	return cwd, firstPrompt, outSize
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
		if len(s) > 120 {
			return s[:117] + "..."
		}
		return s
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
			key := strings.ReplaceAll(strings.ReplaceAll(filepath.Clean(strings.TrimSpace(root)), "/", "-"), "_", "-")
			if key == folderName {
				return root
			}
		}
	}
	return ""
}

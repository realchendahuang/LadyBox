//go:build unix

package guestd

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/creack/pty"
)

const ptyHandshakeTimeout = 10 * time.Second

func sendPTYHandshakeResponse(conn net.Conn, resp PTYStartResponse) error {
	wire, err := json.Marshal(resp)
	if err != nil {
		return err
	}
	return writePTYFrame(conn, PTYFrameStart, wire)
}

func lookupUserShell(username string, fallbackEnv bool) string {
	if username != "" {
		if raw, err := os.ReadFile("/etc/passwd"); err == nil {
			prefix := username + ":"
			for _, line := range strings.Split(string(raw), "\n") {
				if !strings.HasPrefix(line, prefix) {
					continue
				}
				fields := strings.Split(line, ":")
				if len(fields) >= 7 {
					sh := strings.TrimSpace(fields[6])
					if sh != "" && !strings.HasSuffix(sh, "/nologin") && !strings.HasSuffix(sh, "/false") {
						if st, statErr := os.Stat(sh); statErr == nil && !st.IsDir() {
							return sh
						}
					}
				}
				break
			}
		}
	}
	if fallbackEnv {
		if sh := strings.TrimSpace(os.Getenv("SHELL")); sh != "" {
			if st, err := os.Stat(sh); err == nil && !st.IsDir() {
				return sh
			}
		}
	}
	if st, err := os.Stat("/bin/bash"); err == nil && !st.IsDir() {
		return "/bin/bash"
	}
	return "/bin/sh"
}

func resolvePTYUser(requested string) (*user.User, string, *syscall.Credential, bool, error) {
	reqUser := strings.TrimSpace(requested)
	if strings.ContainsAny(reqUser, "\x00\r\n") {
		return nil, "", nil, false, errors.New("invalid user")
	}

	curUID := os.Geteuid()
	curGID := os.Getegid()

	if reqUser == "" {
		u, err := user.Current()
		if err != nil {
			u, err = user.LookupId(strconv.Itoa(curUID))
		}
		if err != nil || u == nil {
			u = &user.User{
				Uid:      strconv.Itoa(curUID),
				Gid:      strconv.Itoa(curGID),
				Username: os.Getenv("USER"),
				HomeDir:  os.Getenv("HOME"),
			}
		}
		return u, lookupUserShell(u.Username, true), nil, false, nil
	}

	u, err := user.Lookup(reqUser)
	if err != nil {
		return nil, "", nil, false, fmt.Errorf("lookup user %q: %w", reqUser, err)
	}
	uid64, err := strconv.ParseUint(u.Uid, 10, 32)
	if err != nil {
		return nil, "", nil, false, fmt.Errorf("parse uid for %q: %w", reqUser, err)
	}
	gid64, err := strconv.ParseUint(u.Gid, 10, 32)
	if err != nil {
		return nil, "", nil, false, fmt.Errorf("parse gid for %q: %w", reqUser, err)
	}
	uid, gid := uint32(uid64), uint32(gid64)

	switching := int(uid) != curUID || int(gid) != curGID
	if !switching {
		return u, lookupUserShell(u.Username, true), nil, false, nil
	}
	if curUID != 0 {
		return nil, "", nil, false, fmt.Errorf("permission denied: cannot switch to user %q", reqUser)
	}

	groups := []uint32{gid}
	seen := map[uint32]struct{}{gid: {}}
	if gids, gerr := u.GroupIds(); gerr == nil {
		for _, gs := range gids {
			gv, perr := strconv.ParseUint(gs, 10, 32)
			if perr != nil {
				continue
			}
			g32 := uint32(gv)
			if _, ok := seen[g32]; !ok {
				seen[g32] = struct{}{}
				groups = append(groups, g32)
			}
		}
	}
	cred := &syscall.Credential{
		Uid:    uid,
		Gid:    gid,
		Groups: groups,
	}
	return u, lookupUserShell(u.Username, false), cred, true, nil
}

func buildPTYEnv(u *user.User, shell string, switching bool, extra []string) []string {
	return buildUserEnv(u, shell, switching, true, extra)
}

func buildExecEnv(u *user.User, shell string, switching bool, extra []string) []string {
	return buildUserEnv(u, shell, switching, false, extra)
}

func isAlwaysBlockedUserEnvKey(upper string) bool {
	switch upper {
	case "SSH_AUTH_SOCK", "GPG_AGENT_INFO", "ALL_PROXY", "FTP_PROXY", "GRPC_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY":
		return true
	default:
		return false
	}
}

func isHTTPProxyEnvKey(upper string) bool {
	return upper == "HTTP_PROXY" || upper == "HTTPS_PROXY"
}

// isAllowedBridgeProxyURL permits only the scoped local maintenance bridge
// (http://cage-install:<token>@127.0.0.1:<port>) when explicitly passed via extra.
func isAllowedBridgeProxyURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u == nil || u.Scheme != "http" || u.Hostname() != "127.0.0.1" || u.Port() == "" || u.User == nil {
		return false
	}
	if u.User.Username() != "cage-install" {
		return false
	}
	pass, hasPass := u.User.Password()
	return hasPass && pass != ""
}

func buildUserEnv(u *user.User, shell string, switching bool, defaultTerm bool, extra []string) []string {
	envMap := make(map[string]string, 16)
	if !switching {
		for _, kv := range os.Environ() {
			if k, v, ok := strings.Cut(kv, "="); ok && k != "" {
				upper := strings.ToUpper(k)
				if isAlwaysBlockedUserEnvKey(upper) || isHTTPProxyEnvKey(upper) {
					continue
				}
				envMap[k] = v
			}
		}
	} else {
		// Preserve locale/timezone defaults from /etc/workbench/environment (or daemon
		// environment) without leaking root's HOME, USER, LOGNAME, XDG_RUNTIME_DIR,
		// or credential variables.
		wbEnv := readWorkbenchEnv()
		for _, keep := range []string{"LANG", "LC_ALL", "TZ"} {
			if v := guestEnvOrProcess(wbEnv, keep); v != "" {
				envMap[keep] = v
			}
		}
		pathPrefix := ""
		if u != nil && u.HomeDir != "" {
			pathPrefix = filepath.Join(u.HomeDir, ".local", "bin") + ":"
		}
		envMap["PATH"] = pathPrefix + "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
	}

	if u != nil {
		if u.HomeDir != "" {
			envMap["HOME"] = u.HomeDir
		}
		if u.Username != "" {
			envMap["USER"] = u.Username
			envMap["LOGNAME"] = u.Username
		}
	}
	if shell != "" {
		envMap["SHELL"] = shell
	}
	if defaultTerm && envMap["TERM"] == "" {
		envMap["TERM"] = "xterm-256color"
	}

	for _, kv := range extra {
		if strings.ContainsRune(kv, 0) {
			continue
		}
		k, v, ok := strings.Cut(kv, "=")
		if !ok || k == "" {
			continue
		}
		upper := strings.ToUpper(k)
		if isAlwaysBlockedUserEnvKey(upper) {
			continue
		}
		if isHTTPProxyEnvKey(upper) && !isAllowedBridgeProxyURL(v) {
			continue
		}
		envMap[k] = v
	}

	keys := make([]string, 0, len(envMap))
	for k := range envMap {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	out := make([]string, 0, len(keys))
	for _, k := range keys {
		out = append(out, k+"="+envMap[k])
	}
	return out
}

// ServePTYConn handles a single framed interactive PTY connection (used by
// ServeVsockPTY on Linux and directly over net.Pipe in cross-platform tests).
func ServePTYConn(ctx context.Context, conn net.Conn) error {
	defer conn.Close()

	_ = conn.SetReadDeadline(time.Now().Add(ptyHandshakeTimeout))
	frameType, payload, err := readPTYFrame(conn, ptyMaxHandshakePayload)
	_ = conn.SetReadDeadline(time.Time{})
	if err != nil {
		return err
	}
	if frameType != PTYFrameStart {
		_ = sendPTYHandshakeResponse(conn, PTYStartResponse{OK: false, Error: "expected handshake frame"})
		return fmt.Errorf("unexpected handshake frame type 0x%02x", frameType)
	}

	var req PTYStartRequest
	if err := json.Unmarshal(payload, &req); err != nil {
		_ = sendPTYHandshakeResponse(conn, PTYStartResponse{OK: false, Error: "invalid handshake JSON"})
		return err
	}

	targetUser, shell, cred, switching, err := resolvePTYUser(req.User)
	if err != nil {
		_ = sendPTYHandshakeResponse(conn, PTYStartResponse{OK: false, Error: err.Error()})
		return err
	}

	var cmd *exec.Cmd
	if len(req.Command) > 0 {
		for _, arg := range req.Command {
			if strings.ContainsRune(arg, 0) {
				err = errors.New("command contains NUL byte")
				_ = sendPTYHandshakeResponse(conn, PTYStartResponse{OK: false, Error: err.Error()})
				return err
			}
		}
		if strings.TrimSpace(req.Command[0]) == "" {
			err = errors.New("empty command executable")
			_ = sendPTYHandshakeResponse(conn, PTYStartResponse{OK: false, Error: err.Error()})
			return err
		}
		cmd = exec.Command(req.Command[0], req.Command[1:]...)
	} else {
		cmd = exec.Command(shell, "-l")
	}

	cmd.Env = buildPTYEnv(targetUser, shell, switching, req.Env)
	if wd := strings.TrimSpace(req.Workdir); wd != "" {
		if strings.ContainsRune(wd, 0) {
			err = errors.New("workdir contains NUL byte")
			_ = sendPTYHandshakeResponse(conn, PTYStartResponse{OK: false, Error: err.Error()})
			return err
		}
		cmd.Dir = wd
	} else if targetUser != nil && targetUser.HomeDir != "" {
		if st, statErr := os.Stat(targetUser.HomeDir); statErr == nil && st.IsDir() {
			cmd.Dir = targetUser.HomeDir
		}
	}

	cols, rows := req.Cols, req.Rows
	if cols == 0 {
		cols = 80
	}
	if rows == 0 {
		rows = 24
	}

	ptmx, tty, err := pty.Open()
	if err != nil {
		_ = sendPTYHandshakeResponse(conn, PTYStartResponse{OK: false, Error: fmt.Sprintf("open pty: %v", err)})
		return err
	}
	if err := pty.Setsize(ptmx, &pty.Winsize{Cols: cols, Rows: rows}); err != nil {
		_ = tty.Close()
		_ = ptmx.Close()
		_ = sendPTYHandshakeResponse(conn, PTYStartResponse{OK: false, Error: fmt.Sprintf("set pty size: %v", err)})
		return err
	}
	if cred != nil {
		_ = tty.Chown(int(cred.Uid), int(cred.Gid))
		_ = tty.Chmod(0o620)
	}

	cmd.Stdin = tty
	cmd.Stdout = tty
	cmd.Stderr = tty
	cmd.SysProcAttr = &syscall.SysProcAttr{
		Setsid:     true,
		Setctty:    true,
		Credential: cred,
	}

	if err := cmd.Start(); err != nil {
		_ = tty.Close()
		_ = ptmx.Close()
		_ = sendPTYHandshakeResponse(conn, PTYStartResponse{OK: false, Error: fmt.Sprintf("start pty command: %v", err)})
		return err
	}
	_ = tty.Close()

	pid := cmd.Process.Pid
	var ptmxCloseOnce sync.Once
	closePTMX := func() {
		ptmxCloseOnce.Do(func() { _ = ptmx.Close() })
	}
	defer closePTMX()

	killGroup := func(sig syscall.Signal) {
		if pid <= 0 {
			return
		}
		if err := syscall.Kill(-pid, sig); err != nil {
			_ = syscall.Kill(pid, sig)
		}
	}

	if err := sendPTYHandshakeResponse(conn, PTYStartResponse{OK: true}); err != nil {
		killGroup(syscall.SIGKILL)
		_ = cmd.Wait()
		return err
	}

	var writeMu sync.Mutex
	var exited atomic.Bool

	terminateChild := func() {
		if exited.Load() {
			return
		}
		closePTMX()
		killGroup(syscall.SIGHUP)
		go func() {
			time.Sleep(300 * time.Millisecond)
			if !exited.Load() {
				killGroup(syscall.SIGKILL)
			}
		}()
	}

	stopCtx := context.AfterFunc(ctx, func() {
		terminateChild()
		_ = conn.Close()
	})
	defer stopCtx()

	ptyReadDone := make(chan struct{})
	go func() {
		defer close(ptyReadDone)
		buf := make([]byte, ptyWriteChunkSize)
		for {
			n, rerr := ptmx.Read(buf)
			if n > 0 {
				writeMu.Lock()
				werr := writePTYFrame(conn, PTYFrameData, buf[:n])
				writeMu.Unlock()
				if werr != nil {
					terminateChild()
					return
				}
			}
			if rerr != nil {
				return
			}
		}
	}()

	connReadDone := make(chan struct{})
	go func() {
		defer close(connReadDone)
		for {
			ft, pl, rerr := readPTYFrame(conn, ptyMaxFramePayload)
			if rerr != nil {
				if !exited.Load() {
					terminateChild()
				}
				return
			}
			switch ft {
			case PTYFrameData:
				if len(pl) > 0 {
					if err := writeFull(ptmx, pl); err != nil {
						return
					}
				}
			case PTYFrameResize:
				if len(pl) == 4 {
					c := binary.BigEndian.Uint16(pl[0:2])
					r := binary.BigEndian.Uint16(pl[2:4])
					if c > 0 && r > 0 {
						_ = pty.Setsize(ptmx, &pty.Winsize{Cols: c, Rows: r})
					}
				}
			case PTYFrameSignal:
				if len(pl) == 4 {
					sig := int(int32(binary.BigEndian.Uint32(pl[0:4])))
					if sig > 0 && sig < 64 {
						killGroup(syscall.Signal(sig))
					}
				}
			}
		}
	}()

	waitErr := cmd.Wait()
	exited.Store(true)

	exitCode := 0
	if waitErr != nil {
		var exitErr *exec.ExitError
		if errors.As(waitErr, &exitErr) {
			if ws, ok := exitErr.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
				exitCode = 128 + int(ws.Signal())
			} else {
				exitCode = exitErr.ExitCode()
			}
		} else {
			exitCode = 1
		}
	}

	// Wait briefly for the PTY reader to drain all remaining output before sending PTYFrameExit.
	select {
	case <-ptyReadDone:
	case <-time.After(300 * time.Millisecond):
		closePTMX()
		<-ptyReadDone
	}

	var exitPayload [4]byte
	binary.BigEndian.PutUint32(exitPayload[:], uint32(int32(exitCode)))
	writeMu.Lock()
	_ = writePTYFrame(conn, PTYFrameExit, exitPayload[:])
	writeMu.Unlock()

	closePTMX()
	_ = conn.Close()
	<-connReadDone
	return nil
}

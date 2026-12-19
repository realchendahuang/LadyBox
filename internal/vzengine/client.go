//go:build darwin

package vzengine

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
)

// DaemonStatus is returned by GET /v1/vz/status on ha.sock.
type DaemonStatus struct {
	Instance       string                    `json:"instance"`
	PID            int                       `json:"pid"`
	Running        bool                      `json:"running"`
	BootMode       string                    `json:"boot_mode"`
	Resumed        bool                      `json:"resumed"`
	RosettaActive  bool                      `json:"rosetta_active"`
	SSHLocalPort   int                       `json:"ssh_local_port"`
	VsockReady     bool                      `json:"vsock_ready"`
	Bootstrapping  bool                      `json:"bootstrapping,omitempty"`
	ReverseTarget  string                    `json:"reverse_target,omitempty"`
	ReverseTargets map[uint32]string         `json:"reverse_targets,omitempty"`
	AccountRoutes  []cage.AccountRouteStatus `json:"account_routes,omitempty"`
}

func haHTTPClient(haSockPath string, timeout time.Duration) *http.Client {
	if timeout <= 0 {
		timeout = 5 * time.Second
	}
	return &http.Client{
		Timeout: timeout,
		Transport: &http.Transport{
			DisableKeepAlives: true,
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{Timeout: 2 * time.Second}).DialContext(ctx, "unix", haSockPath)
			},
		},
	}
}

// QueryDaemonStatus queries GET /v1/vz/status from a running vz-hostagent.
func QueryDaemonStatus(ctx context.Context, haSockPath string) (*DaemonStatus, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://vz-hostagent/v1/vz/status", nil)
	if err != nil {
		return nil, err
	}
	resp, err := haHTTPClient(haSockPath, 3*time.Second).Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return nil, fmt.Errorf("vz status HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var st DaemonStatus
	if err := json.NewDecoder(io.LimitReader(resp.Body, 256<<10)).Decode(&st); err != nil {
		return nil, err
	}
	return &st, nil
}

// RequestDaemonSuspend requests native VZ SaveMachineState suspend via ha.sock.
func RequestDaemonSuspend(ctx context.Context, haSockPath string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://vz-hostagent/v1/vz/suspend", nil)
	if err != nil {
		return err
	}
	resp, err := haHTTPClient(haSockPath, 30*time.Second).Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("vz suspend HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return nil
}

// RequestDaemonStop requests graceful ACPI shutdown via ha.sock.
func RequestDaemonStop(ctx context.Context, haSockPath string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://vz-hostagent/v1/vz/stop", nil)
	if err != nil {
		return err
	}
	resp, err := haHTTPClient(haSockPath, 20*time.Second).Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("vz stop HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return nil
}

// RequestDaemonClockSync requests an immediate guest wall-clock synchronization
// via ha.sock (POST /v1/vz/clock-sync), e.g. after host sleep/wake.
func RequestDaemonClockSync(ctx context.Context, haSockPath string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://vz-hostagent/v1/vz/clock-sync", nil)
	if err != nil {
		return err
	}
	resp, err := haHTTPClient(haSockPath, 8*time.Second).Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("vz clock-sync HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return nil
}

// SyncAccountRoutes updates live per-account source-IP -> Mihomo egress routes via ha.sock.
func SyncAccountRoutes(ctx context.Context, haSockPath string, routes []cage.AccountRouteSpec) error {
	payload, err := json.Marshal(struct {
		Routes []cage.AccountRouteSpec `json:"routes"`
	}{Routes: routes})
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://vz-hostagent/v1/egress/routes", bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := haHTTPClient(haSockPath, 5*time.Second).Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("sync account routes HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return nil
}

// QueryAccountEgressHealth fetches live per-account isolation / circuit-breaker
// status from GET /v1/egress/account-health via ha.sock.
func QueryAccountEgressHealth(ctx context.Context, haSockPath string) ([]cage.AccountHealthStatus, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://vz-hostagent/v1/egress/account-health", nil)
	if err != nil {
		return nil, err
	}
	resp, err := haHTTPClient(haSockPath, 5*time.Second).Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return nil, fmt.Errorf("query account health HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var payload struct {
		Accounts []cage.AccountHealthStatus `json:"accounts"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 256<<10)).Decode(&payload); err != nil {
		return nil, err
	}
	return payload.Accounts, nil
}

// RevokeAccountEgress isolates a single account's egress route via
// POST /v1/egress/account-health (action="revoke") without affecting other accounts.
func RevokeAccountEgress(ctx context.Context, haSockPath, accountID, reason string) (int, error) {
	payload, err := json.Marshal(struct {
		Action    string `json:"action"`
		AccountID string `json:"account_id"`
		Reason    string `json:"reason,omitempty"`
	}{
		Action:    "revoke",
		AccountID: strings.TrimSpace(accountID),
		Reason:    strings.TrimSpace(reason),
	})
	if err != nil {
		return 0, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://vz-hostagent/v1/egress/account-health", bytes.NewReader(payload))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := haHTTPClient(haSockPath, 5*time.Second).Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return 0, fmt.Errorf("revoke account egress HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	var out struct {
		ClosedConns int `json:"closed_conns"`
	}
	_ = json.NewDecoder(io.LimitReader(resp.Body, 64<<10)).Decode(&out)
	return out.ClosedConns, nil
}

// ClearAccountEgressRevoke lifts the per-account isolation circuit breaker via
// POST /v1/egress/account-health (action="clear").
func ClearAccountEgressRevoke(ctx context.Context, haSockPath, accountID string) error {
	payload, err := json.Marshal(struct {
		Action    string `json:"action"`
		AccountID string `json:"account_id"`
	}{
		Action:    "clear",
		AccountID: strings.TrimSpace(accountID),
	})
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://vz-hostagent/v1/egress/account-health", bytes.NewReader(payload))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := haHTTPClient(haSockPath, 5*time.Second).Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("clear account egress revoke HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return nil
}

// DialEgressViaHASock opens a fail-closed outbound TCP tunnel through the
// running vz-hostagent's AccountEgressRouter / EgressGate via POST /v1/egress/dial.
func DialEgressViaHASock(ctx context.Context, haSockPath, accountID, target string) (net.Conn, error) {
	sock := resolveHASockPath(haSockPath)
	if sock == "" {
		return nil, cage.ErrGateClosed
	}
	target = strings.TrimSpace(target)
	if target == "" {
		return nil, errors.New("empty egress target")
	}
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	raw, err := dialer.DialContext(ctx, "unix", sock)
	if err != nil {
		return nil, fmt.Errorf("connect ha.sock egress dial: %w", err)
	}
	stopCancel := context.AfterFunc(ctx, func() { _ = raw.Close() })
	defer stopCancel()
	if dl, ok := ctx.Deadline(); ok {
		_ = raw.SetDeadline(dl)
	} else {
		_ = raw.SetDeadline(time.Now().Add(20 * time.Second))
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://vz-hostagent/v1/egress/dial", nil)
	if err != nil {
		_ = raw.Close()
		return nil, err
	}
	req.Header.Set("Connection", "Upgrade")
	req.Header.Set("Upgrade", "ladybox-egress")
	req.Header.Set("X-Target", target)
	if id := strings.TrimSpace(accountID); id != "" {
		req.Header.Set("X-Account-ID", id)
	}
	if err := req.Write(raw); err != nil {
		_ = raw.Close()
		return nil, err
	}
	br := bufio.NewReader(raw)
	resp, err := http.ReadResponse(br, req)
	if err != nil {
		_ = raw.Close()
		return nil, err
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
		_ = raw.Close()
		msg := strings.TrimSpace(string(body))
		if resp.StatusCode == http.StatusServiceUnavailable {
			return nil, fmt.Errorf("%w: %s", cage.ErrGateClosed, msg)
		}
		return nil, fmt.Errorf("egress dial %s rejected (%d): %s", target, resp.StatusCode, msg)
	}
	_ = resp.Body.Close()
	_ = raw.SetDeadline(time.Time{})
	if br.Buffered() == 0 {
		return raw, nil
	}
	return newBufferedConn(raw, br, false), nil
}

// ReadPIDFile reads an integer PID from path and verifies the process is alive.
// Returns 0, nil when the file does not exist or the process is gone.
func ReadPIDFile(path string) (int, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return 0, nil
		}
		return 0, err
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(raw)))
	if err != nil || pid <= 0 {
		return 0, nil //nolint:nilerr // Corrupt or empty PID file means no active process.
	}
	if err := syscall.Kill(pid, 0); err != nil && !errors.Is(err, syscall.EPERM) {
		return 0, nil
	}
	return pid, nil
}

// WritePIDFile writes pid atomically to path.
func WritePIDFile(path string, pid int) error {
	return os.WriteFile(path, []byte(strconv.Itoa(pid)+"\n"), 0o600)
}

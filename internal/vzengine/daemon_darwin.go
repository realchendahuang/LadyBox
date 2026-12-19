//go:build darwin

package vzengine

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/exitpolicy"
	"github.com/sylvinus/agent-vm/internal/netguard"
	"github.com/sylvinus/agent-vm/internal/state"
	"github.com/sylvinus/agent-vm/internal/vmname"
)

const offlineGateInitialReason = "未配置代理，当前处于离线隔离状态"

var baseBuildingFakeIPRules = []netguard.Rule{
	{Net: netip.MustParsePrefix("198.18.0.0/15")},
	{Net: netip.MustParsePrefix("fc00::/18")},
}

// RunDaemon intercepts `<self> vz-hostagent <instance>` (and legacy `hostagent`
// invocations) to run the native Apple Virtualization daemon for one VM instance.
func RunDaemon(args []string) bool {
	i := 0
	for i < len(args) && args[i] == "--debug" {
		i++
	}
	if i >= len(args) || (args[i] != "vz-hostagent" && args[i] != "hostagent") {
		return false
	}
	rest := args[i+1:]
	var instName, homeDir string
	for j := 0; j < len(rest); j++ {
		switch {
		case rest[j] == "--home" && j+1 < len(rest):
			homeDir = rest[j+1]
			j++
		case strings.HasPrefix(rest[j], "--home="):
			homeDir = strings.TrimPrefix(rest[j], "--home=")
		case strings.HasPrefix(rest[j], "-"):
			// ignore unknown flags gracefully
		default:
			instName = rest[j]
		}
	}
	if instName == "" {
		fmt.Fprintln(os.Stderr, "vz-hostagent requires instance name")
		os.Exit(2)
	}
	if homeDir == "" {
		homeDir = os.Getenv("LIMA_HOME")
	}
	if homeDir == "" {
		st, err := state.Default()
		if err == nil {
			homeDir = filepath.Join(string(st), "lima")
		}
	}
	if err := runHostAgent(homeDir, instName); err != nil {
		fmt.Fprintf(os.Stderr, "vz-hostagent failed: %v\n", err)
		os.Exit(1)
	}
	os.Exit(0)
	return true
}

func runHostAgent(homeDir, instName string) error {
	instDir := filepath.Join(homeDir, instName)
	cfg, err := LoadInstanceConfig(instDir)
	if err != nil {
		return fmt.Errorf("load instance config: %w", err)
	}

	var diagStream *diagnostics.Stream
	logger := slog.New(slog.NewJSONHandler(os.Stderr, &slog.HandlerOptions{ReplaceAttr: diagnostics.RedactAttr})).With("source", "vz-hostagent")
	if cagePath := os.Getenv(cage.ConfigEnv); cagePath != "" {
		store := diagnostics.New(filepath.Dir(cagePath))
		diagStream = store.Stream("vz-hostagent", "warn")
		diagnostics.SetDefault(store)
		logger = slog.New(slog.NewMultiHandler(
			store.SlogHandler(&slog.HandlerOptions{Level: slog.LevelInfo}).WithSource("vz-hostagent"),
			slog.NewJSONHandler(os.Stderr, &slog.HandlerOptions{ReplaceAttr: diagnostics.RedactAttr}),
		))
		defer diagStream.Close()
	}

	pidPath := filepath.Join(instDir, HostAgentPID)
	if existing, _ := ReadPIDFile(pidPath); existing != 0 && existing != os.Getpid() {
		return fmt.Errorf("vz-hostagent already running for %s (pid %d)", instName, existing)
	}
	if err := WritePIDFile(pidPath, os.Getpid()); err != nil {
		return err
	}
	defer os.Remove(pidPath)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	// Configure network isolation (cage.Gate + per-account AccountEgressRouter or netguard).
	netOpts := NetstackOptions{
		SSHLocalPort: cfg.SSHLocalPort,
		Logger:       logger,
	}
	if cfg.GuestIdentity != nil {
		netOpts.GuestMAC = cfg.GuestIdentity.MACAddress
		netOpts.GatewayMAC = cfg.GuestIdentity.GatewayMACAddress
	}

	st, err := state.Default()
	if err != nil {
		return fmt.Errorf("resolve default state dir: %w", err)
	}
	policy, err := netguard.Load(string(st))
	if err != nil {
		return fmt.Errorf("load netguard policy: %w", err)
	}
	netOpts.Outbound = policy.Allows
	if len(policy.Domains) > 0 {
		netOpts.DNSNames = policy.Name
		netOpts.DNSAnswered = policy.Answered
	}

	var stopGateControl func()
	var stopJobWatch func()
	var stopResources func()
	var egressGate *cage.EgressGate
	var shutdownOnce sync.Once
	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)

	triggerStop := func() {
		shutdownOnce.Do(func() { cancel() })
	}

	if cagePath := os.Getenv(cage.ConfigEnv); cagePath != "" {
		if stopJobWatch, err = cage.WatchJobStop(filepath.Dir(cagePath), os.Getenv(cage.JobEnv), triggerStop); err != nil {
			return fmt.Errorf("start job stop watcher: %w", err)
		}
		defer stopJobWatch()

		cageCfg, err := cage.Load(cagePath)
		if err != nil {
			return fmt.Errorf("load cage config: %w", err)
		}
		hasManagedProxy := cageCfg.RequireManagedProxy(filepath.Dir(cagePath)) == nil
		if instName == vmname.Template+"-building" {
			if hasManagedProxy {
				netOpts.DNSNames, netOpts.DNSAnswered = nil, nil
				probeCtx, cancelProbe := context.WithTimeout(ctx, 20*time.Second)
				exitIP, traceLoc, probeErr := cage.ProbeExitIPWithLoc(probeCtx, cageCfg)
				cancelProbe()
				if probeErr != nil {
					return fmt.Errorf("构建基础镜像前出口检测失败: %w", probeErr)
				}
				if exitState, msg := exitpolicy.CheckBasicPolicy(cageCfg.ExitPolicy, exitIP, traceLoc); exitState != exitpolicy.Passed {
					return fmt.Errorf("构建基础镜像前出口被拒绝: exit_ip=%s reason=%s", exitIP, msg)
				}
				eg, err := cage.NewEgress(cageCfg)
				if err != nil {
					return fmt.Errorf("init builder egress: %w", err)
				}
				netOpts.Outbound = eg.Allows
				netOpts.DialContext = eg.DialContext
				netOpts.DNSExchange = eg.ExchangeDNS
			} else {
				bp := baseBuildingOfflinePolicy(policy)
				netOpts.Outbound = bp.Allows
				if len(bp.Domains) > 0 {
					netOpts.DNSNames = bp.Name
					netOpts.DNSAnswered = bp.Answered
				}
			}
		} else {
			netOpts.DNSNames, netOpts.DNSAnswered = nil, nil
			gate, err := cage.NewEgressGate(cageCfg)
			if err != nil {
				return fmt.Errorf("init egress gate: %w", err)
			}
			egressGate = gate
			if !hasManagedProxy {
				gate.Close(offlineGateInitialReason)
			}
			if stopGateControl, err = cage.StartGateControl(cagePath, instDir, gate); err != nil {
				return fmt.Errorf("start gate control: %w", err)
			}
			defer stopGateControl()

			router := cage.NewAccountEgressRouter(gate, cageCfg.DNSURL)
			netOpts.AccountRouter = router
			netOpts.DroppedIPv6 = gate.ObserveDroppedIPv6
		}
		if err := cageCfg.RecordRunning(filepath.Dir(homeDir), instName); err != nil {
			logger.Warn("record running instance failed", "err", err)
		}
	}

	netstack, err := StartNetstack(ctx, netOpts)
	if err != nil {
		return err
	}
	defer netstack.Close()

	// Write ssh.config reflecting the active loopback SSH forward port.
	if _, err := WriteSSHConfig(instDir, homeDir, cfg.WorkUser, netstack.SSHLocalPort()); err != nil {
		return fmt.Errorf("write ssh.config: %w", err)
	}

	machine, err := StartMachine(ctx, homeDir, instDir, cfg, netstack, logger)
	if err != nil {
		return err
	}

	var resMu sync.Mutex
	var resourcesStopped bool
	var startResourcesOnce sync.Once
	var sessiondRecovering atomic.Bool
	sshCfgPath := filepath.Join(instDir, SSHConfig)
	recoverSessiond := func(recCtx context.Context) error {
		if !sessiondRecovering.CompareAndSwap(false, true) {
			return nil
		}
		defer sessiondRecovering.Store(false)
		return ensureOrRecoverGuestSessiond(recCtx, machine.RPC(), sshCfgPath, logger)
	}
	startResources := func() {
		if os.Getenv(cage.ConfigEnv) == "" {
			return
		}
		startResourcesOnce.Do(func() {
			resMu.Lock()
			defer resMu.Unlock()
			if resourcesStopped {
				return
			}
			readResources := newResilientGuestResourceReader(
				ctx,
				machine.RPC().ReadGuestResources,
				recoverSessiond,
				daemonResourceRecoverThreshold,
				daemonResourceRecoverCooldown,
				nil,
				logger,
			)
			stopResources = cage.StartResourceManagerWithOptions(
				ctx,
				instDir,
				uint64(cfg.MemoryBytes),
				cfg.CPUs,
				readResources,
				machine.SetMemoryTarget,
				cage.WithCriticalCompactHook(newCriticalCompactHook(machine.RPC(), nil)),
			)
		})
	}
	defer func() {
		resMu.Lock()
		resourcesStopped = true
		stopFn := stopResources
		stopResources = nil
		resMu.Unlock()
		if stopFn != nil {
			stopFn()
		}
	}()

	// Watch macOS IOKit system sleep/wake notifications so both lid sleep and
	// lid wake immediately close EgressGate + drain active account tunnels/DNS,
	// and wake resynchronizes guest wall-clock immediately + after 15s NTP settle.
	onPowerSleep, onPowerWake := newDaemonPowerHandlers(
		ctx,
		egressGate,
		netstack.AccountRouter(),
		func(syncCtx context.Context) {
			syncClockAfterResume(syncCtx, machine.RPC(), logger)
		},
		daemonWakeClockFollowUpDelay,
		logger,
	)
	if stopPowerWatch, powerErr := StartSystemPowerWatcher(onPowerSleep, onPowerWake); powerErr != nil {
		logger.Warn("macOS system power watcher unavailable", "err", powerErr)
	} else {
		defer stopPowerWatch()
	}

	// Serve ha.sock HTTP API (VirtioFS hotplug, vsock connect/reverse, suspend/stop, clock-sync, account routes).
	haSockPath := filepath.Join(instDir, HostAgentSock)
	_ = os.Remove(haSockPath)
	haLn, err := net.Listen("unix", haSockPath)
	if err != nil {
		_ = machine.Stop(5 * time.Second)
		return fmt.Errorf("listen ha.sock: %w", err)
	}
	_ = os.Chmod(haSockPath, 0o600)
	defer func() {
		_ = haLn.Close()
		_ = os.Remove(haSockPath)
	}()

	var actionMu sync.Mutex
	var suspended bool
	var vsockReadyGate atomic.Bool
	var bootstrapping atomic.Bool
	if machine.Resumed() {
		vsockReadyGate.Store(true)
	} else {
		// Hold Bootstrapping=true from cold-boot start until either AF_VSOCK:9001
		// or the SSH fallback finishes ws-sessiond + userdata/$HOME mount init,
		// preventing Engine.Start from returning while $HOME bind mounts are in flight.
		bootstrapping.Store(true)
	}

	mux := http.NewServeMux()
	registerDaemonRoutesWithGates(mux, instName, cfg, machine, netstack, &actionMu, &suspended, &vsockReadyGate, &bootstrapping, triggerStop, logger)
	srv := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	go func() {
		if err := srv.Serve(haLn); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Warn("ha.sock server exited", "err", err)
		}
	}()
	defer func() {
		shutCtx, shutCancel := context.WithTimeout(context.Background(), 2*time.Second)
		_ = srv.Shutdown(shutCtx)
		shutCancel()
	}()

	if machine.Resumed() {
		startResources()
		go func() {
			rCtx, rCancel := context.WithTimeout(ctx, 35*time.Second)
			if err := recoverSessiond(rCtx); err != nil && ctx.Err() == nil && logger != nil {
				logger.Warn("guest ws-sessiond post-resume verification failed", "err", err)
			}
			rCancel()
			syncClockAfterResume(ctx, machine.RPC(), logger)
		}()
		if cfg.DirectKernel {
			go func() {
				kCtx, kCancel := context.WithTimeout(ctx, 45*time.Second)
				defer kCancel()
				extractAndCacheGuestKernel(kCtx, homeDir, instDir, cfg, machine.RPC(), sshCfgPath, false, logger)
			}()
		}
	} else {
		go bootstrapColdBootGuest(ctx, homeDir, instDir, cfg, machine, netstack, &vsockReadyGate, &bootstrapping, startResources, logger)
	}

	// Wait for VM exit, OS signal, or API stop/suspend.
	select {
	case <-machine.Done():
		logger.Info("VM exited")
	case <-sigCh:
		logger.Info("received termination signal; shutting down VM")
		actionMu.Lock()
		alreadySuspended := suspended
		actionMu.Unlock()
		if !alreadySuspended {
			_ = machine.Stop(12 * time.Second)
		}
	case <-ctx.Done():
		actionMu.Lock()
		alreadySuspended := suspended
		actionMu.Unlock()
		if !alreadySuspended {
			_ = machine.Stop(12 * time.Second)
		}
	}
	return nil
}

func registerDaemonRoutes(
	mux *http.ServeMux,
	instName string,
	cfg *InstanceConfig,
	machine *Machine,
	netstack *Netstack,
	actionMu *sync.Mutex,
	suspended *bool,
	triggerStop func(),
	logger *slog.Logger,
) {
	registerDaemonRoutesWithGates(mux, instName, cfg, machine, netstack, actionMu, suspended, nil, nil, triggerStop, logger)
}

func registerDaemonRoutesWithGates(
	mux *http.ServeMux,
	instName string,
	cfg *InstanceConfig,
	machine *Machine,
	netstack *Netstack,
	actionMu *sync.Mutex,
	suspended *bool,
	vsockReadyGate *atomic.Bool,
	bootstrapping *atomic.Bool,
	triggerStop func(),
	logger *slog.Logger,
) {
	writeJSON := func(w http.ResponseWriter, code int, v any) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		_ = json.NewEncoder(w).Encode(v)
	}
	writeErr := func(w http.ResponseWriter, code int, msg string) {
		writeJSON(w, code, map[string]string{"message": msg})
	}

	// 1. VirtioFS 16-slot zero-restart hotplug (wire-compatible with workbench/projects/virtiofs_hotplug.go).
	mux.HandleFunc("/v1/virtiofs/slots", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		writeJSON(w, http.StatusOK, machine.Hotplug().Slots())
	})
	mux.HandleFunc("/v1/virtiofs/mount", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		var req struct {
			HostPath string `json:"host_path"`
			ReadOnly bool   `json:"read_only"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&req); err != nil {
			writeErr(w, http.StatusBadRequest, "invalid request JSON")
			return
		}
		tag, err := machine.Hotplug().Mount(r.Context(), req.HostPath, req.ReadOnly)
		if err != nil {
			switch {
			case errors.Is(err, ErrHotplugInvalidPath):
				writeErr(w, http.StatusBadRequest, err.Error())
			case errors.Is(err, ErrHotplugNoFreeSlots):
				writeErr(w, http.StatusConflict, err.Error())
			case errors.Is(err, ErrHotplugVMNotRunning):
				writeErr(w, http.StatusServiceUnavailable, err.Error())
			case errors.Is(err, ErrHotplugTimeout):
				writeErr(w, http.StatusGatewayTimeout, err.Error())
			default:
				writeErr(w, http.StatusInternalServerError, err.Error())
			}
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"tag": tag})
	})
	mux.HandleFunc("/v1/virtiofs/unmount", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		var req struct {
			Tag      string `json:"tag"`
			HostPath string `json:"host_path"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 64<<10)).Decode(&req); err != nil {
			writeErr(w, http.StatusBadRequest, "invalid request JSON")
			return
		}
		if err := machine.Hotplug().Unmount(r.Context(), req.Tag, req.HostPath); err != nil {
			if errors.Is(err, ErrHotplugSlotNotFound) {
				writeErr(w, http.StatusNotFound, err.Error())
			} else {
				writeErr(w, http.StatusInternalServerError, err.Error())
			}
			return
		}
		writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
	})

	// 2. Native AF_VSOCK bidirectional bridge endpoints.
	mux.HandleFunc("/v1/vsock/connect", machine.Vsock().HandleConnectHTTP)
	mux.HandleFunc("/v1/vsock/reverse-target", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		var req struct {
			VsockPort uint32 `json:"vsock_port"`
			HostAddr  string `json:"host_addr"`
		}
		if err := json.NewDecoder(io.LimitReader(r.Body, 16<<10)).Decode(&req); err != nil {
			writeErr(w, http.StatusBadRequest, "invalid request JSON")
			return
		}
		port := req.VsockPort
		if port == 0 {
			port = VsockPortHostBridge
		}
		if err := machine.Vsock().SetReverseTargetForPort(port, req.HostAddr); err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"vsock_port":      port,
			"host_addr":       machine.Vsock().ReverseTargetForPort(port),
			"reverse_targets": machine.Vsock().ReverseTargets(),
		})
	})

	// 3. Per-account concurrent multi-exit egress routes.
	mux.HandleFunc("/v1/egress/routes", func(w http.ResponseWriter, r *http.Request) {
		router := netstack.AccountRouter()
		if router == nil {
			writeErr(w, http.StatusServiceUnavailable, "account egress router unavailable")
			return
		}
		switch r.Method {
		case http.MethodGet:
			writeJSON(w, http.StatusOK, map[string]any{"routes": router.Routes()})
		case http.MethodPost:
			var req struct {
				Routes []cage.AccountRouteSpec `json:"routes"`
			}
			if err := json.NewDecoder(io.LimitReader(r.Body, 256<<10)).Decode(&req); err != nil {
				writeErr(w, http.StatusBadRequest, "invalid request JSON")
				return
			}
			if err := router.SetRoutes(req.Routes); err != nil {
				writeErr(w, http.StatusBadRequest, err.Error())
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"routes": router.Routes()})
		default:
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		}
	})

	// 3a. Per-account isolation circuit breaker status & control.
	mux.HandleFunc("/v1/egress/account-health", func(w http.ResponseWriter, r *http.Request) {
		router := netstack.AccountRouter()
		if router == nil {
			writeErr(w, http.StatusServiceUnavailable, "account egress router unavailable")
			return
		}
		switch r.Method {
		case http.MethodGet:
			writeJSON(w, http.StatusOK, map[string]any{"accounts": router.AccountHealth()})
		case http.MethodPost:
			var req struct {
				Action    string `json:"action"`
				AccountID string `json:"account_id"`
				Reason    string `json:"reason,omitempty"`
			}
			if err := json.NewDecoder(io.LimitReader(r.Body, 16<<10)).Decode(&req); err != nil {
				writeErr(w, http.StatusBadRequest, "invalid request JSON")
				return
			}
			acctID := strings.TrimSpace(req.AccountID)
			if acctID == "" {
				writeErr(w, http.StatusBadRequest, "missing account_id")
				return
			}
			switch strings.ToLower(strings.TrimSpace(req.Action)) {
			case "revoke":
				closedConns, found := router.RevokeAccount(acctID, req.Reason)
				if !found {
					writeErr(w, http.StatusNotFound, "account route not found")
					return
				}
				writeJSON(w, http.StatusOK, map[string]any{
					"ok":           true,
					"account_id":   acctID,
					"closed_conns": closedConns,
					"accounts":     router.AccountHealth(),
				})
			case "clear":
				if !router.ClearAccountRevoke(acctID) {
					writeErr(w, http.StatusNotFound, "account route not found")
					return
				}
				writeJSON(w, http.StatusOK, map[string]any{
					"ok":         true,
					"account_id": acctID,
					"accounts":   router.AccountHealth(),
				})
			default:
				writeErr(w, http.StatusBadRequest, "unsupported action")
			}
		default:
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
		}
	})

	// 3b. Fail-closed host embedded browser outbound tunnel via AccountEgressRouter / EgressGate.
	mux.HandleFunc("/v1/egress/dial", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		target := strings.TrimSpace(r.Header.Get("X-Target"))
		accountID := strings.TrimSpace(r.Header.Get("X-Account-ID"))
		if target == "" {
			writeErr(w, http.StatusBadRequest, "missing X-Target header")
			return
		}
		router := netstack.AccountRouter()
		if router == nil {
			writeErr(w, http.StatusServiceUnavailable, cage.ErrGateClosed.Error())
			return
		}
		dialCtx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
		upstreamConn, err := router.DialAccountHostContext(dialCtx, accountID, "tcp", target)
		cancel()
		if err != nil {
			if errors.Is(err, cage.ErrGateClosed) || errors.Is(err, cage.ErrAccountRouteNotFound) || errors.Is(err, cage.ErrAccountQuarantined) {
				writeErr(w, http.StatusServiceUnavailable, err.Error())
				return
			}
			writeErr(w, http.StatusBadGateway, err.Error())
			return
		}
		hj, ok := w.(http.Hijacker)
		if !ok {
			_ = upstreamConn.Close()
			writeErr(w, http.StatusInternalServerError, "hijacking unsupported")
			return
		}
		clientConn, bufRW, hjErr := hj.Hijack()
		if hjErr != nil {
			_ = upstreamConn.Close()
			return
		}
		serveHijackedRelayWithUpgrade(clientConn, bufRW, upstreamConn, "ladybox-egress")
	})

	// 4. VZ status, native Suspend (SaveMachineState), and graceful Stop.
	mux.HandleFunc("/v1/vz/status", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		var routes []cage.AccountRouteStatus
		if router := netstack.AccountRouter(); router != nil {
			routes = router.Routes()
		}
		// Quick non-blocking vsock readiness check, gated on synchronous cold-boot
		// ws-sessiond hot-upgrade and mount/identity bootstrap completion.
		gateOpen := vsockReadyGate == nil || vsockReadyGate.Load()
		isBootstrapping := bootstrapping != nil && bootstrapping.Load()
		vsockReady := false
		if gateOpen {
			vsockReady = machine.RPC().IsConnected()
			if !vsockReady {
				probeCtx, cancel := context.WithTimeout(r.Context(), 150*time.Millisecond)
				if c, err := machine.Vsock().Dial(probeCtx, VsockPortRPC); err == nil {
					vsockReady = true
					_ = c.Close()
				}
				cancel()
			}
		}
		writeJSON(w, http.StatusOK, DaemonStatus{
			Instance:       instName,
			PID:            os.Getpid(),
			Running:        true,
			BootMode:       machine.BootMode(),
			Resumed:        machine.Resumed(),
			RosettaActive:  machine.RosettaActive(),
			SSHLocalPort:   netstack.SSHLocalPort(),
			VsockReady:     vsockReady,
			Bootstrapping:  isBootstrapping,
			ReverseTarget:  machine.Vsock().ReverseTarget(),
			ReverseTargets: machine.Vsock().ReverseTargets(),
			AccountRoutes:  routes,
		})
	})

	mux.HandleFunc("/v1/vz/clock-sync", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		syncCtx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
		defer cancel()
		res, err := machine.RPC().SyncClock(syncCtx)
		if err != nil {
			writeErr(w, http.StatusBadGateway, "guest clock sync failed: "+err.Error())
			return
		}
		if logger != nil {
			logger.Info("synced guest clock via ha.sock request", "delta_ms", res.DeltaMs, "method", res.Method)
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":       true,
			"delta_ms": res.DeltaMs,
			"method":   res.Method,
		})
	})

	mux.HandleFunc("/v1/vz/suspend", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		actionMu.Lock()
		defer actionMu.Unlock()
		if !cfg.FastSuspend {
			writeErr(w, http.StatusBadRequest, "fast suspend is disabled")
			return
		}
		if err := machine.Suspend(r.Context()); err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		*suspended = true
		writeJSON(w, http.StatusOK, map[string]bool{"suspended": true})
		go func() {
			time.Sleep(50 * time.Millisecond)
			triggerStop()
		}()
	})

	mux.HandleFunc("/v1/vz/stop", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		writeJSON(w, http.StatusOK, map[string]bool{"stopping": true})
		go func() {
			time.Sleep(50 * time.Millisecond)
			triggerStop()
		}()
	})
}

func baseBuildingOfflinePolicy(base *netguard.Policy) *netguard.Policy {
	p := base.Clone()
	p.Allow = append(p.Allow, baseBuildingFakeIPRules...)
	return p
}

const daemonWakeClockFollowUpDelay = 15 * time.Second

func newDaemonPowerHandlers(
	ctx context.Context,
	gate *cage.EgressGate,
	router *cage.AccountEgressRouter,
	syncClock func(context.Context),
	followUpDelay time.Duration,
	logger *slog.Logger,
) (onSleep func(), onWake func()) {
	if followUpDelay <= 0 {
		followUpDelay = daemonWakeClockFollowUpDelay
	}
	var wakeMu sync.Mutex
	var wakeCancel context.CancelFunc

	cancelPendingWake := func() {
		wakeMu.Lock()
		prev := wakeCancel
		wakeCancel = nil
		wakeMu.Unlock()
		if prev != nil {
			prev()
		}
	}

	drainAll := func(gateReason, routerReason string) {
		if gate != nil {
			gate.Close(gateReason)
		}
		if router != nil {
			closed := router.DrainAll(routerReason)
			_ = router.GlobalRevoked()
			if logger != nil && closed > 0 {
				logger.Info("drained account egress connections on host power transition",
					"reason", routerReason,
					"closed_conns", closed,
				)
			}
		}
	}

	onSleep = func() {
		cancelPendingWake()
		if logger != nil {
			logger.Info("macOS system will sleep; closing egress gate and draining tunnels")
		}
		drainAll("检测到系统即将休眠，外网已主动关闭", "system_will_sleep")
	}

	onWake = func() {
		if logger != nil {
			logger.Info("macOS system powered on; closing egress gate and resynchronizing guest clock")
		}
		drainAll("检测到系统休眠唤醒，外网已关闭，等待重新检查", "system_powered_on")
		if syncClock == nil || ctx.Err() != nil {
			return
		}
		wakeCtx, cancel := context.WithCancel(ctx)
		wakeMu.Lock()
		prev := wakeCancel
		wakeCancel = cancel
		wakeMu.Unlock()
		if prev != nil {
			prev()
		}
		go func() {
			defer cancel()
			syncClock(wakeCtx)
			timer := time.NewTimer(followUpDelay)
			defer timer.Stop()
			select {
			case <-wakeCtx.Done():
				return
			case <-timer.C:
			}
			syncClock(wakeCtx)
		}()
	}

	return onSleep, onWake
}

func syncClockAfterResume(ctx context.Context, rpc *persistentVsockRPC, logger *slog.Logger) {
	if rpc == nil {
		return
	}
	for attempt := 0; attempt < 10; attempt++ {
		if ctx.Err() != nil {
			return
		}
		callCtx, callCancel := context.WithTimeout(ctx, 3*time.Second)
		res, err := rpc.SyncClock(callCtx)
		callCancel()
		if err == nil {
			if logger != nil {
				logger.Info("synced guest clock after wake/resume", "delta_ms", res.DeltaMs, "method", res.Method)
			}
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(300 * time.Millisecond):
		}
	}
}

const (
	daemonCriticalCompactCooldown  = 30 * time.Second
	daemonCriticalCompactTimeout   = 2 * time.Second
	daemonResourceRecoverThreshold = 3
	daemonResourceRecoverCooldown  = 45 * time.Second
	daemonResourceRecoverTimeout   = 35 * time.Second
)

// newResilientGuestResourceReader wraps readFn so that consecutive resource probe
// failures (e.g. if guest ws-sessiond exited or stalled) asynchronously trigger
// recoverFn with cooldown gating while keeping probe calls non-blocking.
func newResilientGuestResourceReader(
	parent context.Context,
	readFn func(ctx context.Context, probeScript string) ([]byte, error),
	recoverFn func(ctx context.Context) error,
	threshold int,
	cooldown time.Duration,
	nowFn func() time.Time,
	logger *slog.Logger,
) func(ctx context.Context, probeScript string) ([]byte, error) {
	if threshold <= 0 {
		threshold = daemonResourceRecoverThreshold
	}
	if cooldown <= 0 {
		cooldown = daemonResourceRecoverCooldown
	}
	if nowFn == nil {
		nowFn = time.Now
	}
	var (
		mu             sync.Mutex
		consecutiveErr int
		recovering     bool
		lastRecoverAt  time.Time
	)
	return func(ctx context.Context, probeScript string) ([]byte, error) {
		data, err := readFn(ctx, probeScript)
		if err == nil {
			mu.Lock()
			consecutiveErr = 0
			mu.Unlock()
			return data, nil
		}
		if recoverFn == nil || parent.Err() != nil {
			return nil, err
		}
		now := nowFn()
		shouldRecover := false
		mu.Lock()
		consecutiveErr++
		if consecutiveErr >= threshold && !recovering && (lastRecoverAt.IsZero() || now.Sub(lastRecoverAt) >= cooldown) {
			recovering = true
			lastRecoverAt = now
			shouldRecover = true
		}
		mu.Unlock()

		if shouldRecover {
			go func() {
				defer func() {
					mu.Lock()
					recovering = false
					mu.Unlock()
				}()
				recCtx, recCancel := context.WithTimeout(parent, daemonResourceRecoverTimeout)
				defer recCancel()
				if recErr := recoverFn(recCtx); recErr != nil && parent.Err() == nil && logger != nil {
					logger.Warn("guest ws-sessiond automatic recovery failed", "err", recErr)
				}
			}()
		}
		return nil, err
	}
}

func newCriticalCompactHook(rpc *persistentVsockRPC, nowFn func() time.Time) func(context.Context) error {
	if nowFn == nil {
		nowFn = time.Now
	}
	var (
		mu     sync.Mutex
		lastAt time.Time
	)
	return func(ctx context.Context) error {
		if rpc == nil {
			return nil
		}
		now := nowFn()
		mu.Lock()
		if !lastAt.IsZero() && now.Sub(lastAt) < daemonCriticalCompactCooldown {
			mu.Unlock()
			return nil
		}
		lastAt = now
		mu.Unlock()

		callCtx, cancel := context.WithTimeout(ctx, daemonCriticalCompactTimeout)
		defer cancel()
		_, _ = rpc.PrepareSuspend(callCtx)
		return nil
	}
}

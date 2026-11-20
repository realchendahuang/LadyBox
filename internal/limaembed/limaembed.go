// Package limaembed runs what Lima's libraries expect of limactl: they start
// the current executable again for some commands (`hostagent`, from
// instance.Start), and look for the guest agent and the templates next to it.
package limaembed

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/sirupsen/logrus"
	"github.com/spf13/cobra"

	"github.com/docker/go-units"
	"github.com/lima-vm/lima/v2/pkg/debugutil"
	"github.com/lima-vm/lima/v2/pkg/driver"
	"github.com/lima-vm/lima/v2/pkg/driver/external/server"
	"github.com/lima-vm/lima/v2/pkg/envutil"
	"github.com/lima-vm/lima/v2/pkg/hostagent"
	"github.com/lima-vm/lima/v2/pkg/hostagent/dns"
	"github.com/lima-vm/lima/v2/pkg/limatype"
	"github.com/lima-vm/lima/v2/pkg/networks/usernet"
	"github.com/lima-vm/lima/v2/pkg/osutil"
	"github.com/lima-vm/sshocker/pkg/reversesshfs"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/exitpolicy"
	"github.com/sylvinus/agent-vm/internal/guard"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/netguard"
	"github.com/sylvinus/agent-vm/internal/state"
	"github.com/sylvinus/agent-vm/internal/vmname"
)

// Run runs args (os.Args[1:]) when they are a command Lima's libraries start
// this executable for, as limactl would, and reports whether they were. Such
// a command never returns: it exits.
func Run(args []string) bool {
	var stopGateControl func()
	var stopJobWatch func()
	i := 0
	for i < len(args) && args[i] == "--debug" {
		i++
	}
	if i == len(args) || args[i] != "hostagent" {
		return false
	}
	var diagnosticStream *diagnostics.Stream
	logger := slog.New(slog.NewJSONHandler(os.Stderr, &slog.HandlerOptions{ReplaceAttr: diagnostics.RedactAttr})).With("source", "vm-hostagent")
	if path := os.Getenv(cage.ConfigEnv); path != "" {
		hostagent.ManageResources = func(ctx context.Context, dir string, cfg *limatype.LimaYAML, balloon driver.MemoryBalloon, read func(context.Context, string) ([]byte, error)) func() {
			maximum, err := units.RAMInBytes(*cfg.Memory)
			if err != nil || *cfg.OS != limatype.LINUX {
				return func() {}
			}
			return cage.StartResourceManager(ctx, dir, uint64(maximum), *cfg.CPUs, read, balloon.SetMemoryTarget)
		}
		store := diagnostics.New(filepath.Dir(path))
		diagnosticStream = store.Stream("vm-hostagent", "warn")
		diagnostics.SetDefault(store)
		// third_party/lima libraries log via logrus.StandardLogger(); bridge them into diagnostics.
		logrus.SetOutput(diagnosticStream)
		logger = slog.New(slog.NewMultiHandler(
			store.SlogHandler(&slog.HandlerOptions{Level: slog.LevelInfo}).WithSource("vm-hostagent"),
			slog.NewJSONHandler(os.Stderr, &slog.HandlerOptions{ReplaceAttr: diagnostics.RedactAttr}),
		))
		defer diagnosticStream.Close()
	}
	if runtime.GOOS == "windows" {
		windowsPath()
	}
	// Lima's own port forwarder, the one patched to never take a port a
	// program of the host serves; not the ssh one.
	os.Unsetenv("LIMA_SSH_PORT_FORWARDER")
	// What the guest may reach (netguard): every connection it opens is made
	// here, by the instance's netstack. An unreadable policy stops the VM
	// rather than leave it open.
	st, err := state.Default()
	if err != nil {
		fatalError(logger, diagnosticStream, "failed to resolve default state directory", err)
	}
	policy, err := netguard.Load(string(st))
	if err != nil {
		fatalError(logger, diagnosticStream, "failed to load netguard policy", err)
	}
	usernet.Outbound = policy.Allows
	if len(policy.Domains) > 0 {
		// Both resolvers the guest can reach: the gateway's, which every
		// query gets whatever the guest's iptables say, and the hostagent's.
		usernet.Names, usernet.Answered = policy.Name, policy.Answered
		dns.Names, dns.Answered = policy.Name, policy.Answered
	}
	if path := os.Getenv(cage.ConfigEnv); path != "" {
		stopJobWatch, err = cage.WatchJobStop(filepath.Dir(path), os.Getenv(cage.JobEnv), notifyHostagentStop)
		if err != nil {
			fatalError(logger, diagnosticStream, "failed to start job stop watcher", err)
		}
		cfg, err := cage.Load(path)
		if err != nil {
			fatalError(logger, diagnosticStream, "failed to load cage config", err)
		}
		if err = cfg.RequireManagedProxy(filepath.Dir(path)); err != nil {
			fatalError(logger, diagnosticStream, "managed proxy requirement failed", err)
		}
		usernet.Names, usernet.Answered = nil, nil
		dns.Names, dns.Answered = nil, nil
		name := args[len(args)-1]
		if name == vmname.Template+"-building" {
			// Verify proxy egress and non-Mainland exit before opening the base
			// builder's network path. Project VMs always start with GateClosed.
			probeCtx, cancelProbe := context.WithTimeout(context.Background(), 20*time.Second)
			exitIP, traceLoc, probeErr := cage.ProbeExitIPWithLoc(probeCtx, cfg)
			cancelProbe()
			if probeErr != nil {
				fatalError(logger, diagnosticStream, "构建基础镜像前出口检测失败", probeErr)
			}
			if exitState, msg := exitpolicy.CheckBasicPolicy(cfg.ExitPolicy, exitIP, traceLoc); exitState != exitpolicy.Passed {
				logger.Error("构建基础镜像前出口被拒绝", "exit_ip", exitIP, "reason", msg)
				if diagnosticStream != nil {
					_ = diagnosticStream.Close()
				}
				os.Exit(1)
			}
			egress, err := cage.NewEgress(cfg)
			if err != nil {
				fatalError(logger, diagnosticStream, "failed to initialize egress", err)
			}
			usernet.Outbound, usernet.GuestDial = egress.Allows, egress.DialContext
			usernet.DNSExchange, dns.Exchange = egress.ExchangeDNS, egress.ExchangeDNS
		} else {
			gate, err := cage.NewEgressGate(cfg)
			if err != nil {
				fatalError(logger, diagnosticStream, "failed to initialize egress gate", err)
			}
			if stopGateControl, err = cage.StartGateControl(path, filepath.Join(string(st), "lima", name), gate); err != nil {
				fatalError(logger, diagnosticStream, "failed to start gate control", err)
			}
			if name == "mac" {
				// The installed Mac profile binds this exact VZ instance. Other
				// workloads retain their existing switch behavior.
				if binding, err := guestos.LoadMacOSProfile(filepath.Dir(path)); err != nil {
					fatalError(logger, diagnosticStream, "failed to load macOS profile", err)
				} else if binding != nil && binding.Instance == name {
					usernet.DroppedIPv6 = gate.ObserveDroppedIPv6
				}
			}
			usernet.Outbound, usernet.GuestDial = gate.Allows, gate.DialContext
			usernet.DNSExchange, dns.Exchange = gate.ExchangeDNS, gate.ExchangeDNS
		}
		if err := cfg.RecordRunning(string(st), args[len(args)-1]); err != nil {
			fatalError(logger, diagnosticStream, "failed to record running instance", err)
		}
	}
	// Protect host-executed files (.claude/settings.json, .mcp.json, .git/hooks,
	// .vscode/tasks.json, .envrc, etc.) inside shared directories so a guest
	// cannot plant hooks that execute on the host outside the proxy boundary.
	g, err := guard.Load(string(st), args[len(args)-1])
	if err != nil {
		fatalError(logger, diagnosticStream, "failed to load file guard", err)
	}
	if os.Getenv(cage.ConfigEnv) != "" && os.Getenv("CAGE_INTERACTIVE_GUARD") != "1" {
		g.Ask = func(context.Context, string, string) (bool, bool) { return false, true }
	}
	reversesshfs.Guard = g.Allow
	root := &cobra.Command{
		Use:           "agent-vm",
		SilenceUsage:  true,
		SilenceErrors: true,
		PersistentPreRun: func(cmd *cobra.Command, _ []string) {
			if debug, _ := cmd.Flags().GetBool("debug"); debug {
				// Bridge debug verbosity to third_party/lima's logrus logger.
				logrus.SetLevel(logrus.DebugLevel)
				debugutil.Debug = true
			}
		},
	}
	root.PersistentFlags().Bool("debug", false, "debug mode")
	root.AddCommand(newHostagentCommand())
	root.SetArgs(args)
	// Its events, as limactl's, and a notice for each port it forwards. The
	// instance is the last argument.
	root.SetOut(newEventWatch(os.Stdout, args[len(args)-1]))
	if diagnosticStream != nil {
		root.SetErr(diagnosticStream)
	}

	err = root.Execute()
	if stopJobWatch != nil {
		stopJobWatch()
	}
	if stopGateControl != nil {
		stopGateControl()
	}
	server.Disconnect()
	osutil.HandleExitError(err)
	if err != nil {
		fatalError(logger, diagnosticStream, "hostagent command failed", err)
	}
	os.Exit(0)
	return true
}

func fatalError(logger *slog.Logger, stream *diagnostics.Stream, msg string, err error) {
	if err != nil {
		logger.Error(msg, "error", err)
	} else {
		logger.Error(msg)
	}
	if stream != nil {
		_ = stream.Close()
	}
	os.Exit(1)
}

// windowsPath puts QEMU's usual folders on PATH, as limactl's main does.
func windowsPath() {
	if extras, ok := os.LookupEnv("_LIMA_WINDOWS_EXTRA_PATH"); ok && strings.TrimSpace(extras) != "" {
		_ = os.Setenv("PATH", strings.TrimSpace(extras)+string(filepath.ListSeparator)+os.Getenv("PATH"))
	}
	p := os.Getenv("PATH")
	if np := envutil.AppendDirsToPath(p, envutil.PlatformCommonToolDirs); np != p {
		_ = os.Setenv("PATH", np)
	}
}

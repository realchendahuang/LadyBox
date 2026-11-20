package safety

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/containers/gvisor-tap-vsock/pkg/types"
	"github.com/containers/gvisor-tap-vsock/pkg/virtualnetwork"
	"github.com/google/uuid"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

type windowsHostNetwork struct {
	cancel context.CancelFunc
	done   chan struct{}
}

const windowsPacketDisconnectedReason = "Windows 客机网络通道已断开，等待重新检查"

// WindowsPacketMACs deterministically derives unique Hyper-V OUI (00:15:5d)
// gateway and guest MAC addresses per VM UUID, matching NetworkRuntime.cs.
func WindowsPacketMACs(vmID uuid.UUID) (gatewayMAC, guestMAC string) {
	digest := sha256.Sum256([]byte("windows-packet-mac-v1:" + strings.ToLower(vmID.String())))
	gw := [6]byte{0x00, 0x15, 0x5d, digest[0] & 0x7f, digest[1], (digest[2] & 0xfc) | 0x02}
	guest := [6]byte{0x00, 0x15, 0x5d, digest[3] & 0x7f, digest[4], (digest[5] & 0xfc) | 0x03}
	format := func(b [6]byte) string {
		return fmt.Sprintf("%02x:%02x:%02x:%02x:%02x:%02x", b[0], b[1], b[2], b[3], b[4], b[5])
	}
	return format(gw), format(guest)
}

// StartWindowsNetwork launches the dedicated Windows packet helper process and waits
// until its authenticated egress gate becomes reachable.
func (s *Service) StartWindowsNetwork() error {
	exe := ""
	if s.deps.Runtime != nil {
		exe = s.deps.Runtime.Exe()
	}
	s.mu.Lock()
	if current := s.windowsNetwork; current != nil {
		select {
		case <-current.done:
			s.windowsNetwork = nil
		default:
			s.mu.Unlock()
			return nil
		}
	}
	if s.closing() || exe == "" {
		s.mu.Unlock()
		return errors.New("Windows 客机网络服务尚未准备好")
	}
	ctx, cancel := context.WithCancel(s.lifetimeContext())
	process := &windowsHostNetwork{cancel: cancel, done: make(chan struct{})}
	s.windowsNetwork = process
	s.mu.Unlock()

	cmd := exec.CommandContext(ctx, exe, "windows-network-host")
	cmd.Env = append(os.Environ(), cage.ConfigEnv+"="+s.configPath())
	cmd.Stdout = io.Discard
	cmd.Stderr = io.Discard
	host.HideCommandWindow(cmd)
	if err := cmd.Start(); err != nil {
		cancel()
		s.mu.Lock()
		if s.windowsNetwork == process {
			s.windowsNetwork = nil
		}
		s.mu.Unlock()
		close(process.done)
		return err
	}
	s.bgGroup.Go(func() error {
		defer close(process.done)
		_ = cmd.Wait()
		return nil
	})
	// Publish only after the real authenticated host gate is reachable.
	wait, cancelWait := context.WithTimeout(s.operationContext(), 30*time.Second)
	defer cancelWait()
	for {
		if gate, err := s.GateClient(); err == nil {
			if state, e := gate.Status(wait); e == nil {
				s.PublishGate(state)
				return nil
			}
		}
		select {
		case <-process.done:
			return errors.New("Windows 客机网络服务未能启动")
		case <-wait.Done():
			cancel()
			<-process.done
			return errors.New("Windows 客机网络服务启动超时")
		case <-time.After(100 * time.Millisecond):
		}
	}
}

// CloseWindowsNetwork stops the Windows packet helper process if running.
func (s *Service) CloseWindowsNetwork() {
	s.mu.Lock()
	network := s.windowsNetwork
	s.windowsNetwork = nil
	s.mu.Unlock()
	if network != nil {
		network.cancel()
		<-network.done
	}
}

// ServeWindowsPacketNetwork runs the standalone Windows packet network host child.
// This child owns the complete packet stack and gate, just as the Linux VM's
// hostagent does. Process exit also retires gvisor's listeners and goroutines.
func ServeWindowsPacketNetwork(configPath string) error {
	if runtime.GOOS != "windows" {
		return errors.New("Windows 客机网络需要 Windows Hyper-V 主机")
	}
	if err := containWindowsNetworkProcess(); err != nil {
		return err
	}
	profile := filepath.Dir(configPath)
	binding, err := guestos.LoadWindowsProfile(profile)
	if err != nil || binding == nil {
		return errors.New("Windows 客机尚未绑定")
	}
	cfg, err := core.LoadConfig(configPath)
	if err != nil {
		return err
	}
	gate, err := cage.NewEgressGate(cfg)
	if err != nil {
		return err
	}
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	defer gate.Close("Windows 客机网络已停止")
	var stop func()
	defer func() {
		if stop != nil {
			stop()
		}
	}()
	gatewayMAC, guestMAC := WindowsPacketMACs(binding.VMID)
	network, err := virtualnetwork.New(&types.Configuration{
		Subnet: "192.168.127.0/24", GatewayIP: "192.168.127.1", GatewayMacAddress: gatewayMAC, MTU: 1500,
		DHCPStaticLeases: map[string]string{"192.168.127.2": guestMAC},
		NAT:              map[string]string{}, Forwards: map[string]string{}, Outbound: gate.Allows, DialContext: gate.DialContext, DNSExchange: gate.ExchangeDNS,
	})
	if err != nil {
		return err
	}
	for ctx.Err() == nil {
		command, err := guestos.WindowsRelayCommand(ctx, profile, "network-stream")
		if err != nil {
			return err
		}
		conn, err := openWindowsPacketRelay(ctx, command, binding)
		if err == nil {
			if stop == nil {
				stop, err = cage.StartGateControl(configPath, binding.InstanceDirectory, gate)
				if err != nil {
					_ = conn.Close()
					return err
				}
			}
			_ = network.AcceptQemu(ctx, conn)
			_ = conn.Close()
		}
		gate.Close(windowsPacketDisconnectedReason)
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(time.Second):
		}
	}
	return nil
}

type windowsPacketRelay struct {
	net.Conn
	closeOnce sync.Once
	finish    func()
}

func (c *windowsPacketRelay) Close() error {
	c.closeOnce.Do(func() { _ = c.Conn.Close(); c.finish() })
	return nil
}

func openWindowsPacketRelay(parent context.Context, cmd *exec.Cmd, binding *guestos.WindowsProfile) (net.Conn, error) {
	input, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	output, err := cmd.StdoutPipe()
	if err != nil {
		_ = input.Close()
		return nil, err
	}
	diagnostic, err := cmd.StderrPipe()
	if err != nil {
		_ = input.Close()
		_ = output.Close()
		return nil, err
	}
	if err = cmd.Start(); err != nil {
		_ = input.Close()
		_ = output.Close()
		_ = diagnostic.Close()
		return nil, err
	}
	deadlineDone := make(chan struct{})
	deadline := time.AfterFunc(25*time.Second, func() { defer close(deadlineDone); _ = cmd.Process.Kill(); _ = diagnostic.Close() })
	reader := bufio.NewReaderSize(diagnostic, 4096)
	err = readWindowsPacketReady(reader, binding)
	stopped := core.CancelWindowsAdmissionDeadline(deadline, deadlineDone)
	if err != nil || !stopped || parent.Err() != nil {
		_ = input.Close()
		_ = output.Close()
		_ = diagnostic.Close()
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return nil, errors.New("Windows 专用网络尚未建立，外网保持关闭")
	}
	diagnosticDone := make(chan struct{})
	go func() { defer close(diagnosticDone); _, _ = io.Copy(io.Discard, reader) }()
	local, remote := net.Pipe()
	done := make(chan struct{})
	writeDone := make(chan struct{})
	go func() { defer close(writeDone); _, _ = io.Copy(input, remote); _ = input.Close() }()
	go func() {
		defer close(done)
		_, _ = io.Copy(remote, output)
		_ = remote.Close()
		_ = input.Close()
		_ = output.Close()
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		<-writeDone
		_ = cmd.Wait()
		_ = diagnostic.Close()
		<-diagnosticDone
	}()
	connection := &windowsPacketRelay{Conn: local, finish: func() {
		_ = remote.Close()
		_ = input.Close()
		_ = output.Close()
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		<-done
	}}
	return connection, nil
}

func readWindowsPacketReady(reader *bufio.Reader, binding *guestos.WindowsProfile) error {
	line, err := reader.ReadSlice('\n')
	if err != nil {
		return err
	}
	var ready struct {
		Ready     bool   `json:"network_ready"`
		Version   int    `json:"version"`
		VMID      string `json:"vm_id"`
		SID       string `json:"gui_user_sid"`
		Session   string `json:"session"`
		Network   string `json:"network"`
		Available bool   `json:"available"`
	}
	if json.Unmarshal(line, &ready) != nil || binding == nil || !ready.Ready || ready.Version != 1 || ready.VMID != binding.VMID.String() || ready.SID != binding.GUIUserSID || ready.Network != "packet" || !ready.Available || len(ready.Session) == 0 || len(ready.Session) > 128 {
		return errors.New("Windows 专用网络身份或就绪回执无效")
	}
	return nil
}

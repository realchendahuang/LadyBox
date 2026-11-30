// SPDX-FileCopyrightText: Copyright The Lima Authors
// SPDX-License-Identifier: Apache-2.0

package hostagent

import (
	"context"
	"errors"
	"net"
	"testing"

	"github.com/lima-vm/lima/v2/pkg/driver"
	"github.com/lima-vm/lima/v2/pkg/limatype"
)

type stubBaseDriver struct {
	name string
}

func (s *stubBaseDriver) Validate(context.Context) error                           { return nil }
func (s *stubBaseDriver) Create(context.Context) error                             { return nil }
func (s *stubBaseDriver) CreateDisk(context.Context) error                         { return nil }
func (s *stubBaseDriver) Start(context.Context) (chan error, error)                { return nil, nil }
func (s *stubBaseDriver) Stop(context.Context) error                               { return nil }
func (s *stubBaseDriver) Delete(context.Context) error                             { return nil }
func (s *stubBaseDriver) InspectStatus(context.Context, *limatype.Instance) string { return "" }
func (s *stubBaseDriver) BootScripts(context.Context) (map[string][]byte, error)   { return nil, nil }
func (s *stubBaseDriver) RunGUI(context.Context) error                             { return nil }
func (s *stubBaseDriver) ChangeDisplayPassword(context.Context, string) error      { return nil }
func (s *stubBaseDriver) DisplayConnection(context.Context) (string, error)        { return "", nil }
func (s *stubBaseDriver) CreateSnapshot(context.Context, string) error             { return nil }
func (s *stubBaseDriver) ApplySnapshot(context.Context, string) error              { return nil }
func (s *stubBaseDriver) DeleteSnapshot(context.Context, string) error             { return nil }
func (s *stubBaseDriver) ListSnapshots(context.Context) (string, error)            { return "", nil }
func (s *stubBaseDriver) ForwardGuestAgent(context.Context) bool                   { return false }
func (s *stubBaseDriver) GuestAgentConn(context.Context) (net.Conn, string, error) {
	return nil, "", nil
}
func (s *stubBaseDriver) Info(context.Context) driver.Info { return driver.Info{Name: s.name} }
func (s *stubBaseDriver) Configure(context.Context, *limatype.Instance) (*driver.ConfiguredDriver, error) {
	return &driver.ConfiguredDriver{Driver: s}, nil
}
func (s *stubBaseDriver) SSHAddress(context.Context) (string, error)  { return "127.0.0.1", nil }
func (s *stubBaseDriver) AdditionalSetupForSSH(context.Context) error { return nil }

type stubHotplugDriver struct {
	stubBaseDriver
	slots      *driver.VirtioFSSlotsStatus
	mountTag   string
	mountPath  string
	mountRO    bool
	unmountTag string
	unmountDir string
}

func (s *stubHotplugDriver) VirtioFSSlots(context.Context) (*driver.VirtioFSSlotsStatus, error) {
	return s.slots, nil
}

func (s *stubHotplugDriver) MountVirtioFS(_ context.Context, hostPath string, readOnly bool) (string, error) {
	s.mountPath = hostPath
	s.mountRO = readOnly
	return s.mountTag, nil
}

func (s *stubHotplugDriver) UnmountVirtioFS(_ context.Context, tag, hostPath string) error {
	s.unmountTag = tag
	s.unmountDir = hostPath
	return nil
}

func TestHostAgentVirtioFSHotplugDelegation(t *testing.T) {
	ctx := context.Background()

	t.Run("unwraps ConfiguredDriver and delegates hotplug operations", func(t *testing.T) {
		hp := &stubHotplugDriver{
			stubBaseDriver: stubBaseDriver{name: "vz"},
			slots: &driver.VirtioFSSlotsStatus{
				Supported: true,
				Total:     16,
				Available: 16,
			},
			mountTag: "ladybox-hot-00",
		}
		agent := &HostAgent{driver: &driver.ConfiguredDriver{Driver: hp}}

		slots, err := agent.VirtioFSSlots(ctx)
		if err != nil || !slots.Supported || slots.Total != 16 {
			t.Fatalf("unexpected slots result: slots=%+v err=%v", slots, err)
		}

		tag, err := agent.MountVirtioFS(ctx, "/tmp/demo", true)
		if err != nil || tag != "ladybox-hot-00" || hp.mountPath != "/tmp/demo" || !hp.mountRO {
			t.Fatalf("unexpected mount result: tag=%q path=%q ro=%v err=%v", tag, hp.mountPath, hp.mountRO, err)
		}

		if err := agent.UnmountVirtioFS(ctx, "ladybox-hot-00", ""); err != nil || hp.unmountTag != "ladybox-hot-00" {
			t.Fatalf("unexpected unmount result: tag=%q err=%v", hp.unmountTag, err)
		}
	})

	t.Run("returns ErrDriverNotVirtioFSHotplugger for unsupported drivers", func(t *testing.T) {
		agent := &HostAgent{driver: &driver.ConfiguredDriver{Driver: &stubBaseDriver{name: "qemu"}}}
		if _, err := agent.VirtioFSSlots(ctx); !errors.Is(err, driver.ErrDriverNotVirtioFSHotplugger) {
			t.Fatalf("expected ErrDriverNotVirtioFSHotplugger from Slots, got %v", err)
		}
		if _, err := agent.MountVirtioFS(ctx, "/tmp/demo", false); !errors.Is(err, driver.ErrDriverNotVirtioFSHotplugger) {
			t.Fatalf("expected ErrDriverNotVirtioFSHotplugger from Mount, got %v", err)
		}
		if err := agent.UnmountVirtioFS(ctx, "ladybox-hot-00", ""); !errors.Is(err, driver.ErrDriverNotVirtioFSHotplugger) {
			t.Fatalf("expected ErrDriverNotVirtioFSHotplugger from Unmount, got %v", err)
		}
	})
}

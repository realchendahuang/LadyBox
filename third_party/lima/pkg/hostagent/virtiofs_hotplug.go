// SPDX-FileCopyrightText: Copyright The Lima Authors
// SPDX-License-Identifier: Apache-2.0

package hostagent

import (
	"context"
	"fmt"

	"github.com/lima-vm/lima/v2/pkg/driver"
)

func (a *HostAgent) virtioFSHotplugger(ctx context.Context) (driver.VirtioFSHotplugger, error) {
	inner := a.driver
	if cd, ok := a.driver.(*driver.ConfiguredDriver); ok {
		inner = cd.Driver
	}
	hp, ok := inner.(driver.VirtioFSHotplugger)
	if !ok {
		name := ""
		if a.driver != nil {
			name = a.driver.Info(ctx).Name
		}
		return nil, fmt.Errorf("driver %q: %w", name, driver.ErrDriverNotVirtioFSHotplugger)
	}
	return hp, nil
}

// VirtioFSSlots returns the current VirtioFS hotplug slot pool state from the active driver.
func (a *HostAgent) VirtioFSSlots(ctx context.Context) (*driver.VirtioFSSlotsStatus, error) {
	hp, err := a.virtioFSHotplugger(ctx)
	if err != nil {
		return nil, err
	}
	return hp.VirtioFSSlots(ctx)
}

// MountVirtioFS binds hostPath to a free VirtioFS hotplug slot and returns its virtiofs tag.
func (a *HostAgent) MountVirtioFS(ctx context.Context, hostPath string, readOnly bool) (string, error) {
	hp, err := a.virtioFSHotplugger(ctx)
	if err != nil {
		return "", err
	}
	return hp.MountVirtioFS(ctx, hostPath, readOnly)
}

// UnmountVirtioFS revokes the host directory share and frees the matching VirtioFS hotplug slot.
func (a *HostAgent) UnmountVirtioFS(ctx context.Context, tag, hostPath string) error {
	hp, err := a.virtioFSHotplugger(ctx)
	if err != nil {
		return err
	}
	return hp.UnmountVirtioFS(ctx, tag, hostPath)
}

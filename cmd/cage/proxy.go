package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func proxyCommand(ctx context.Context, command, profile string, cfg cage.Config) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if command == "proxy-stop" {
		if err := closeManagedGates(ctx, profile); err != nil {
			return err
		}
		return managedproxy.Stop(profile)
	}
	p, err := managedproxy.Applied(profile, cfg.ProxyURL, cfg.ProxyRevision)
	if err != nil {
		return err
	}
	name, err := managedproxy.PhysicalInterface(ctx)
	if err != nil {
		_ = closeManagedGates(ctx, profile)
		return err
	}
	bound, _ := managedproxy.BoundInterface(filepath.Join(managedproxy.Dir(profile), "config.yaml"))
	if bound == name && managedproxy.Running(ctx, profile, p) {
		return nil
	}
	if err = closeManagedGates(ctx, profile); err != nil {
		return err
	}
	p.Revision = managedproxy.Token()
	cfg.ProxyRevision = p.Revision
	if err = writeProxyConfigLocked(profile, p, cfg); err != nil {
		return err
	}
	files, err := managedGateFiles(profile)
	if err != nil {
		return err
	}
	for _, file := range files {
		if client, e := cage.OpenGateClient(filepath.Dir(file)); e == nil {
			if _, e = client.Status(ctx); e == nil {
				if _, e = client.SyncProxyRevision(ctx); e != nil {
					return e
				}
			}
		}
	}
	return managedproxy.Start(ctx, profile, p)
}

// writeProxyConfigLocked acquires the profile's controller lock briefly while
// updating proxy sources and config.json so it cannot race with a starting
// desktop controller.
func writeProxyConfigLocked(profile string, p managedproxy.Store, cfg cage.Config) error {
	lock, err := core.OpenControllerLock(profile, os.O_CREATE|os.O_RDWR)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err := core.LockController(lock); err != nil {
		if core.ControllerLockContended(err) {
			return errors.New("检测到 LadyBox 桌面端控制服务正在运行。为避免并发覆写代理配置或导致桌面端状态失同步，请在 LadyBox 桌面端中切换/启停代理，或先退出桌面端后再执行 ladybox proxy-start。")
		}
		return err
	}
	defer func() { _ = core.UnlockController(lock) }()
	if err := p.Save(profile); err != nil {
		return err
	}
	path := os.Getenv(cage.ConfigEnv)
	if path == "" {
		path = filepath.Join(profile, "config.json")
	}
	data, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	return managedproxy.Write(path, data)
}

func closeManagedGates(ctx context.Context, profile string) error {
	files, err := managedGateFiles(profile)
	if err != nil {
		return err
	}
	for _, file := range files {
		if client, e := cage.OpenGateClient(filepath.Dir(file)); e == nil {
			if _, e = client.Status(ctx); e == nil {
				if _, e = client.Close(ctx, "代理核心停止或重启，等待重新检测"); e != nil {
					return e
				}
			}
		}
	}
	return nil
}

func managedGateFiles(profile string) ([]string, error) {
	files, _ := filepath.Glob(filepath.Join(profile, "state", "lima", "*", "cage-gate.json"))
	return files, nil
}

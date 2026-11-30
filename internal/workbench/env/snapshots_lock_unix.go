//go:build !windows

package env

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"

	"golang.org/x/sys/unix"
)

func acquireExclusiveStorageLock(profile string) (*os.File, error) {
	if _, err := os.Stat(filepath.Join(profile, "environment-storage-pending.json")); err == nil {
		return nil, errors.New("检测到未完成的存储迁移，请先在设置中完成环境存储恢复后再操作快照")
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	f, err := os.OpenFile(filepath.Join(profile, "environment-storage.lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := unix.Flock(int(f.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		_ = f.Close()
		if errors.Is(err, unix.EWOULDBLOCK) {
			return nil, errors.New("环境存储正在被运行中的虚拟机或迁移任务占用，请稍后重试")
		}
		return nil, err
	}
	return f, nil
}

func snapshotProcessAlive(pid int) bool {
	if pid < 1 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}

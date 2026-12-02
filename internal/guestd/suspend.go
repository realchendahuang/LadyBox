package guestd

import (
	"errors"
	"os"
	"syscall"
)

func writeDropCaches(path string) (bool, error) {
	f, err := os.OpenFile(path, os.O_WRONLY, 0)
	if err != nil {
		if isIgnorableDropCachesErr(err) {
			return false, nil
		}
		return false, err
	}
	_, werr := f.WriteString("3\n")
	cerr := f.Close()
	if werr != nil {
		if isIgnorableDropCachesErr(werr) {
			return false, nil
		}
		return false, werr
	}
	if cerr != nil {
		if isIgnorableDropCachesErr(cerr) {
			return false, nil
		}
		return false, cerr
	}
	return true, nil
}

func isIgnorableDropCachesErr(err error) bool {
	return errors.Is(err, os.ErrPermission) ||
		errors.Is(err, os.ErrNotExist) ||
		errors.Is(err, syscall.EACCES) ||
		errors.Is(err, syscall.EPERM) ||
		errors.Is(err, syscall.EROFS)
}

func prepareSuspendWith(syncFn func(), dropCachesPath, procRoot string, pageSize int) (PrepareSuspendResult, error) {
	var res PrepareSuspendResult
	if syncFn != nil {
		syncFn()
		res.Synced = true
	}
	if dropCachesPath != "" {
		dropped, err := writeDropCaches(dropCachesPath)
		if err != nil {
			return res, err
		}
		res.CachesDropped = dropped
	}
	if procRoot != "" {
		memTotal, memAvail, _, _, _, balloonBytes, _, _, err := readMemAndBalloonFromProc(procRoot, pageSize)
		if err == nil {
			res.MemTotalBytes = memTotal
			res.MemAvailableBytes = memAvail
			res.BalloonBytes = balloonBytes
		}
	}
	return res, nil
}

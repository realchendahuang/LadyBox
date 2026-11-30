package managedproxy

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/sylvinus/agent-vm/internal/host"
)

const (
	controlSocketRecordName = "control-socket.json"
	controlSocketFileName   = "control.sock"
	maxControlSocketRecord  = 4096
	// macOS sockaddr_un.sun_path is 104 bytes including NUL terminator.
	maxUnixSocketPathLen = 103
)

type controlSocketRecord struct {
	Socket string `json:"socket"`
}

func controlSocketRecordPath(profile string) string {
	return filepath.Join(Dir(profile), controlSocketRecordName)
}

func readControlSocketRecord(profile string) (string, error) {
	recordPath := controlSocketRecordPath(profile)
	lstatInfo, err := os.Lstat(recordPath)
	if err != nil {
		return "", err
	}
	if err := host.CheckPrivateFile(recordPath); err != nil {
		return "", err
	}
	f, err := os.Open(recordPath)
	if err != nil {
		return "", err
	}
	defer f.Close()
	openInfo, err := f.Stat()
	if err != nil || !openInfo.Mode().IsRegular() || !os.SameFile(lstatInfo, openInfo) {
		return "", errors.New("proxy control socket record changed during read")
	}
	data, err := io.ReadAll(io.LimitReader(f, maxControlSocketRecord+1))
	if err != nil {
		return "", err
	}
	if len(data) > maxControlSocketRecord {
		return "", errors.New("proxy control socket record too large")
	}
	var rec controlSocketRecord
	if err := json.Unmarshal(data, &rec); err != nil {
		return "", errors.New("proxy control socket record invalid")
	}
	if rec.Socket == "" || !filepath.IsAbs(rec.Socket) || filepath.Base(rec.Socket) != controlSocketFileName {
		return "", errors.New("proxy control socket path invalid")
	}
	if runtime.GOOS != "windows" && len(rec.Socket) > maxUnixSocketPathLen {
		return "", errors.New("proxy control socket path exceeds unix limit")
	}
	return rec.Socket, nil
}

// Socket returns the recorded private control socket path for profile, or ""
// if no control socket has been prepared. It never returns a predictable /tmp path.
func Socket(profile string) string {
	sock, err := readControlSocketRecord(profile)
	if err != nil {
		return ""
	}
	return sock
}

// PrepareSocket allocates a fresh unpredictable private directory for the
// managed proxy core's control socket and persists its path in a 0600 record
// under Dir(profile).
func PrepareSocket(profile string) (string, error) {
	cleanupControlSocket(profile)
	dir, err := os.MkdirTemp(socketTempDir(), "cage-proxy-")
	if err != nil {
		return "", err
	}
	if err := host.EnsurePrivateDir(dir); err != nil {
		_ = os.RemoveAll(dir)
		return "", err
	}
	if err := verifyPrivateSocketDir(dir); err != nil {
		_ = os.RemoveAll(dir)
		return "", err
	}
	sock := filepath.Join(dir, controlSocketFileName)
	if runtime.GOOS != "windows" && len(sock) > maxUnixSocketPathLen {
		_ = os.RemoveAll(dir)
		return "", fmt.Errorf("proxy control socket path exceeds %d bytes", maxUnixSocketPathLen)
	}
	data, err := json.Marshal(controlSocketRecord{Socket: sock})
	if err != nil {
		_ = os.RemoveAll(dir)
		return "", err
	}
	if err := Write(controlSocketRecordPath(profile), append(data, '\n')); err != nil {
		_ = os.RemoveAll(dir)
		return "", err
	}
	return sock, nil
}

func isOwnedSocketDirPath(dir string) bool {
	base := filepath.Base(dir)
	if !strings.HasPrefix(base, "cage-proxy-") {
		return false
	}
	parent := filepath.Clean(filepath.Dir(dir))
	expected := socketTempDir()
	if expected == "" {
		expected = os.TempDir()
	}
	expected = filepath.Clean(expected)
	if parent == expected {
		return true
	}
	if resolved, err := filepath.EvalSymlinks(expected); err == nil && parent == filepath.Clean(resolved) {
		return true
	}
	return false
}

func cleanupControlSocket(profile string) {
	sock, err := readControlSocketRecord(profile)
	if err == nil && sock != "" {
		dir := filepath.Dir(sock)
		if isOwnedSocketDirPath(dir) && verifyPrivateSocketDir(dir) == nil {
			if info, stErr := os.Lstat(sock); stErr == nil && info.Mode()&os.ModeSymlink == 0 {
				_ = os.Remove(sock)
			}
			_ = os.RemoveAll(dir)
		}
	}
	_ = os.Remove(controlSocketRecordPath(profile))
}

func resolveVerifiedControlSocket(profile string) (string, error) {
	sock, err := readControlSocketRecord(profile)
	if err != nil {
		return "", err
	}
	if err := verifyControlSocket(sock); err != nil {
		return "", err
	}
	return sock, nil
}

func protectControlSocket(sockPath string) error {
	if err := verifyPrivateSocketDir(filepath.Dir(sockPath)); err != nil {
		return err
	}
	if err := verifySocketOwnerAndType(sockPath); err != nil {
		return err
	}
	if err := host.ProtectFile(sockPath); err != nil {
		return err
	}
	return verifyControlSocket(sockPath)
}

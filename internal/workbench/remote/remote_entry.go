package remote

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/version"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

type remoteInstance struct {
	ID string `json:"id"`
}

func quarantineCorruptFile(path string) (string, error) {
	ts := time.Now().UTC().Format("20060102T150405.000000000Z")
	base := path + ".corrupt." + ts
	for i := 0; i < 16; i++ {
		dst := base
		if i > 0 {
			dst = fmt.Sprintf("%s.%d", base, i)
		}
		if _, err := os.Lstat(dst); err == nil {
			continue
		} else if !os.IsNotExist(err) {
			return "", err
		}
		if err := os.Rename(path, dst); err != nil {
			return "", err
		}
		return dst, nil
	}
	return "", fmt.Errorf("无法为损坏配置文件分配隔离备份名: %s", filepath.Base(path))
}

// EnsureRemoteInstance loads or initializes the persistent 64-hex instance identity stored under profile.
// The instance identity belongs to persistent server data, not its address,
// filesystem spelling, current process or the client's operating system.
// If remote-instance.json is truncated, 0-byte, or contains an invalid ID, it is atomically
// quarantined to remote-instance.json.corrupt.<ts> before regenerating a fresh 64-hex ID.
func EnsureRemoteInstance(profile string) (string, error) {
	path := filepath.Join(profile, "remote-instance.json")
	if err := host.CheckPrivateFile(path); err == nil {
		data, readErr := os.ReadFile(path)
		if readErr != nil {
			return "", readErr
		}
		var instance remoteInstance
		if len(bytes.TrimSpace(data)) == 0 || json.Unmarshal(data, &instance) != nil || !core.IsValidRemoteInstanceID(instance.ID) {
			backup, qErr := quarantineCorruptFile(path)
			if qErr != nil {
				return "", errors.New("远程实例身份记录损坏且无法隔离备份，请保留数据并检查配置")
			}
			slog.Default().Warn("quarantined corrupt remote-instance.json and regenerating identity",
				slog.String("path", path),
				slog.String("backup", backup),
			)
		} else {
			return instance.ID, nil
		}
	} else if !os.IsNotExist(err) {
		return "", err
	}
	instance := remoteInstance{ID: core.RandomToken()}
	if err := core.WritePrivate(path, instance); err != nil {
		return "", err
	}
	return instance.ID, nil
}

// RemoteEntry describes the server's capabilities and optional one-time attach ticket returned to remote callers.
type RemoteEntry struct {
	APIProtocol  int             `json:"api_protocol"`
	InstanceID   string          `json:"instance_id"`
	Version      string          `json:"version"`
	Platform     string          `json:"platform"`
	Runtime      string          `json:"runtime"`
	Origin       string          `json:"origin"`
	Ticket       string          `json:"ticket,omitempty"`
	RemoteView   string          `json:"remote_view,omitempty"`
	Capabilities map[string]bool `json:"capabilities"`
}

// RemoteManifest serves GET /api/remote/manifest describing local server runtime and capabilities.
func (s *Service) RemoteManifest(c *gin.Context) {
	if s.desktop != nil {
		core.AbortErrorCode(c, http.StatusNotFound, "not_found", "Not found")
		return
	}
	c.JSON(http.StatusOK, RemoteEntry{
		APIProtocol: core.RemoteAPIProtocol,
		InstanceID:  s.instanceID(),
		Version:     version.Version,
		Platform:    runtime.GOOS,
		Runtime:     "lima",
		Origin:      s.origin(),
		Capabilities: map[string]bool{
			"projects_browse": true,
			"terminal":        true,
			"browser":         true,
			"desktop":         true,
			"audio":           false,
		},
	})
}

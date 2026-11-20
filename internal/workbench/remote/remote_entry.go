package remote

import (
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"runtime"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/version"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

type remoteInstance struct {
	ID string `json:"id"`
}

// EnsureRemoteInstance loads or initializes the persistent 64-hex instance identity stored under profile.
// The instance identity belongs to persistent server data, not its address,
// filesystem spelling, current process or the client's operating system.
func EnsureRemoteInstance(profile string) (string, error) {
	path := filepath.Join(profile, "remote-instance.json")
	if err := host.CheckPrivateFile(path); err == nil {
		data, err := os.ReadFile(path)
		var instance remoteInstance
		if err != nil || json.Unmarshal(data, &instance) != nil || !core.IsValidRemoteInstanceID(instance.ID) {
			return "", errors.New("远程实例身份记录无效，请保留数据并检查配置")
		}
		return instance.ID, nil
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
			"audio":           true,
		},
	})
}

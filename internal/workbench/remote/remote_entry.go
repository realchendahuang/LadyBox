package remote

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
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

// RemoteManifest serves GET /api/remote/manifest describing server runtime and capabilities.
func (s *Service) RemoteManifest(c *gin.Context) {
	if s.desktop != nil || s.isClientOnly() {
		core.AbortErrorCode(c, http.StatusNotFound, "not_found", "Not found")
		return
	}
	if wg := s.windowsProfile(); wg != nil && wg.Remote() {
		caps, _, _ := s.deps.Runtime.WindowsCapabilities()
		c.JSON(http.StatusOK, RemoteEntry{
			APIProtocol: core.RemoteAPIProtocol,
			InstanceID:  s.instanceID(),
			Version:     version.Version,
			Platform:    runtime.GOOS,
			Runtime:     "windows-remote",
			Origin:      s.origin(),
			Capabilities: map[string]bool{
				"projects_browse": false,
				"terminal":        caps["terminal"],
				"browser":         caps["browser"],
				"desktop":         false,
				"audio":           false,
			},
		})
		return
	}
	if s.macosProfile() != nil {
		c.JSON(http.StatusOK, RemoteEntry{
			APIProtocol: core.RemoteAPIProtocol,
			InstanceID:  s.instanceID(),
			Version:     version.Version,
			Platform:    runtime.GOOS,
			Runtime:     "lima",
			Origin:      s.origin(),
			Capabilities: map[string]bool{
				"terminal":        true,
				"projects_browse": true,
			},
		})
		return
	}
	kind := "lima"
	if _, err := os.Stat(filepath.Join(s.profile(), "container.json")); err == nil {
		kind = "container"
	}
	c.JSON(http.StatusOK, RemoteEntry{
		APIProtocol: core.RemoteAPIProtocol,
		InstanceID:  s.instanceID(),
		Version:     version.Version,
		Platform:    runtime.GOOS,
		Runtime:     kind,
		Origin:      s.origin(),
		Capabilities: map[string]bool{
			"projects_browse":      true,
			"client_project_share": runtime.GOOS == "linux" && kind == "container",
			"terminal":             true,
			"browser":              true,
			"desktop":              true,
			"audio":                true,
		},
	})
}

// ServerEntry attaches to the existing server over an authenticated SSH command channel
// without triggering desktop build takeover. The returned ticket must travel on that private pipe.
func ServerEntry(configPath string) (RemoteEntry, error) {
	var result RemoteEntry
	c, err := core.ConnectController(filepath.Dir(configPath))
	if err != nil {
		return result, errors.New("云端 Cage 服务尚未运行或无法认证，请检查服务状态")
	}
	defer c.Close()
	entry, err := url.Parse(c.Launch.URL)
	if err != nil {
		return result, err
	}
	status, err := c.Call(http.MethodPost, "/api/session", map[string]string{"token": entry.Fragment}, nil)
	if err != nil || status != http.StatusOK {
		return result, errors.New("无法建立云端入口会话")
	}
	status, err = c.Call(http.MethodGet, "/api/remote/manifest", nil, &result)
	if err != nil || status != http.StatusOK || !core.IsValidRemoteInstanceID(result.InstanceID) {
		return RemoteEntry{}, errors.New("云端服务不支持当前远程连接协议")
	}
	// The manifest lookup consumed the first ticket; issue another for the
	// connecting client's private transport.
	var launch core.LaunchResponse
	status, err = c.Call(http.MethodPost, "/api/launch", map[string]string{"token": c.Record.Token}, &launch)
	if err != nil || status != http.StatusOK {
		return RemoteEntry{}, errors.New("无法取得云端一次性入口")
	}
	u, err := url.Parse(launch.URL)
	if err != nil || u.Scheme+"://"+u.Host != c.Origin || u.Fragment == "" {
		return RemoteEntry{}, errors.New("云端入口无效")
	}
	result.Ticket = u.Fragment
	if result.Platform == "windows" && result.Runtime == "windows-remote" {
		result.RemoteView = core.RemoteViewProof(c.Record.Token)
	}
	return result, nil
}

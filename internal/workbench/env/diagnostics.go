package env

import (
	"archive/zip"
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/version"
	"github.com/sylvinus/agent-vm/internal/workbench/controlws"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/openapi"
)

// MaxDiagnosticBundle caps combined diagnostic bundle archives at 96 MiB.
const MaxDiagnosticBundle int64 = 96 << 20

// DiagnosticEventRequest describes POST /api/diagnostics/events.
type DiagnosticEventRequest struct {
	Source  string `json:"source"`
	Level   string `json:"level"`
	Message string `json:"message"`
}

// OKResponse is a standard boolean acknowledgement DTO.
type OKResponse struct {
	OK bool `json:"ok"`
}

func (s *Service) registerDiagnosticsRoutes(api *openapi.Group) {
	api.GET("/diagnostics", openapi.Operation{
		OperationID: "getDiagnostics",
		Summary:     "Get local diagnostic store size and summary metadata",
		Tags:        []string{"diagnostics"},
		Response:    diagnostics.Info{},
	}, s.handleDiagnosticStatus)
	api.POST("/diagnostics/events", openapi.Operation{
		OperationID: "recordDiagnosticEvent",
		Summary:     "Record a bounded frontend/react diagnostic event",
		Tags:        []string{"diagnostics"},
		Request:     DiagnosticEventRequest{},
		Response:    OKResponse{},
	}, s.handleDiagnosticEvent)
	api.GET("/diagnostics/export", openapi.Operation{
		OperationID: "exportDiagnostics",
		Summary:     "Export redacted host and guest diagnostics as a ZIP archive",
		Tags:        []string{"diagnostics"},
		ContentType: "application/zip",
	}, s.handleDiagnosticExport)
}

func (s *Service) publishDiagnostics(level, source, message string) {
	if s.deps.Events == nil {
		return
	}
	s.deps.Events.Publish(string(controlws.EventDiagnostics), controlws.DiagnosticsPayload{
		Level:   level,
		Source:  source,
		Message: message,
	})
}

func (s *Service) handleDiagnosticStatus(c *gin.Context) {
	info, err := s.store().Info()
	if err != nil {
		core.RequestError(c, s.log, errors.New("无法读取诊断日志，请检查本机存储权限和剩余空间"))
		return
	}
	c.JSON(http.StatusOK, info)
}

func (s *Service) handleDiagnosticEvent(c *gin.Context) {
	s.diagnosticRateMu.Lock()
	if time.Since(s.diagnosticWindow) > time.Minute {
		s.diagnosticWindow = time.Now()
		s.diagnosticCount = 0
	}
	s.diagnosticCount++
	permitted := s.diagnosticCount <= 60
	s.diagnosticRateMu.Unlock()
	if !permitted {
		core.AbortErrorCode(c, http.StatusTooManyRequests, "rate_limited", "诊断上报过于频繁")
		return
	}

	var event DiagnosticEventRequest
	if !core.ReadJSON(c, &event, 32<<10) {
		return
	}
	if event.Source != "frontend" && event.Source != "react" {
		core.AbortErrorCode(c, http.StatusBadRequest, "invalid_source", "日志来源无效")
		return
	}
	if err := s.store().Record(event.Level, event.Source, event.Message); err != nil {
		core.AbortErrorCode(c, http.StatusServiceUnavailable, "diagnostics_write_failed", "诊断日志写入失败")
		return
	}
	s.publishDiagnostics(event.Level, event.Source, event.Message)
	c.JSON(http.StatusOK, OKResponse{OK: true})
}

func (s *Service) handleDiagnosticExport(c *gin.Context) {
	if !s.diagnosticMu.TryLock() {
		core.AbortErrorCode(c, http.StatusConflict, "export_busy", "正在导出另一份诊断包，请稍候")
		return
	}
	defer s.diagnosticMu.Unlock()
	guestState := "environment unavailable"
	var guest []byte
	if s.StorageRecoveryStatus().Required {
		guestState = "environment storage recovery pending"
	} else if s.IsVMRunning() {
		ctx, cancel := context.WithTimeout(c.Request.Context(), 8*time.Second)
		defer cancel()
		var err error
		if s.macosGuest != nil || s.windowsGuest != nil {
			guest, err = s.nativeGuestDiagnostics(ctx)
		} else {
			guest, err = s.Guest(ctx, `sudo python3 - <<'CAGE_DIAGNOSTIC_JOURNAL'
import subprocess, sys
result = subprocess.run(['journalctl','--namespace=workbench','--no-pager','-o','short-iso','-n','150','--since','14 days ago'], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5, check=True)
data = result.stdout
if len(data) > 49152:
    data = data[-49152:]
    data = data.partition(b'\n')[2]
sys.stdout.buffer.write(data)
CAGE_DIAGNOSTIC_JOURNAL`)
		}
		if err != nil {
			guest = nil
			guestState = "guest collection failed"
		} else {
			guestState = "collected last 150 service lines (max 48 KiB)"
		}
	}
	var bundle bytes.Buffer
	if err := s.store().Export(&bundle, version.Version, guest, guestState); err != nil {
		core.RequestError(c, s.log, errors.New("诊断包生成失败，请检查存储权限和剩余空间"))
		return
	}
	c.Header("Content-Disposition", `attachment; filename="cage-diagnostics.zip"`)
	c.Data(http.StatusOK, "application/zip", bundle.Bytes())
}

// ExportDiagnostics works without a running controller. A reachable
// controller authenticates through the native launch ticket; offline recovery
// exports host logs only. No raw configuration is exported.
func ExportDiagnostics(configPath, destination string) error {
	return ExportDiagnosticsForConnection(configPath, "", destination)
}

// ExportDiagnosticsForConnection exports diagnostics for a specific desktop connection ID.
func ExportDiagnosticsForConnection(configPath, connectionID, destination string) error {
	return exportDiagnostics(configPath, connectionID, destination, false)
}

// ExportAgentDiagnostics pins the owning local workload and uses its native
// launcher proof. The output is exclusive even if another writer races it.
func ExportAgentDiagnostics(configPath, destination string) error {
	return exportDiagnostics(configPath, "local", destination, true)
}

func connectAgentController(ctx context.Context, configPath string) (*core.ControllerClient, error) {
	c, err := core.ConnectController(filepath.Dir(configPath))
	if err != nil {
		return nil, err
	}
	fail := func(err error) (*core.ControllerClient, error) {
		c.Close()
		return nil, err
	}
	want, err := core.CurrentController()
	if err != nil || !want.Matches(c.Launch.Controller) || c.Launch.DesktopGateway || c.Launch.ClientOnly ||
		filepath.Clean(c.Launch.ConfigPath) != filepath.Clean(configPath) {
		return fail(errors.New("controller mismatch"))
	}
	u, _ := url.Parse(c.Launch.URL)
	code, err := c.CallContext(ctx, http.MethodPost, "/api/session", map[string]string{"token": u.Fragment}, nil)
	if err != nil || code != http.StatusOK {
		return fail(errors.New("无法创建诊断导出会话"))
	}
	c.SetTrustedViewCookie(u)
	return c, nil
}

func exportDiagnostics(configPath, connectionID, destination string, agentLocal bool) error {
	if !filepath.IsAbs(destination) {
		return errors.New("请选择本机绝对保存路径")
	}
	profile := filepath.Dir(configPath)
	store := diagnostics.New(profile)
	dir := filepath.Dir(destination)
	f, err := os.CreateTemp(dir, ".cage-diagnostics-*.zip")
	if err != nil {
		return err
	}
	temp := f.Name()
	defer func() { _ = os.Remove(temp) }()
	if err = host.ProtectFile(temp); err != nil {
		_ = f.Close()
		return err
	}
	export := func() error {
		var c *core.ControllerClient
		var e error
		if agentLocal {
			c, e = connectAgentController(context.Background(), configPath)
		} else {
			c, e = core.ConnectController(profile)
		}
		if e != nil {
			if connectionID != "" && connectionID != "local" {
				return errors.New("远程连接不可用，无法导出云端诊断包")
			}
			if e := store.ImportLegacy(profile); e != nil {
				return e
			}
			return store.Export(f, version.Version, nil, "controller unavailable or invalid; host logs only")
		}
		defer c.Close()
		if !agentLocal {
			parsed, e := url.Parse(c.Launch.URL)
			if e != nil {
				return e
			}
			ticket := parsed.Fragment
			code, e := c.Call(http.MethodPost, "/api/session", map[string]string{"token": ticket}, nil)
			if e != nil || code != http.StatusOK {
				return errors.New("无法创建诊断导出会话，请重新打开 Cage")
			}
			if _, err := c.BindConnection(connectionID); err != nil {
				return err
			}
		}
		c.Client.Timeout = 30 * time.Second
		req, err := http.NewRequest(http.MethodGet, c.Origin+"/api/diagnostics/export", nil)
		if err != nil {
			return err
		}
		if agentLocal {
			req.Header.Set(core.ConnectionHeader, "local")
		}
		response, e := c.Client.Do(req)
		if e != nil {
			return e
		}
		defer func() { _ = response.Body.Close() }()
		if response.StatusCode != http.StatusOK {
			return errors.New("诊断包导出未完成，请重新打开 Cage 后重试")
		}
		if response.Header.Get("Content-Type") != "application/zip" {
			return errors.New("当前后台尚不支持诊断导出，请重启应用")
		}
		n, e := io.Copy(f, io.LimitReader(response.Body, MaxDiagnosticBundle+1))
		if n > MaxDiagnosticBundle {
			return errors.New("诊断包超过允许大小")
		}
		return e
	}
	err = export()
	if err == nil {
		err = addDesktopDiagnosticFile(f, profile)
	}
	if err == nil {
		err = f.Sync()
	}
	err = errors.Join(err, f.Close())
	if err != nil {
		return err
	}
	archive, err := zip.OpenReader(temp)
	if err != nil {
		return errors.New("诊断包未完整生成，请重新导出")
	}
	_ = archive.Close()
	if agentLocal {
		return os.Link(temp, destination)
	}
	// Never follow a destination symlink or replace a directory.
	if st, e := os.Lstat(destination); e == nil && !st.Mode().IsRegular() {
		return errors.New("请选择普通文件作为保存位置")
	}
	return os.Rename(temp, destination)
}

// DiagnosticResponse preserves streaming and WebSocket hijacking while recording status codes.
type DiagnosticResponse struct {
	http.ResponseWriter
	Status int
}

// Unwrap exposes the underlying ResponseWriter for standard net/http controllers.
func (w *DiagnosticResponse) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// WriteHeader captures the HTTP status code on first write.
func (w *DiagnosticResponse) WriteHeader(status int) {
	if w.Status == 0 {
		w.Status = status
	}
	w.ResponseWriter.WriteHeader(status)
}

// Write records a default 200 status if WriteHeader was not called explicitly.
func (w *DiagnosticResponse) Write(b []byte) (int, error) {
	if w.Status == 0 {
		w.Status = http.StatusOK
	}
	return w.ResponseWriter.Write(b)
}

// Flush flushes buffered response data to the client.
func (w *DiagnosticResponse) Flush() { _ = http.NewResponseController(w.ResponseWriter).Flush() }

// Hijack transfers the underlying network connection for WebSocket upgrades.
func (w *DiagnosticResponse) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	return http.NewResponseController(w.ResponseWriter).Hijack()
}

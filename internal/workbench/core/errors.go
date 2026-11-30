package core

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
)

var (
	// ErrJobBusy indicates another single-flight workbench operation is currently executing.
	ErrJobBusy = errors.New("另一个操作仍在进行，请稍候")
	// ErrJobsClosed indicates the workbench server is shutting down/updating and no longer accepts jobs.
	ErrJobsClosed = errors.New("后台正在更新，请重新打开 LadyBox。")
	// ErrGuestUpdateRequired indicates the guest components do not match this controller build.
	ErrGuestUpdateRequired = errors.New("环境组件需要更新，工作台终端与磁盘保留。")
	// ErrTerminalsClosed indicates the terminal manager is closed during controller shutdown.
	ErrTerminalsClosed = errors.New("后台正在退出，请重新打开 LadyBox。")
	// ErrTerminalBusy indicates the environment is performing a conflicting operation.
	ErrTerminalBusy = errors.New("环境正在执行其他操作")
	// ErrTerminalNotReady indicates the guest environment is not ready or is restarting.
	ErrTerminalNotReady = errors.New("环境尚未就绪或正在重启")
	// ErrTerminalLimit indicates the maximum number of concurrent workbench terminals has been reached.
	ErrTerminalLimit = errors.New("最多保留 12 个终端，请先关闭不用的会话")
	// ErrTerminalStart indicates the PTY or SSH relay process failed to launch.
	ErrTerminalStart = errors.New("无法创建终端连接")
	// ErrTerminalInputFull indicates a terminal session's input queue cannot accept more bytes right now.
	ErrTerminalInputFull = errors.New("terminal input queue is full")
	// ErrMobileLocked indicates the mobile session control channel is disconnected or shutting down.
	ErrMobileLocked = errors.New("连接已失效或服务正在退出")
	// ErrClaudeUsageBusy indicates another account quota refresh is already in progress.
	ErrClaudeUsageBusy = errors.New("正在检查其他账号的额度，请稍后重试")
	// ErrClaudeAccountNotFound indicates a requested Claude account ID or guest profile does not exist.
	ErrClaudeAccountNotFound = errors.New("未找到对应的 Claude 账号配置")
)

// HTTPStatusError exposes an HTTP status code attached to a typed domain error.
type HTTPStatusError interface {
	error
	HTTPStatus() int
}

// BrowserInputError represents a 400 Bad Request validation failure in browser or file transfers.
type BrowserInputError struct {
	Err error
}

func (e BrowserInputError) Error() string {
	if e.Err == nil {
		return ""
	}
	return e.Err.Error()
}

func (e BrowserInputError) Unwrap() error   { return e.Err }
func (e BrowserInputError) HTTPStatus() int { return http.StatusBadRequest }

// NetworkCheckError wraps a failed network/safety check so callers can distinguish
// startup success with failed network gate from VM startup failure.
type NetworkCheckError struct {
	Err error
}

func (e NetworkCheckError) Error() string {
	if e.Err == nil {
		return "联网检查未通过"
	}
	return e.Err.Error()
}

func (e NetworkCheckError) Unwrap() error { return e.Err }

// ProjectShareError records a failure to attach or mount a shared project directory.
type ProjectShareError struct {
	Path     string `json:"path"`
	Message  string `json:"message"`
	Recovery string `json:"recovery,omitempty"`
}

func (e *ProjectShareError) Error() string { return e.Message }

// ProjectShareFailure builds a ProjectShareError preserving any nested recovery hint.
func ProjectShareFailure(path string, err error) ProjectShareError {
	value := ProjectShareError{Path: path, Message: err.Error()}
	var failure *ProjectShareError
	if errors.As(err, &failure) {
		value.Recovery = failure.Recovery
	}
	return value
}

// APIError is the canonical structured error envelope returned by Gin handlers
// and documented in the generated OpenAPI 3.1 specification.
type APIError struct {
	Code     string `json:"code,omitempty"`
	Error    string `json:"error"`
	Recovery string `json:"recovery,omitempty"`
}

// AbortError aborts the Gin request chain with a JSON APIError payload.
func AbortError(c *gin.Context, status int, message string) {
	c.AbortWithStatusJSON(status, APIError{Error: message})
}

// AbortErrorCode aborts the Gin request chain with a machine-readable error code
// and human-readable error message.
func AbortErrorCode(c *gin.Context, status int, code, message string) {
	c.AbortWithStatusJSON(status, APIError{Code: code, Error: message})
}

// AbortErrorWithRecovery aborts with an error payload including a recovery hint.
func AbortErrorWithRecovery(c *gin.Context, status int, code, message, recovery string) {
	if recovery != "" {
		c.Header("X-Cage-Recovery", recovery)
	}
	c.AbortWithStatusJSON(status, APIError{Code: code, Error: message, Recovery: recovery})
}

// RequestError logs err and its unwrapped cause through slog and aborts with HTTP 400.
func RequestError(c *gin.Context, logger *slog.Logger, err error) {
	if logger == nil {
		logger = slog.Default()
	}
	logger.Error("api request failed",
		slog.String("method", c.Request.Method),
		slog.String("path", c.Request.URL.Path),
		slog.Any("err", err),
		slog.Any("cause", errors.Unwrap(err)),
	)
	AbortError(c, http.StatusBadRequest, err.Error())
}

// ReadJSON strictly validates Content-Type: application/json, enforces the size
// limit (default 64 KiB), rejects unknown fields, and ensures a single JSON value.
func ReadJSON(c *gin.Context, dst any, limits ...int64) bool {
	if !strings.HasPrefix(c.GetHeader("Content-Type"), "application/json") {
		AbortErrorCode(c, http.StatusUnsupportedMediaType, "unsupported_media_type", "需要 JSON 请求")
		return false
	}
	limit := int64(64 << 10)
	if len(limits) > 0 && limits[0] > 0 {
		limit = limits[0]
	}
	d := json.NewDecoder(http.MaxBytesReader(c.Writer, c.Request.Body, limit))
	d.DisallowUnknownFields()
	if err := d.Decode(dst); err != nil {
		AbortErrorCode(c, http.StatusBadRequest, "invalid_json", "请求格式无效")
		return false
	}
	var extra any
	if d.Decode(&extra) != io.EOF {
		AbortErrorCode(c, http.StatusBadRequest, "invalid_json", "请求格式无效")
		return false
	}
	return true
}

// EqualSecret compares two non-empty secret strings in constant time.
func EqualSecret(a, b string) bool {
	return len(a) > 0 && subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

// RandomToken returns a cryptographically random 64-character hex string.
func RandomToken() string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

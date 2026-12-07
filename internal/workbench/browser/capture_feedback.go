package browser

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const (
	maxCapturedPNGBytes       = 20 << 20
	maxCapturedConsoleEntries = 50
	maxPromptConsoleEntries   = 15
	maxConsoleMsgRunes        = 1000
	ladyboxTmpDirName         = ".ladybox-tmp"
)

var pngMagicHeader = []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}

var feedbackSecretPatterns = []struct {
	re          *regexp.Regexp
	replacement string
}{
	{regexp.MustCompile(`(?is)-----BEGIN [^-]*(?:PRIVATE KEY|CERTIFICATE)-----.*?(?:-----END [^-]+-----|$)`), "[REDACTED KEY]"},
	{regexp.MustCompile(`(?im)((?:^|[\s{,])["']?(?:cookie|set-cookie|authorization|proxy-authorization)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n,;\}]+)`), "${1}[REDACTED]"},
	{regexp.MustCompile(`(?i)\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}`), "${1} [REDACTED]"},
	{regexp.MustCompile(`(?i)([?&](?:api[_-]?key|apikey|key|token|access[_-]?token|auth[_-]?token|refresh[_-]?token|session[_-]?token|session[_-]?key|cf[_-]?clearance|csrf[_-]?token|secret|client[_-]?secret|password|code|state)=)[^&\s"'<>#]+`), "${1}[REDACTED]"},
	{regexp.MustCompile(`(?i)((?:^|[^A-Za-z0-9_-])["']?(?:password|passwd|pwd|passphrase|token|auth[_-]?token|access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|session[_-]?key|cf[_-]?clearance|csrf[_-]?token|api[_-]?key|apikey|x[_-]api[_-]key|anthropic[_-]api[_-]key|secret[_-]?key|client[_-]?secret|private[_-]?key)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;\}]+)`), "${1}[REDACTED]"},
	{regexp.MustCompile(`\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]+|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|AIza[0-9A-Za-z_-]{35,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b`), "[REDACTED_TOKEN]"},
}

// BrowserCaptureFeedbackRequest requests a screenshot and console error capture
// from an open built-in browser tab into an authorized project workspace.
type BrowserCaptureFeedbackRequest struct {
	Project string `json:"project"`
	TabID   string `json:"tab_id,omitempty"`
}

// BrowserConsoleError describes a single browser console warning/error or load failure.
type BrowserConsoleError struct {
	Level     string `json:"level"`
	Message   string `json:"message"`
	Source    string `json:"source,omitempty"`
	Line      int    `json:"line,omitempty"`
	Timestamp int64  `json:"timestamp"`
}

// BrowserCaptureFeedbackResponse returns the saved screenshot paths, sanitized
// console errors, and a ready-to-insert Claude prompt snippet.
type BrowserCaptureFeedbackResponse struct {
	OK                bool                  `json:"ok"`
	URL               string                `json:"url"`
	Title             string                `json:"title"`
	GuestImagePath    string                `json:"guest_image_path"`
	RelativeImagePath string                `json:"relative_image_path"`
	ConsoleErrors     []BrowserConsoleError `json:"console_errors"`
	PromptSnippet     string                `json:"prompt_snippet"`
}

type captureHTTPStatusError struct {
	status  int
	message string
}

func (e captureHTTPStatusError) Error() string { return e.message }

type guestCaptureFeedbackPayload struct {
	PNGBase64     string                `json:"png_base64"`
	URL           string                `json:"url"`
	Title         string                `json:"title"`
	Viewport      map[string]int        `json:"viewport"`
	ConsoleErrors []BrowserConsoleError `json:"console_errors"`
	CapturedAt    int64                 `json:"captured_at"`
}

func redactFeedbackText(raw string) string {
	s := strings.ReplaceAll(raw, "\r\n", "\n")
	for _, p := range feedbackSecretPatterns {
		s = p.re.ReplaceAllString(s, p.replacement)
	}
	return strings.TrimSpace(strings.ToValidUTF8(s, ""))
}

func sanitizeCapturedPublicURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "about:blank" {
		return "about:blank"
	}
	u, err := url.Parse(trimmed)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") {
		return ""
	}
	u.User = nil
	return redactFeedbackText(u.String())
}

func truncateRunes(s string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return string(runes[:maxRunes]) + "…"
}

func ensureGitInfoExcludeLadyboxTmp(workspace string) {
	gitDir := filepath.Join(workspace, ".git")
	st, err := os.Lstat(gitDir)
	if err != nil || st.Mode()&os.ModeSymlink != 0 || !st.IsDir() {
		return
	}
	infoDir := filepath.Join(gitDir, "info")
	if infoSt, infoErr := os.Lstat(infoDir); infoErr == nil {
		if infoSt.Mode()&os.ModeSymlink != 0 || !infoSt.IsDir() {
			return
		}
	} else if errors.Is(infoErr, os.ErrNotExist) {
		if mkErr := os.MkdirAll(infoDir, 0o755); mkErr != nil {
			return
		}
	} else {
		return
	}

	excludePath := filepath.Join(infoDir, "exclude")
	var existing []byte
	if exSt, exErr := os.Lstat(excludePath); exErr == nil {
		if exSt.Mode()&os.ModeSymlink != 0 || !exSt.Mode().IsRegular() {
			return
		}
		data, readErr := os.ReadFile(excludePath)
		if readErr != nil || len(data) > (1<<20) {
			return
		}
		existing = data
	} else if !errors.Is(exErr, os.ErrNotExist) {
		return
	}

	const entry = ".ladybox-tmp/"
	for _, line := range strings.Split(string(existing), "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == entry || trimmed == "/.ladybox-tmp/" || trimmed == ".ladybox-tmp" || trimmed == "/.ladybox-tmp" {
			return
		}
	}

	var buf bytes.Buffer
	buf.Write(existing)
	if len(existing) > 0 && existing[len(existing)-1] != '\n' {
		buf.WriteByte('\n')
	}
	buf.WriteString(entry + "\n")

	tmpFile, err := os.CreateTemp(infoDir, ".exclude-*")
	if err != nil {
		return
	}
	tmpName := tmpFile.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	_ = tmpFile.Chmod(0o644)
	if _, err := tmpFile.Write(buf.Bytes()); err != nil {
		_ = tmpFile.Close()
		return
	}
	if err := tmpFile.Close(); err != nil {
		return
	}
	if err := os.Rename(tmpName, excludePath); err == nil {
		cleanup = false
	}
}

func saveCapturedScreenshotPNG(workspace string, pngBytes []byte, now time.Time) (filename string, err error) {
	wsStat, err := os.Lstat(workspace)
	if err != nil || wsStat.Mode()&os.ModeSymlink != 0 || !wsStat.IsDir() {
		return "", captureHTTPStatusError{status: http.StatusBadRequest, message: "项目目录不存在或包含符号链接"}
	}
	tmpDir := filepath.Join(workspace, ladyboxTmpDirName)
	if dirSt, dirErr := os.Lstat(tmpDir); dirErr == nil {
		if dirSt.Mode()&os.ModeSymlink != 0 || !dirSt.IsDir() {
			return "", captureHTTPStatusError{status: http.StatusBadRequest, message: "项目临时目录异常（拒绝符号链接）"}
		}
	} else if errors.Is(dirErr, os.ErrNotExist) {
		if mkErr := os.MkdirAll(tmpDir, 0o700); mkErr != nil {
			return "", fmt.Errorf("创建截图临时目录失败：%w", mkErr)
		}
	} else {
		return "", fmt.Errorf("检查截图临时目录失败：%w", dirErr)
	}

	var randBytes [2]byte
	_, _ = rand.Read(randBytes[:])
	filename = fmt.Sprintf("browser-%s-%s.png", now.UTC().Format("20060102-150405"), hex.EncodeToString(randBytes[:]))
	destPath := filepath.Join(tmpDir, filename)

	tmpFile, err := os.CreateTemp(tmpDir, ".browser-capture-*.png")
	if err != nil {
		return "", fmt.Errorf("写入浏览器截图失败：%w", err)
	}
	tmpName := tmpFile.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()
	if err := tmpFile.Chmod(0o600); err != nil {
		_ = tmpFile.Close()
		return "", fmt.Errorf("设置浏览器截图权限失败：%w", err)
	}
	if _, err := tmpFile.Write(pngBytes); err != nil {
		_ = tmpFile.Close()
		return "", fmt.Errorf("写入浏览器截图数据失败：%w", err)
	}
	if err := tmpFile.Sync(); err != nil {
		_ = tmpFile.Close()
		return "", fmt.Errorf("同步浏览器截图失败：%w", err)
	}
	if err := tmpFile.Close(); err != nil {
		return "", fmt.Errorf("保存浏览器截图失败：%w", err)
	}
	if err := os.Rename(tmpName, destPath); err != nil {
		return "", fmt.Errorf("发布浏览器截图失败：%w", err)
	}
	cleanup = false

	ensureGitInfoExcludeLadyboxTmp(workspace)
	return filename, nil
}

func formatCapturePromptSnippet(relativeImagePath, pageTitle, pageURL string, errs []BrowserConsoleError) string {
	var b strings.Builder
	b.WriteString("@")
	b.WriteString(relativeImagePath)
	b.WriteString(" ")
	if pageTitle != "" && pageTitle != pageURL && pageTitle != "新标签页" {
		b.WriteString(fmt.Sprintf("页面：%s (%s)", pageTitle, pageURL))
	} else {
		b.WriteString(fmt.Sprintf("页面：%s", pageURL))
	}
	if len(errs) == 0 {
		b.WriteString("\n")
		return b.String()
	}
	b.WriteString(fmt.Sprintf("\n控制台告警/报错（共 %d 条）：\n", len(errs)))
	start := 0
	if len(errs) > maxPromptConsoleEntries {
		start = len(errs) - maxPromptConsoleEntries
	}
	for _, item := range errs[start:] {
		loc := ""
		if item.Source != "" {
			if item.Line > 0 {
				loc = fmt.Sprintf(" (%s:%d)", item.Source, item.Line)
			} else {
				loc = fmt.Sprintf(" (%s)", item.Source)
			}
		}
		msg := strings.ReplaceAll(item.Message, "\n", " ⏎ ")
		b.WriteString(fmt.Sprintf("- [%s] %s%s\n", item.Level, truncateRunes(msg, 280), loc))
	}
	if start > 0 {
		b.WriteString(fmt.Sprintf("（已省略更早的 %d 条记录）\n", start))
	}
	return b.String()
}

func (s *Service) resolveAuthorizedProjectForCapture(requested string) (workspace string, guestWorkspace string, err error) {
	if s.deps.Projects == nil {
		return "", "", captureHTTPStatusError{status: http.StatusServiceUnavailable, message: "项目管理服务不可用"}
	}
	paths, err := s.deps.Projects.ProjectPaths()
	if err != nil {
		return "", "", captureHTTPStatusError{status: http.StatusServiceUnavailable, message: "无法读取已授权项目列表"}
	}
	candidate := strings.TrimSpace(requested)
	if candidate == "" {
		if s.deps.Preferences != nil {
			if prefWS := strings.TrimSpace(s.deps.Preferences.Workspace()); prefWS != "" {
				for _, p := range paths {
					if filepath.Clean(p) == filepath.Clean(prefWS) {
						candidate = p
						break
					}
				}
			}
		}
		if candidate == "" && len(paths) > 0 {
			candidate = paths[0]
		}
		if candidate == "" {
			return "", "", captureHTTPStatusError{status: http.StatusBadRequest, message: "请先打开或授权至少一个项目文件夹"}
		}
	}

	matched := ""
	cleanCand := filepath.Clean(candidate)
	for _, allowed := range paths {
		if allowed == candidate || filepath.Clean(allowed) == cleanCand {
			matched = allowed
			break
		}
	}
	if matched == "" {
		return "", "", captureHTTPStatusError{status: http.StatusForbidden, message: "仅允许访问已通过工作台授权的项目目录"}
	}

	resolved, connErr := s.deps.Projects.ConnectProject(matched, false)
	if connErr != nil {
		return "", "", captureHTTPStatusError{status: http.StatusForbidden, message: connErr.Error()}
	}
	if resolved == "" {
		resolved = matched
	}
	guestWS := s.deps.Projects.CLIWorkspace(resolved)
	if guestWS == "" {
		guestWS = core.GuestPath(resolved)
	}
	return resolved, guestWS, nil
}

// CaptureFeedback captures the target (or active) built-in browser tab's PNG
// screenshot and bounded console error buffer, writes the PNG into
// <workspace>/.ladybox-tmp/, ensures .git/info/exclude ignores .ladybox-tmp/,
// scrubs secrets from console messages, and returns a Claude prompt snippet.
func (s *Service) CaptureFeedback(ctx context.Context, req BrowserCaptureFeedbackRequest) (*BrowserCaptureFeedbackResponse, error) {
	if !s.IsHostBrowserMode() && (s.deps.Runtime == nil || !s.deps.Runtime.IsReady()) {
		return nil, errBrowserNotReady
	}
	if s.deps.Runtime != nil && s.deps.Runtime.IsClosing() {
		return nil, core.ErrJobsClosed
	}

	workspace, guestWorkspace, err := s.resolveAuthorizedProjectForCapture(req.Project)
	if err != nil {
		return nil, err
	}

	tabID := strings.TrimSpace(req.TabID)
	if len(tabID) > 128 || strings.ContainsAny(tabID, "\r\n\t /\\") {
		return nil, captureHTTPStatusError{status: http.StatusBadRequest, message: "目标标签标识无效"}
	}

	reqBody, _ := json.Marshal(map[string]string{
		"id":     tabID,
		"tab_id": tabID,
	})
	raw, err := s.GuestAPI(ctx, http.MethodPost, "/capture-feedback", reqBody)
	if err != nil {
		return nil, err
	}

	var captured guestCaptureFeedbackPayload
	if err := json.Unmarshal(raw, &captured); err != nil {
		return nil, errors.New("解析浏览器截图反馈响应失败")
	}

	b64 := strings.TrimSpace(captured.PNGBase64)
	b64 = strings.TrimPrefix(b64, "data:image/png;base64,")
	if b64 == "" {
		return nil, errors.New("浏览器未返回有效的页面截图")
	}
	pngBytes, err := base64.StdEncoding.DecodeString(b64)
	if err != nil || len(pngBytes) < len(pngMagicHeader) || !bytes.HasPrefix(pngBytes, pngMagicHeader) {
		return nil, errors.New("浏览器截图不是有效的 PNG 图像")
	}
	if len(pngBytes) > maxCapturedPNGBytes {
		return nil, captureHTTPStatusError{status: http.StatusBadRequest, message: "浏览器截图体积超过 20 MB 上限"}
	}

	filename, err := saveCapturedScreenshotPNG(workspace, pngBytes, time.Now())
	if err != nil {
		return nil, err
	}

	safeURL := sanitizeCapturedPublicURL(captured.URL)
	if safeURL == "" {
		safeURL = "about:blank"
	}
	safeTitle := truncateRunes(redactFeedbackText(captured.Title), 160)

	rawErrs := captured.ConsoleErrors
	if len(rawErrs) > maxCapturedConsoleEntries {
		rawErrs = rawErrs[len(rawErrs)-maxCapturedConsoleEntries:]
	}
	cleanErrs := make([]BrowserConsoleError, 0, len(rawErrs))
	for _, item := range rawErrs {
		lvl := strings.ToLower(strings.TrimSpace(item.Level))
		if lvl != "error" && lvl != "warning" {
			if lvl == "warn" {
				lvl = "warning"
			} else {
				continue
			}
		}
		msg := truncateRunes(redactFeedbackText(item.Message), maxConsoleMsgRunes)
		if msg == "" {
			continue
		}
		src := sanitizeCapturedPublicURL(item.Source)
		if src == "about:blank" {
			src = ""
		}
		line := item.Line
		if line < 0 {
			line = 0
		}
		cleanErrs = append(cleanErrs, BrowserConsoleError{
			Level:     lvl,
			Message:   msg,
			Source:    src,
			Line:      line,
			Timestamp: item.Timestamp,
		})
	}

	relativeImagePath := ladyboxTmpDirName + "/" + filename
	guestImagePath := path.Join(guestWorkspace, ladyboxTmpDirName, filename)
	snippet := formatCapturePromptSnippet(relativeImagePath, safeTitle, safeURL, cleanErrs)

	return &BrowserCaptureFeedbackResponse{
		OK:                true,
		URL:               safeURL,
		Title:             safeTitle,
		GuestImagePath:    guestImagePath,
		RelativeImagePath: relativeImagePath,
		ConsoleErrors:     cleanErrs,
		PromptSnippet:     snippet,
	}, nil
}

func (s *Service) handleCaptureFeedback(c *gin.Context) {
	var req BrowserCaptureFeedbackRequest
	if !core.ReadJSON(c, &req) {
		return
	}
	resp, err := s.CaptureFeedback(c.Request.Context(), req)
	if err != nil {
		var statusErr captureHTTPStatusError
		var inputErr core.BrowserInputError
		switch {
		case errors.As(err, &statusErr):
			core.AbortError(c, statusErr.status, statusErr.message)
		case errors.As(err, &inputErr):
			core.AbortError(c, http.StatusBadRequest, err.Error())
		case errors.Is(err, core.ErrJobsClosed):
			core.AbortError(c, http.StatusServiceUnavailable, err.Error())
		case errors.Is(err, errBrowserNotReady), errors.Is(err, errBrowserBusy):
			core.AbortError(c, http.StatusConflict, err.Error())
		default:
			core.AbortError(c, http.StatusBadGateway, err.Error())
		}
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, resp)
}

package terminal

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// LoginLinkRequest carries an official Claude OAuth URL to open in the guest login browser.
type LoginLinkRequest struct {
	URL string `json:"url"`
}

// LoginLinkResponse identifies the guest browser login tab opened for OAuth completion.
type LoginLinkResponse struct {
	ID string `json:"id"`
}

func claudeAuthorizationURL(raw string) bool {
	if len(raw) > 8192 || strings.ContainsAny(raw, "\r\n\t \\") {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.User != nil || u.RawQuery == "" {
		return false
	}
	p := strings.TrimSuffix(u.EscapedPath(), "/")
	if p != "/oauth/authorize" && p != "/cai/oauth/authorize" {
		return false
	}
	switch strings.ToLower(u.Host) {
	case "claude.ai", "claude.com", "console.anthropic.com", "platform.claude.com", "platform.anthropic.com":
		return true
	}
	return false
}

func (s *Service) terminalLoginLink(c *gin.Context) {
	var input LoginLinkRequest
	if !core.ReadJSON(c, &input) {
		return
	}
	if !claudeAuthorizationURL(input.URL) {
		core.AbortError(c, http.StatusBadRequest, "请选择 Claude 官方授权链接")
		return
	}
	terminal := s.getSession(c.Param("id"))
	if terminal == nil {
		core.AbortErrorCode(c, http.StatusNotFound, "not_found", "Not found")
		return
	}
	terminal.loginLinkMu.Lock()
	defer terminal.loginLinkMu.Unlock()
	if !terminal.OwnsConversation() {
		core.AbortError(c, http.StatusConflict, "登录终端已关闭，请重新发起登录")
		return
	}
	if !s.ready() {
		core.AbortError(c, http.StatusConflict, "请先启动工作环境")
		return
	}
	if s.deps.GuestAPI == nil {
		core.AbortError(c, http.StatusBadGateway, "LadyBox 浏览器未连接")
		return
	}

	token := ""
	if s.deps.Runtime != nil {
		token = s.deps.Runtime.GuestCredentials().Token
	}
	login := terminal.id
	if terminal.loginGuestID != "" {
		// Match the official CLI helper's private browser and cleanup key.
		login = terminal.loginGuestID
	}
	ctx, cancel := context.WithTimeout(c.Request.Context(), 15*time.Second)
	defer cancel()
	loginBody := map[string]string{"login": login, "url": input.URL}
	acctID := ""
	switch {
	case terminal.claudeAccountSource == "default":
		acctID = "default"
	case strings.TrimSpace(terminal.loginGuestID) != "":
		acctID = strings.TrimSpace(terminal.loginGuestID)
	case strings.TrimSpace(terminal.claudeAccountID) != "":
		cid := strings.TrimSpace(terminal.claudeAccountID)
		acctID = cid
		if s.deps.Accounts != nil {
			if gid, resolveErr := s.deps.Accounts.ResolveActiveGuestAccount(cid); resolveErr == nil && strings.TrimSpace(gid) != "" {
				acctID = strings.TrimSpace(gid)
			}
		}
	case strings.TrimSpace(terminal.providerID) == "":
		acctID = "default"
	}
	if acctID != "" {
		loginBody["account_id"] = acctID
	}
	payload, _ := json.Marshal(loginBody)
	data, err := s.deps.GuestAPI.GuestAPIWithToken(ctx, token, http.MethodPost, "/login-open", payload)
	if terminal.loginGuestID == "" {
		terminal.loginLinkCleanup.Do(func() {
			s.loginLinkEG.Go(func() error {
				lifetime := s.lifetimeContext()
				select {
				case <-lifetime.Done():
					return nil
				case <-terminal.done:
				}
				terminal.loginLinkMu.Lock()
				defer terminal.loginLinkMu.Unlock()
				cleanCtx, cleanCancel := context.WithTimeout(lifetime, 8*time.Second)
				defer cleanCancel()
				body, _ := json.Marshal(map[string]string{"login": login})
				_, _ = s.deps.GuestAPI.GuestAPIWithToken(cleanCtx, token, http.MethodPost, "/login-finish", body)
				return nil
			})
		})
	}
	var tab LoginLinkResponse
	if err != nil || json.Unmarshal(data, &tab) != nil || tab.ID == "" {
		core.AbortError(c, http.StatusBadGateway, "LadyBox 浏览器未能打开授权页，请检查浏览器连接并重试")
		return
	}
	c.Header("Cache-Control", "no-store")
	c.JSON(http.StatusOK, tab)
}

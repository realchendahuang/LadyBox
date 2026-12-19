package browser

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// GuestOpenBridge receives strictly allowlisted browser-open requests sent from
// inside a headless Linux VM (/usr/local/bin/ws-open -> 127.0.0.1:18971 ->
// AF_VSOCK:18971 -> host) and forwards them to the host embedded browser after
// validating the guest control token and auto-registering OAuth callback ports.
type GuestOpenBridge struct {
	service *Service
	logger  *slog.Logger

	ln     net.Listener
	server *http.Server

	mu     sync.Mutex
	closed bool
}

// StartGuestOpenBridge binds a loopback HTTP server on 127.0.0.1:0 ready to be
// registered as the vz-hostagent reverse target for VsockPortBrowserOpen (18971).
func StartGuestOpenBridge(s *Service, logger *slog.Logger) (*GuestOpenBridge, error) {
	if logger == nil {
		logger = slog.Default()
	}
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("listen guest open bridge: %w", err)
	}
	b := &GuestOpenBridge{
		service: s,
		logger:  logger,
		ln:      ln,
	}
	b.server = &http.Server{
		Handler:           b,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      35 * time.Second,
		IdleTimeout:       30 * time.Second,
		MaxHeaderBytes:    8192,
	}
	go func() {
		if err := b.server.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Warn("guest open bridge exited", slog.Any("error", err))
		}
	}()
	return b, nil
}

// Addr returns "127.0.0.1:<port>".
func (b *GuestOpenBridge) Addr() string {
	if b == nil || b.ln == nil {
		return ""
	}
	return b.ln.Addr().String()
}

// Close stops the loopback guest-open receiver.
func (b *GuestOpenBridge) Close() error {
	if b == nil {
		return nil
	}
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return nil
	}
	b.closed = true
	b.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	return b.server.Shutdown(ctx)
}

func isAllowedGuestOpenURL(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 8192 || strings.ContainsAny(trimmed, "\r\n\t") {
		return false
	}
	if trimmed == "about:blank" {
		return true
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.User != nil {
		return false
	}
	return u.Scheme == "http" || u.Scheme == "https"
}

func isAllowedClaudeLoginURL(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 8192 || strings.ContainsAny(trimmed, "\r\n\t \\") {
		return false
	}
	u, err := url.Parse(trimmed)
	if err != nil || u.Scheme != "https" || u.User != nil {
		return false
	}
	switch strings.ToLower(u.Hostname()) {
	case "claude.ai", "claude.com", "console.anthropic.com", "platform.claude.com", "platform.anthropic.com":
		return true
	}
	return false
}

func (b *GuestOpenBridge) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "application/json")
	if r.Header.Get("Origin") != "" {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	expectedToken := ""
	if b.service != nil && b.service.deps.Runtime != nil {
		expectedToken = strings.TrimSpace(b.service.deps.Runtime.GuestCredentials().Token)
	}
	if expectedToken == "" || subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+expectedToken)) != 1 {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	if b.service == nil || !b.service.IsHostBrowserMode() {
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = io.WriteString(w, `{"error":"host browser unavailable"}`)
		return
	}

	rawBody, err := io.ReadAll(io.LimitReader(r.Body, 32<<10))
	if err != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}
	var payload struct {
		URL       string `json:"url"`
		Login     string `json:"login"`
		AccountID string `json:"account_id"`
	}
	if len(rawBody) > 0 && json.Unmarshal(rawBody, &payload) != nil {
		w.WriteHeader(http.StatusBadRequest)
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()

	switch r.URL.Path {
	case "/desktop-focus":
		_, _ = io.WriteString(w, `{"ok":true}`)
		return
	case "/login-open":
		if !isAllowedClaudeLoginURL(payload.URL) {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":"only official Claude login URLs are accepted"}`)
			return
		}
		acctID := strings.TrimSpace(payload.AccountID)
		if acctID != "" && acctID != "default" && !core.ValidClaudeID(acctID) {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":"invalid account_id"}`)
			return
		}
		loginTrimmed := strings.TrimSpace(payload.Login)
		resolvedAcct := acctID
		if resolvedAcct == "" && core.ValidClaudeID(loginTrimmed) && loginTrimmed != defaultDesktopLoginSentinel {
			resolvedAcct = loginTrimmed
		}
		// Prefer closing Claude CLI OAuth completely inside the VM's clean zero-CDP
		// Firefox Secure Login Pod within the exact same account netns so
		// http://localhost:<port>/callback hits claude auth login over VM loopback.
		if b.service.CanUseSecureLogin() {
			if st, handled, err := b.service.OpenSecureLoginForOAuth(ctx, resolvedAcct, strings.TrimSpace(payload.URL), loginTrimmed); handled && err == nil {
				w.WriteHeader(http.StatusOK)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"ok":         true,
					"mode":       "secure-login",
					"phase":      st.Phase,
					"account_id": st.AccountID,
				})
				return
			}
		}
		fwdMap := map[string]string{
			"url":   strings.TrimSpace(payload.URL),
			"login": loginTrimmed,
		}
		if acctID != "" {
			fwdMap["account_id"] = acctID
		}
		fwdBody, _ := json.Marshal(fwdMap)
		data, err := b.service.GuestAPI(ctx, http.MethodPost, "/login-open", fwdBody)
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(data)
		return
	case "/login-finish":
		loginTrimmed := strings.TrimSpace(payload.Login)
		acctID := strings.TrimSpace(payload.AccountID)
		if acctID != "" && acctID != "default" && !core.ValidClaudeID(acctID) {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":"invalid account_id"}`)
			return
		}
		secureCompleted := b.service.MarkSecureLoginOAuthCompleted(acctID, loginTrimmed)
		fwdBody, _ := json.Marshal(map[string]string{
			"login": loginTrimmed,
		})
		data, err := b.service.GuestAPI(ctx, http.MethodPost, "/login-finish", fwdBody)
		if err != nil {
			if secureCompleted {
				w.WriteHeader(http.StatusOK)
				_, _ = io.WriteString(w, `{"ok":true,"oauth_completed":true}`)
				return
			}
			w.WriteHeader(http.StatusBadGateway)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(data)
		return
	case "/new":
		if !isAllowedGuestOpenURL(payload.URL) {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":"Only HTTP(S) URLs without credentials are accepted"}`)
			return
		}
		acctID := strings.TrimSpace(payload.AccountID)
		if acctID != "" && acctID != "default" && !core.ValidClaudeID(acctID) {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":"invalid account_id"}`)
			return
		}
		fwdMap := map[string]any{
			"url": strings.TrimSpace(payload.URL),
		}
		if acctID != "" {
			fwdMap["account_id"] = acctID
		}
		fwdBody, _ := json.Marshal(fwdMap)
		data, err := b.service.GuestAPI(ctx, http.MethodPost, "/new", fwdBody)
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			_ = json.NewEncoder(w).Encode(map[string]string{"error": err.Error()})
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(data)
		return
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

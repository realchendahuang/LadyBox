package providers

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/sylvinus/agent-vm/internal/usererror"
)

const (
	maxDiscoveryBytes = 4 << 20 // 4 MiB cap on /v1/models payload
	maxProbeBytes     = 1 << 20 // 1 MiB cap on fallback /v1/messages probe payload
	maxProbeRedirects = 5
	probeHTTPTimeout  = 12 * time.Second
)

type probeInput struct {
	BaseURL         string
	APIKey          string
	AuthMode        string
	NetworkMode     string
	Model           string
	ForbiddenPorts  []int
	ProxyResolver   ProxyResolver
	NetworkPaused   func() bool
	EgressGateCheck EgressGateCheck
	IPLookup        IPLookupFunc
	TLSConfig       *tls.Config
}

// listingURLs returns the ordered candidate model-listing URLs for baseURL,
// deduplicating any trailing `/v1` so we never emit `/v1/v1/models`.
func listingURLs(normalizedBase string) []string {
	base := strings.TrimRight(strings.TrimSpace(normalizedBase), "/")
	stripped := strings.TrimSuffix(base, "/v1")
	primary := stripped + "/v1/models"
	secondary := base + "/models"
	if primary == secondary {
		return []string{primary}
	}
	return []string{primary, secondary}
}

// messagesProbeURL returns `{base}/v1/messages`, stripping one trailing `/v1` if already present.
func messagesProbeURL(normalizedBase string) string {
	base := strings.TrimRight(strings.TrimSpace(normalizedBase), "/")
	stripped := strings.TrimSuffix(base, "/v1")
	return stripped + "/v1/messages"
}

func applyProbeAuthHeaders(req *http.Request, authMode, apiKey string) {
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "Anthropic/JS 0.39.0")
	req.Header.Set("anthropic-version", "2023-06-01")
	key := strings.TrimSpace(apiKey)
	if key == "" {
		return
	}
	if authMode == AuthModeAPIKey {
		req.Header.Set("x-api-key", key)
	} else {
		req.Header.Set("Authorization", "Bearer "+key)
	}
}

// parseModelsListing extracts deduplicated, sorted model IDs from standard
// OpenAI/Anthropic/gateway listing shapes: `[...]`, `{ data: [...] }`, or `{ models: [...] }`.
func parseModelsListing(raw []byte) []string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return []string{}
	}
	var decoded any
	if err := json.Unmarshal(trimmed, &decoded); err != nil {
		return []string{}
	}
	var rows []any
	switch v := decoded.(type) {
	case []any:
		rows = v
	case map[string]any:
		if arr, ok := v["data"].([]any); ok {
			rows = arr
		} else if arr, ok := v["models"].([]any); ok {
			rows = arr
		}
	}
	if len(rows) == 0 {
		return []string{}
	}
	seen := make(map[string]bool, len(rows))
	models := make([]string, 0, len(rows))
	for _, row := range rows {
		var id string
		switch item := row.(type) {
		case string:
			id = strings.TrimSpace(item)
		case map[string]any:
			for _, field := range []string{"id", "model", "name"} {
				if s, ok := item[field].(string); ok && strings.TrimSpace(s) != "" {
					id = strings.TrimSpace(s)
					break
				}
			}
		}
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		models = append(models, id)
	}
	sort.Strings(models)
	return models
}

func extractUpstreamErrorMessage(raw []byte, apiKey string) string {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return ""
	}
	var obj map[string]any
	if json.Unmarshal(trimmed, &obj) == nil {
		if errObj, ok := obj["error"].(map[string]any); ok {
			if msg, ok := errObj["message"].(string); ok && strings.TrimSpace(msg) != "" {
				return truncateSnippet(scrubSecret(strings.TrimSpace(msg), apiKey), 180)
			}
		}
		if msg, ok := obj["message"].(string); ok && strings.TrimSpace(msg) != "" {
			return truncateSnippet(scrubSecret(strings.TrimSpace(msg), apiKey), 180)
		}
	}
	return truncateSnippet(scrubSecret(string(trimmed), apiKey), 180)
}

func truncateSnippet(s string, maxLen int) string {
	s = strings.Join(strings.Fields(s), " ")
	runes := []rune(s)
	if len(runes) <= maxLen {
		return s
	}
	return string(runes[:maxLen]) + "…"
}

func runProviderProbe(ctx context.Context, in probeInput) (ProviderTestResponse, error) {
	target, err := ParseAndValidateBaseURL(in.BaseURL, in.ForbiddenPorts...)
	if err != nil {
		return ProviderTestResponse{Models: []string{}}, httpError{status: http.StatusBadRequest, message: err.Error()}
	}
	authMode, err := NormalizeAuthMode(in.AuthMode)
	if err != nil {
		return ProviderTestResponse{Models: []string{}}, httpError{status: http.StatusBadRequest, message: err.Error()}
	}
	networkMode, err := NormalizeNetworkMode(in.NetworkMode)
	if err != nil {
		return ProviderTestResponse{Models: []string{}}, httpError{status: http.StatusBadRequest, message: err.Error()}
	}

	tr, routeGetter := buildUpstreamTransport(transportOptions{
		Target:          target,
		NetworkMode:     networkMode,
		ForbiddenPorts:  in.ForbiddenPorts,
		ProxyResolver:   in.ProxyResolver,
		NetworkPaused:   in.NetworkPaused,
		EgressGateCheck: in.EgressGateCheck,
		IPLookup:        in.IPLookup,
		TLSConfig:       in.TLSConfig,
		Timeout:         10 * time.Second,
	})
	defer tr.CloseIdleConnections()

	client := &http.Client{
		Transport: tr,
		Timeout:   probeHTTPTimeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= maxProbeRedirects {
				return errors.New("重定向次数过多，已中止探测")
			}
			if !SameOrigin(target.NormalizedURL, req.URL.String()) {
				return errors.New("安全拦截：拒绝跨源重定向以防止泄露接口密钥")
			}
			return nil
		},
	}

	probeCtx, cancel := context.WithTimeout(ctx, probeHTTPTimeout)
	defer cancel()

	// Step 1: Probe /v1/models (and fallback /models when base path differs).
	var (
		lastStatus  int
		lastLatency int64
		lastBody    []byte
		lastNetErr  error
	)
	for _, candidateURL := range listingURLs(target.NormalizedURL) {
		start := time.Now()
		req, reqErr := http.NewRequestWithContext(probeCtx, http.MethodGet, candidateURL, nil)
		if reqErr != nil {
			lastNetErr = reqErr
			continue
		}
		applyProbeAuthHeaders(req, authMode, in.APIKey)

		resp, doErr := client.Do(req)
		elapsed := time.Since(start).Milliseconds()
		if elapsed < 1 {
			elapsed = 1
		}
		if doErr != nil {
			lastNetErr = doErr
			lastLatency = elapsed
			break
		}
		body, _ := io.ReadAll(io.LimitReader(resp.Body, maxDiscoveryBytes))
		_ = resp.Body.Close()

		lastStatus = resp.StatusCode
		lastLatency = elapsed
		lastBody = body

		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			models := parseModelsListing(body)
			msg := "连接成功（接口未返回模型列表，可手动填写模型名称）"
			if len(models) > 0 {
				msg = fmt.Sprintf("连接成功，获取到 %d 个可用模型", len(models))
			}
			return ProviderTestResponse{
				OK:             true,
				LatencyMs:      elapsed,
				StatusCode:     resp.StatusCode,
				Models:         models,
				Message:        msg,
				EffectiveRoute: routeGetter(),
			}, nil
		}
		if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
			detail := extractUpstreamErrorMessage(body, in.APIKey)
			msg := fmt.Sprintf("认证失败（HTTP %d），请检查 API Key / Auth Token 与认证方式", resp.StatusCode)
			if detail != "" {
				msg += "：" + detail
			}
			return ProviderTestResponse{
				OK:             false,
				LatencyMs:      elapsed,
				StatusCode:     resp.StatusCode,
				Models:         []string{},
				Message:        msg,
				EffectiveRoute: routeGetter(),
			}, nil
		}
		// Only try the secondary listing URL when the first returned 404.
		if resp.StatusCode != http.StatusNotFound {
			break
		}
	}

	if lastNetErr != nil {
		return ProviderTestResponse{
			OK:             false,
			LatencyMs:      lastLatency,
			Models:         []string{},
			Message:        formatProbeTransportError(lastNetErr, target.Kind, in.APIKey),
			EffectiveRoute: routeGetter(),
		}, nil
	}

	// Step 2: If model listing is unsupported (404/405/501), fall back to a minimal /v1/messages probe.
	if lastStatus == http.StatusNotFound || lastStatus == http.StatusMethodNotAllowed || lastStatus == http.StatusNotImplemented {
		probeModel := strings.TrimSpace(in.Model)
		usedFallbackModel := false
		if probeModel == "" {
			probeModel = "claude-sonnet-4-5"
			usedFallbackModel = true
		}
		payload, _ := json.Marshal(map[string]any{
			"model":      probeModel,
			"max_tokens": 1,
			"messages":   []map[string]string{{"role": "user", "content": "ping"}},
		})
		start := time.Now()
		req, reqErr := http.NewRequestWithContext(probeCtx, http.MethodPost, messagesProbeURL(target.NormalizedURL), bytes.NewReader(payload))
		if reqErr == nil {
			req.Header.Set("Content-Type", "application/json")
			applyProbeAuthHeaders(req, authMode, in.APIKey)
			resp, doErr := client.Do(req)
			elapsed := time.Since(start).Milliseconds()
			if elapsed < 1 {
				elapsed = 1
			}
			if doErr != nil {
				return ProviderTestResponse{
					OK:             false,
					LatencyMs:      elapsed,
					Models:         []string{},
					Message:        formatProbeTransportError(doErr, target.Kind, in.APIKey),
					EffectiveRoute: routeGetter(),
				}, nil
			}
			body, _ := io.ReadAll(io.LimitReader(resp.Body, maxProbeBytes))
			_ = resp.Body.Close()

			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				return ProviderTestResponse{
					OK:             true,
					LatencyMs:      elapsed,
					StatusCode:     resp.StatusCode,
					Models:         []string{},
					Message:        "连接成功（该接口不支持自动拉取模型列表，请手动填写模型名称）",
					EffectiveRoute: routeGetter(),
				}, nil
			}
			if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
				detail := extractUpstreamErrorMessage(body, in.APIKey)
				msg := fmt.Sprintf("认证失败（HTTP %d），请检查 API Key / Auth Token 与认证方式", resp.StatusCode)
				if detail != "" {
					msg += "：" + detail
				}
				return ProviderTestResponse{
					OK:             false,
					LatencyMs:      elapsed,
					StatusCode:     resp.StatusCode,
					Models:         []string{},
					Message:        msg,
					EffectiveRoute: routeGetter(),
				}, nil
			}
			// If user did not specify a model yet and endpoint returned a structured 400/404
			// (e.g. invalid_request_error / not_found_error for unknown fallback model), auth & reachability succeeded.
			if (resp.StatusCode == http.StatusBadRequest || resp.StatusCode == http.StatusNotFound) && usedFallbackModel && isStructuredAnthropicError(body) {
				return ProviderTestResponse{
					OK:             true,
					LatencyMs:      elapsed,
					StatusCode:     resp.StatusCode,
					Models:         []string{},
					Message:        "接口已连通且认证通过（未返回模型列表，请手动填写该供应商支持的模型名称）",
					EffectiveRoute: routeGetter(),
				}, nil
			}
			lastStatus = resp.StatusCode
			lastLatency = elapsed
			lastBody = body
		}
	}

	detail := extractUpstreamErrorMessage(lastBody, in.APIKey)
	msg := "接口返回异常（HTTP " + strconv.Itoa(lastStatus) + "）"
	if detail != "" {
		msg += "：" + detail
	}
	return ProviderTestResponse{
		OK:             false,
		LatencyMs:      lastLatency,
		StatusCode:     lastStatus,
		Models:         []string{},
		Message:        msg,
		EffectiveRoute: routeGetter(),
	}, nil
}

func formatProbeTransportError(err error, targetKind, apiKey string) string {
	if err == nil {
		return "连接失败，请检查接口地址和网络状态"
	}
	inner := err
	var urlErr *url.Error
	if errors.As(err, &urlErr) && urlErr.Err != nil {
		inner = urlErr.Err
	}
	for _, candidate := range []error{inner, err} {
		msg := strings.TrimSpace(scrubSecret(candidate.Error(), apiKey))
		if isCleanUserMessage(msg) {
			if strings.HasPrefix(msg, "连接失败") {
				return msg
			}
			return "连接失败：" + msg
		}
	}

	reason := usererror.Reason(err)
	hint := "请检查接口地址、网络连接或托管代理状态"
	if targetKind == TargetKindLoopback {
		hint = "请确认本机网关服务已启动且监听端口正确"
	} else {
		var authority x509.UnknownAuthorityError
		var hostname x509.HostnameError
		var certificate x509.CertificateInvalidError
		if errors.As(err, &authority) || errors.As(err, &hostname) || errors.As(err, &certificate) {
			hint = "请检查上游 HTTPS 证书配置或代理设置"
		}
	}
	if reason != "" {
		return "连接失败：" + strings.TrimRight(reason, "。；;") + "，" + hint
	}
	if targetKind == TargetKindLoopback {
		return "连接失败：无法连通本机网关服务，" + hint
	}
	return "连接失败：无法连通上游接口，" + hint
}

func isStructuredAnthropicError(raw []byte) bool {
	var obj map[string]any
	if json.Unmarshal(bytes.TrimSpace(raw), &obj) != nil {
		return false
	}
	if _, ok := obj["error"].(map[string]any); ok {
		return true
	}
	t, _ := obj["type"].(string)
	return t == "error"
}

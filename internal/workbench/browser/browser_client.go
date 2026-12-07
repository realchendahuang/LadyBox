package browser

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"time"

	"github.com/sylvinus/agent-vm/internal/usererror"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const (
	browserResponseLimit        = 1 << 20
	browserCaptureResponseLimit = 28 << 20
	browserOrigin               = "http://127.0.0.1:18500"
)

// browserClient owns host connections to the browser controller (either guest
// ws-browser over AF_VSOCK:9002 or host embedded Electron over 127.0.0.1).
// Closing it cancels those connections; the browser process remains untouched.
type browserClient struct {
	origin string
	ctx    context.Context
	cancel context.CancelFunc
	http   *http.Client
	logger *slog.Logger
}

func newBrowserClient(parent context.Context, logger *slog.Logger) *browserClient {
	return newBrowserClientWithOrigin(parent, browserOrigin, logger)
}

func newBrowserClientWithOrigin(parent context.Context, origin string, logger *slog.Logger) *browserClient {
	if logger == nil {
		logger = slog.Default()
	}
	if origin == "" {
		origin = browserOrigin
	}
	ctx, cancel := context.WithCancel(parent)
	return &browserClient{
		origin: origin,
		ctx:    ctx,
		cancel: cancel,
		logger: logger,
		http: &http.Client{
			Transport: &http.Transport{
				Proxy:               nil,
				IdleConnTimeout:     30 * time.Second,
				MaxIdleConnsPerHost: 4,
				DialContext:         (&net.Dialer{Timeout: 3 * time.Second}).DialContext,
			},
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return errors.New("redirect refused")
			},
		},
	}
}

func (c *browserClient) close() {
	c.cancel()
	c.http.CloseIdleConnections()
}

// The response owns cancellation until its body is closed. This also covers
// event subscriptions, whose lifetime extends beyond receiving HTTP headers.
func (c *browserClient) open(parent context.Context, token, method, path, contentType string, body io.Reader, length int64, timeout time.Duration) (*http.Response, error) {
	if err := c.ctx.Err(); err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(parent)
	stop := context.AfterFunc(c.ctx, cancel)
	finish := func() { stop(); cancel() }
	if timeout > 0 {
		var cancelTimeout context.CancelFunc
		ctx, cancelTimeout = context.WithTimeout(ctx, timeout)
		finish = func() { stop(); cancelTimeout(); cancel() }
	}
	origin := c.origin
	if origin == "" {
		origin = browserOrigin
	}
	req, err := http.NewRequestWithContext(ctx, method, origin+path, body)
	if err != nil {
		finish()
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if body != nil {
		req.Header.Set("Content-Type", contentType)
		req.ContentLength = length
	}
	response, err := c.http.Do(req)
	if err != nil {
		finish()
		return nil, err
	}
	response.Body = &browserResponseBody{ReadCloser: response.Body, finish: finish}
	return response, nil
}

type browserResponseBody struct {
	io.ReadCloser
	finish func()
}

func (b *browserResponseBody) Close() error {
	b.finish()
	return b.ReadCloser.Close()
}

func isRetryableEOF(err error) bool {
	return errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF)
}

func (c *browserClient) request(ctx context.Context, token, method, path string, body []byte) ([]byte, error) {
	timeout := 5 * time.Second
	responseLimit := int64(browserResponseLimit)
	switch path {
	case "/audit", "/paste-image":
		timeout = 20 * time.Second
	case "/capture-feedback":
		timeout = 20 * time.Second
		responseLimit = browserCaptureResponseLimit
	case "/extensions":
		timeout = 25 * time.Second
	}
	openOnce := func() (*http.Response, error) {
		var reader io.Reader
		if body != nil {
			reader = bytes.NewReader(body)
		}
		return c.open(ctx, token, method, path, "application/json", reader, int64(len(body)), timeout)
	}
	response, err := openOnce()
	if err != nil && path == "/visibility" && isRetryableEOF(err) && ctx.Err() == nil && c.ctx.Err() == nil {
		c.http.CloseIdleConnections()
		response, err = openOnce()
	}
	if err != nil {
		c.logger.Warn("browser transport failed",
			slog.String("source", "browser"),
			slog.String("operation", path),
			slog.Any("error", err),
		)
		return nil, usererror.Wrap(core.BrowserOperation(path), err, "请确认环境仍在运行，并重新连接浏览器；持续失败时在设置中导出诊断包。")
	}
	defer response.Body.Close()
	data, err := io.ReadAll(io.LimitReader(response.Body, responseLimit+1))
	if err != nil {
		return nil, usererror.Wrap(core.BrowserOperation(path), err, "浏览器结果没有完整返回，请重新连接后核对本次操作是否已生效。")
	}
	if int64(len(data)) > responseLimit {
		return nil, errors.New(core.BrowserOperation(path) + "失败：浏览器返回的数据超过限制，已停止读取。请关闭不再使用的标签页或扩展后再试；持续出现时导出诊断包。")
	}
	if response.StatusCode != http.StatusOK {
		c.logger.Warn("browser HTTP error",
			slog.String("source", "browser"),
			slog.String("operation", path),
			slog.Int("status", response.StatusCode),
		)
		var result struct {
			Error string `json:"error"`
		}
		_ = json.Unmarshal(data, &result)
		//nolint:gosec // error message map keys contain words like "credentials"/"authentication", not secrets
		known := map[string]string{
			"Tab no longer exists": "标签页已关闭。请重新打开网页后再操作。",
			"Browser is starting":  "浏览器仍在启动。请等待启动完成后再操作。",
			"Input target changed": "接收内容的页面已切换。请回到原页面并重新点击输入框。",
			"Image target changed": "接收图片的页面已切换。请回到原页面并重新点击输入框。",
			"Copy target changed":  "要复制内容的页面已切换。请回到原页面重新复制。",
			"Image too large":      "图片超过允许大小。请缩小图片后重新粘贴。",
			"Invalid PNG":          "图片不是有效的 PNG 文件。请重新复制或导出图片。",
			"Only HTTP(S) URLs without credentials are accepted":         "网址中包含账号或密码。请使用不带登录凭据的 http 或 https 网址。",
			"Only HTTP(S) URLs and supported browser pages are accepted": "不支持这个网址类型。请使用 http 或 https 网址。",
			"Unknown browser action":                                     "浏览器组件不支持这次操作。请更新环境组件后再试。",
			"Split controller unavailable":                               "分屏组件没有就绪。请更新环境组件后重新打开分屏。",
			"Editor authentication is unavailable":                       "编辑器的本地登录会话不可用。请从 LadyBox 重新打开编辑器。",
			"文件接收网页已切换，请返回原网页重试":                                         "文件接收网页已切换，请返回原网页重试。",
			"浏览器组件未能恢复，请重启环境":                                            "浏览器组件未能恢复，请保存工作后重启环境。",
			"不同浏览会话不能分屏":                                                 "所选页面属于不同浏览会话，无法放在同一个分屏中。请在同一会话中打开两个网页。",
			"无痕标签暂不支持双网页分屏":                                              "无痕标签暂不支持双网页分屏。请使用普通标签页。",
			"设置页请在单个浏览器窗格内使用":                                            "设置页请在单个浏览器窗格内使用。请先退出分屏。",
			"扩展 ZIP 不能超过 32 MB":                                          "扩展 ZIP 不能超过 32 MB。请缩小扩展包后重新导入。",
			"设置页不支持截图反馈，请切换到网页标签":                                        "设置页不支持截图反馈，请切换到普通网页标签后再试。",
			"设置页或内部页面不支持截图反馈，请切换到网页标签":                                   "内部页面不支持截图反馈，请切换到普通网页标签后再试。",
			"账号授权页不支持截图反馈":                                               "账号授权页不支持截图反馈，请切换到普通网页标签后再试。",
			"当前标签页尚未完成渲染，请确认页面可见后重试":                                     "当前标签页尚未完成渲染，请确认页面可见后重试。",
			"当前标签不可管理 Cookie":                                             "当前标签页不可管理 Cookie，请切换到普通网页或选择整个会话。",
			"网页已切换，请重新打开 Cookie 管理":                                       "网页已切换，请刷新后再管理 Cookie。",
			"Cookie 操作无效":                                                 "Cookie 操作参数无效，请重试。",
			"当前页面没有网站 Cookie，请选择所有网站":                                     "当前页面暂无网站 Cookie，请切换为查看「所有网站」。",
			"Cookie 已变化，请刷新列表":                                           "Cookie 状态已变化，请刷新列表后重试。",
			"此 Cookie 的分区不可单独定位，请使用清空所有网站 Cookie":                          "此 Cookie 为分区存储项，请使用「清空所有网站」清除。",
			"此网站含不可单独定位的分区 Cookie，请使用清空所有网站 Cookie":                        "当前网站包含分区存储 Cookie，请使用「清空所有网站」清除。",
			"宿主原生浏览器不支持内部 chrome:// 页面，请在工作台设置中操作":                       "请在 LadyBox 设置的「浏览器」分栏中管理隐私与扩展。",
			"扩展操作无效":                                                      "扩展操作参数无效，请重试。",
			"扩展标识无效":                                                      "扩展标识无效，请刷新列表后重试。",
			"扩展选择已过期，请重新选择 ZIP":                                           "扩展预览会话已过期，请重新选择 ZIP 包。",
			"此扩展已经安装，请先移除原有版本":                                           "该扩展已安装，请先移除旧版本后再重新安装。",
			"此本机扩展已经导入":                                                   "该本机扩展已导入，无需重复添加。",
			"请先安装或取消之前选择的扩展":                                             "请先确认安装或取消之前选择的扩展包。",
		}
		if reason := known[result.Error]; reason != "" {
			return nil, errors.New(core.BrowserOperation(path) + "失败：" + reason)
		}
		return nil, core.ServiceHTTPFailure(core.BrowserOperation(path), response.StatusCode)
	}
	return data, nil
}

func (c *browserClient) events(ctx context.Context, token string) (io.ReadCloser, error) {
	response, err := c.open(ctx, token, http.MethodGet, "/events", "", nil, 0, 0)
	if err != nil {
		return nil, err
	}
	if response.StatusCode != http.StatusOK {
		_ = response.Body.Close()
		return nil, core.ServiceHTTPFailure("接收浏览器状态", response.StatusCode)
	}
	return response.Body, nil
}

func (c *browserClient) file(ctx context.Context, token, method, path string, body io.Reader, length int64) (*http.Response, error) {
	return c.open(ctx, token, method, path, "application/octet-stream", body, length, 30*time.Minute)
}

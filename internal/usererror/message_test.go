package usererror

import (
	"context"
	"crypto/x509"
	"errors"
	"io/fs"
	"net"
	"net/url"
	"strings"
	"syscall"
	"testing"
)

func TestKnownFailureIsReadableAndPreservesCause(t *testing.T) {
	for _, tc := range []struct {
		cause  error
		reason string
	}{
		{context.DeadlineExceeded, "超时"},
		{&url.Error{Op: "GET", URL: "https://user:private@example.com/secret", Err: &net.DNSError{Err: "no such host", Name: "secret.example"}}, "域名"},
		{&fs.PathError{Op: "open", Path: "/private-secret/file", Err: fs.ErrPermission}, "拒绝访问"},
		{syscall.ENOSPC, "空间不足"},
		{syscall.ECONNREFUSED, "拒绝了连接"},
		{x509.UnknownAuthorityError{}, "证书"},
	} {
		err := Wrap("连接更新源", tc.cause, "请检查所选代理。")
		if !strings.Contains(err.Error(), tc.reason) || !strings.Contains(err.Error(), "连接更新源") || strings.Contains(err.Error(), "private") {
			t.Fatalf("unsafe or vague error: %v", err)
		}
		if !errors.Is(err, tc.cause) {
			t.Fatal("original error identity lost")
		}
	}
	precise := errors.New("上传窗口已关闭，请重新选择文件")
	if Display("上传", precise, "") != precise {
		t.Fatal("specific application message was replaced")
	}
	localized := &fs.PathError{Op: "open", Path: "/Users/测试用户/private-secret", Err: fs.ErrPermission}
	if message := Display("保存配置", localized, "请检查写入权限。").Error(); !strings.Contains(message, "拒绝访问") || strings.Contains(message, "private-secret") {
		t.Fatalf("localized system error bypassed safe explanation: %s", message)
	}

	customExit := &testExitCodeErr{code: 42}
	if r := Reason(customExit); !strings.Contains(r, "退出码 42") {
		t.Fatalf("expected Reason to format ExitCode() == 42, got %q", r)
	}
	wrappedExit := Display("同步环境", customExit, "请重试。")
	if !strings.Contains(wrappedExit.Error(), "同步环境失败") || !strings.Contains(wrappedExit.Error(), "退出码 42") || !errors.Is(wrappedExit, customExit) {
		t.Fatalf("unexpected Display/Wrap output for custom ExitCode() error: %v", wrappedExit)
	}
	classified := New("安装软件", "下载或环境连接等待超时", "请检查所选代理。", customExit)
	if got := Display("执行环境操作", classified, "fallback"); got != classified {
		t.Fatalf("Display unwrapped already-classified Chinese failure: got %v, want %v", got, classified)
	}
}

type testExitCodeErr struct {
	code int
}

func (e *testExitCodeErr) Error() string { return "exit status 42" }
func (e *testExitCodeErr) ExitCode() int { return e.code }

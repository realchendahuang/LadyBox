package vm

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/sylvinus/agent-vm/internal/diagnostics"
)

// Keep the first QEMU stderr messages from this failed start visible through
// the CLI and desktop job, rather than only the later hostagent exit error.
func vmStartError(cause error, instanceDir string, since time.Time) error {
	if cause == nil || errors.Is(cause, context.Canceled) {
		return cause
	}
	f, err := os.Open(filepath.Join(instanceDir, "ha.stderr.log"))
	if err != nil {
		return cause
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || info.ModTime().Before(since) {
		return cause
	}
	if info.Size() > 64<<10 {
		_, _ = f.Seek(info.Size()-(64<<10), io.SeekStart)
	}
	b, err := io.ReadAll(io.LimitReader(f, 64<<10))
	if err != nil {
		return cause
	}
	if info.Size() > 64<<10 {
		// Never export a partial record cut through a credential or private key.
		if next := strings.IndexByte(string(b), '\n'); next >= 0 {
			b = b[next+1:]
		} else {
			b = nil
		}
	}
	// Keep the bounded hostagent log available in the existing diagnostic
	// export, including failures which happened before the guest could boot.
	stream := diagnostics.NewStream(diagnostics.Default(), "vm/start", "error", nil)
	_, _ = stream.Write(b)
	_ = stream.Close()
	var messages []string
	for _, line := range strings.Split(string(b), "\n") {
		var record struct {
			Message string `json:"msg"`
		}
		if json.Unmarshal([]byte(line), &record) == nil && record.Message != "" {
			line = record.Message
		}
		_, message, ok := strings.Cut(line, "qemu[stderr]")
		if !ok {
			continue
		}
		message = strings.TrimSpace(strings.TrimLeft(message, "]: \""))
		if message == "" || strings.Contains(strings.ToLower(message), "warning:") {
			continue
		}
		messages = append(messages, diagnostics.Redact(message))
		if len(messages) == 6 {
			break
		}
	}
	if len(messages) == 0 {
		return cause
	}
	readable := summarizeQEMUFailure(messages)
	excerpt := truncateExcerpt(messages, 2, 220)
	return fmt.Errorf("QEMU 启动失败：%s（技术摘要：%s）；%w", readable, excerpt, cause)
}

func summarizeQEMUFailure(messages []string) string {
	joined := strings.ToLower(strings.Join(messages, "\n"))
	switch {
	case strings.Contains(joined, "whpx") || strings.Contains(joined, "hypervisor"):
		return "Windows 虚拟化引擎初始化失败，请确认已开启「Windows 虚拟机监控程序平台」并重启电脑"
	case strings.Contains(joined, "kvm"):
		return "Linux KVM 虚拟化不可用，请确认已开启硬件虚拟化且当前用户拥有 /dev/kvm 访问权限"
	case strings.Contains(joined, "cannot allocate memory") || strings.Contains(joined, "out of memory"):
		return "宿主机可用内存不足，请调低隔离环境内存上限或关闭占用内存的应用后重试"
	case strings.Contains(joined, "failed to get \"write\" lock") || strings.Contains(joined, "lock"):
		return "隔离环境磁盘文件正被占用，请完全退出已有环境后重试"
	case strings.Contains(joined, "permission denied") || strings.Contains(joined, "access is denied"):
		return "访问虚拟化组件或环境目录被系统拒绝，请检查目录权限或安全软件拦截记录"
	case strings.Contains(joined, "no space left") || strings.Contains(joined, "not enough space"):
		return "环境所在磁盘空间不足，请释放磁盘空间后重试"
	default:
		return "虚拟化引擎未能完成启动，已有项目与个人数据均已保留"
	}
}

func truncateExcerpt(messages []string, maxLines, maxBytes int) string {
	if len(messages) > maxLines {
		messages = messages[:maxLines]
	}
	excerpt := strings.Join(messages, "；")
	if len(excerpt) <= maxBytes {
		return excerpt
	}
	cut := strings.ToValidUTF8(excerpt[:maxBytes], "")
	return strings.TrimSpace(cut) + "…"
}

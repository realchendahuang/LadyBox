package env

import (
	"fmt"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestServiceHTTPFailureFormatsKnownAndRedactsUnknown(t *testing.T) {
	for _, tc := range []struct {
		status int
		want   string
	}{
		{401, "授权"},
		{404, "服务"},
		{503, "尚未就绪"},
		{500, "HTTP 500"},
	} {
		t.Run(fmt.Sprint(tc.status), func(t *testing.T) {
			err := core.ServiceHTTPFailure("执行工作台请求", tc.status)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("wrong user failure: %v", err)
			}
		})
	}
}

func TestFileServiceRetainsKnownRejectionAndHidesUnknownBody(t *testing.T) {
	known := core.FileServiceFailure(400, []byte("上传窗口已关闭，请重新选择文件"))
	if !strings.Contains(known.Error(), "上传窗口已关闭") || !strings.Contains(known.Error(), "重新点击") {
		t.Fatalf("file window reason lost: %v", known)
	}
	unknown := core.FileServiceFailure(500, []byte("unknown response token=private-file-secret"))
	if !strings.Contains(unknown.Error(), "HTTP 500") || strings.Contains(unknown.Error(), "private-file-secret") {
		t.Fatalf("unsafe unknown response: %v", unknown)
	}
}

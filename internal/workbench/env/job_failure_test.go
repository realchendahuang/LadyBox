package env

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestStartJobDistinguishesNetworkFailureFromBootFailure(t *testing.T) {
	for _, tc := range []struct {
		err  error
		want string
	}{
		{core.NetworkCheckError{Err: errors.New("联网检查未通过：浏览器 HTTP 503，外网保持关闭")}, "环境已启动，联网检查未通过"},
		{errors.New("虚拟机未能启动"), "启动环境失败"},
		{core.NetworkCheckError{Err: context.Canceled}, "已取消"},
	} {
		var manager jobManager
		var operation sync.Mutex
		if _, err := manager.submit(&operation, "start", 0, nil, nil, func() error { return tc.err }); err != nil {
			t.Fatal(err)
		}
		deadline := time.Now().Add(5 * time.Second)
		var job Job
		for time.Now().Before(deadline) {
			job = manager.snapshot()
			if !job.Running {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		if job.Running {
			t.Fatal("job did not finish")
		}
		if job.Message != tc.want || (tc.want != "已取消" && job.Error == "") {
			t.Fatalf("wrong startup result: %+v", job)
		}
	}
}

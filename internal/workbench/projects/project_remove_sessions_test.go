//go:build !windows

package projects

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"testing"
)

func TestProjectRemovalChecksMobileSessionIdleState(t *testing.T) {
	h := newProjectsHarness(t)
	project := t.TempDir()
	if err := h.service.rememberSharedProject(project); err != nil {
		t.Fatal(err)
	}
	h.rt.SetReady(true)

	h.mobile.idleErr = errors.New("请先结束此项目正在运行的会话，再移除项目。会话历史会保留。")
	removeProjectRequest(t, h, project, http.StatusConflict)
	if paths, err := h.service.ProjectPaths(); err != nil || !slices.Contains(paths, project) {
		t.Fatal("busy session lost project grant", err)
	}

	h.mobile.idleErr = errors.New("暂时无法核对运行中的会话。请恢复会话连接，或保存工作并停止环境后再移除项目。")
	removeProjectRequest(t, h, project, http.StatusConflict)

	h.mobile.idleErr = nil
	h.browser.action = func(context.Context, string, any) ([]byte, error) {
		return []byte(`{"tabs":[]}`), nil
	}
	removeProjectRequest(t, h, project, http.StatusOK)
	paths, err := h.service.ProjectPaths()
	if err != nil || slices.Contains(paths, project) {
		t.Fatal("finished session blocked removal", err)
	}
}

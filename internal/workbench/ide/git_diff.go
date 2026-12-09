package ide

import (
	"context"
	"errors"
	"net/http"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/sylvinus/agent-vm/internal/gitx"
	"github.com/sylvinus/agent-vm/internal/guestd"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const (
	maxDiffFileBytes  = 64 << 10 // 64 KiB per file diff
	gitCommandTimeout = 10 * time.Second
)

type gitStatusItem struct {
	Path        string
	OrigPath    string
	Status      string
	Code        string
	Staged      bool
	HasUnstaged bool
}

// errHostGitMutationForbidden is returned by newUntrustedReadOnlyGitCmd whenever
// a caller attempts to invoke a mutating Git subcommand (such as restore or
// checkout) on a guest-writable directory from the host.
var errHostGitMutationForbidden = errors.New("host-side mutating git command is forbidden on guest-writable directories")

// allowedUntrustedReadOnlyGitSubcommands strictly limits any defense-in-depth
// host Git helper to read-only inspection subcommands. Production IDE git diff,
// status, and revert paths NEVER invoke host Git at all — they execute inside
// the guest via ws-sessiond running as the unprivileged guest work user.
var allowedUntrustedReadOnlyGitSubcommands = map[string]bool{
	"rev-parse":    true,
	"symbolic-ref": true,
	"status":       true,
	"diff":         true,
	"cat-file":     true,
}

// newUntrustedReadOnlyGitCmd constructs a hardened host-side read-only git
// command via gitx.Untrusted as defense-in-depth if any helper ever inspects an
// untrusted directory. Mutating subcommands (restore, checkout, reset, rm, etc.)
// and custom `-c` / `--git-dir` / `--work-tree` flags are unconditionally rejected.
func newUntrustedReadOnlyGitCmd(ctx context.Context, dir string, args ...string) (*exec.Cmd, error) {
	if len(args) == 0 {
		return nil, errHostGitMutationForbidden
	}
	subcmd := strings.TrimSpace(args[0])
	if !allowedUntrustedReadOnlyGitSubcommands[subcmd] {
		return nil, errHostGitMutationForbidden
	}
	for _, a := range args[1:] {
		if strings.HasPrefix(a, "--ext-diff") || a == "--textconv" {
			return nil, errHostGitMutationForbidden
		}
	}
	hardened := make([]string, 0, len(args)+16)
	hardened = append(hardened,
		"-c", "core.quotepath=false",
		"-c", "core.hooksPath=/dev/null",
		"-c", "core.fsmonitor=false",
		"-c", "core.pager=cat",
		"-c", "diff.external=false",
		"-c", "protocol.ext.allow=never",
	)
	hardened = append(hardened, subcmd)
	if subcmd == "diff" {
		hardened = append(hardened, "--no-ext-diff", "--no-textconv")
	}
	hardened = append(hardened, args[1:]...)
	cmd := gitx.Untrusted(ctx, hardened...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "GIT_OPTIONAL_LOCKS=0", "LC_ALL=C")
	return cmd, nil
}

func validateProjectRelPath(ws, rawPath string) (cleanRel string, absPath string, err error) {
	if rawPath == "" {
		return "", "", httpError{status: http.StatusBadRequest, code: "invalid_diff_path", message: "文件路径不能为空"}
	}
	if strings.ContainsAny(rawPath, "\x00\r\n\\") {
		return "", "", httpError{status: http.StatusBadRequest, code: "invalid_diff_path", message: "文件路径包含非法字符"}
	}
	if strings.HasPrefix(rawPath, "/") || filepath.IsAbs(rawPath) {
		return "", "", httpError{status: http.StatusBadRequest, code: "invalid_diff_path", message: "仅允许项目内相对路径"}
	}
	for _, seg := range strings.Split(rawPath, "/") {
		if seg == "" || seg == "." || seg == ".." || strings.EqualFold(seg, ".git") {
			return "", "", httpError{status: http.StatusBadRequest, code: "invalid_diff_path", message: "文件路径不合法或禁止访问 .git 目录"}
		}
	}
	cleanRel = path.Clean(rawPath)
	if cleanRel == "" || cleanRel == "." || cleanRel == ".." || strings.HasPrefix(cleanRel, "/") || strings.HasPrefix(cleanRel, "../") {
		return "", "", httpError{status: http.StatusBadRequest, code: "invalid_diff_path", message: "文件路径超出项目目录边界"}
	}
	for _, seg := range strings.Split(cleanRel, "/") {
		if seg == ".." || strings.EqualFold(seg, ".git") {
			return "", "", httpError{status: http.StatusBadRequest, code: "invalid_diff_path", message: "文件路径不合法或禁止访问 .git 目录"}
		}
	}

	cleanWS := filepath.Clean(ws)
	absPath = filepath.Join(cleanWS, filepath.FromSlash(cleanRel))
	relCheck, relErr := filepath.Rel(cleanWS, absPath)
	if relErr != nil || relCheck == "." || relCheck == ".." || strings.HasPrefix(relCheck, ".."+string(filepath.Separator)) || filepath.ToSlash(relCheck) != cleanRel {
		return "", "", httpError{status: http.StatusBadRequest, code: "invalid_diff_path", message: "文件路径超出项目目录边界"}
	}

	realWS, wsErr := filepath.EvalSymlinks(cleanWS)
	if wsErr != nil {
		return "", "", httpError{status: http.StatusBadRequest, message: "无法解析项目目录路径"}
	}
	// Walk up from absPath's parent until an existing directory is found and ensure
	// no symlink escapes realWS.
	checkDir := filepath.Dir(absPath)
	for {
		if _, statErr := os.Lstat(checkDir); statErr == nil {
			realDir, evalErr := filepath.EvalSymlinks(checkDir)
			if evalErr != nil {
				return "", "", httpError{status: http.StatusBadRequest, code: "invalid_diff_path", message: "无法验证目标路径边界"}
			}
			if realDir != realWS && !strings.HasPrefix(realDir, realWS+string(filepath.Separator)) {
				return "", "", httpError{status: http.StatusForbidden, code: "invalid_diff_path", message: "禁止通过符号链接访问项目外路径"}
			}
			break
		}
		parent := filepath.Dir(checkDir)
		if parent == checkDir {
			break
		}
		checkDir = parent
	}
	return cleanRel, absPath, nil
}

func (s *Service) requireGuestGitRPC() (core.GuestRPCClient, error) {
	if s.deps.Guest == nil || (s.deps.Runtime != nil && !s.deps.Runtime.IsVMRunning()) {
		return nil, httpError{
			status:  http.StatusServiceUnavailable,
			code:    "guest_unavailable",
			message: "请先启动工作环境后再执行 Git 操作",
		}
	}
	rpc, ok := s.deps.Guest.(core.GuestRPCClient)
	if !ok {
		return nil, httpError{
			status:  http.StatusServiceUnavailable,
			code:    "guest_rpc_unavailable",
			message: "隔离环境 Git 控制通道不可用，请重启工作环境",
		}
	}
	return rpc, nil
}

func mapGuestGitError(err error, fallbackMsg string) error {
	if err == nil {
		return nil
	}
	msg := err.Error()
	switch {
	case strings.HasPrefix(msg, "invalid_diff_path:"):
		return httpError{status: http.StatusBadRequest, code: "invalid_diff_path", message: strings.TrimPrefix(msg, "invalid_diff_path:")}
	case strings.HasPrefix(msg, "forbidden_diff_path:"):
		return httpError{status: http.StatusForbidden, code: "invalid_diff_path", message: strings.TrimPrefix(msg, "forbidden_diff_path:")}
	case strings.HasPrefix(msg, "not_git_repo:"):
		return httpError{status: http.StatusBadRequest, code: "not_git_repo", message: strings.TrimPrefix(msg, "not_git_repo:")}
	case strings.HasPrefix(msg, "file_not_dirty:"):
		return httpError{status: http.StatusNotFound, code: "file_not_dirty", message: strings.TrimPrefix(msg, "file_not_dirty:")}
	case strings.HasPrefix(msg, "workspace_invalid:"):
		return httpError{status: http.StatusBadRequest, code: "workspace_invalid", message: strings.TrimPrefix(msg, "workspace_invalid:")}
	case strings.Contains(msg, "guestd client closed") || strings.Contains(msg, "guestd stream closed") || strings.Contains(msg, "guestd temporarily unavailable") || strings.Contains(msg, "unknown method"):
		return httpError{status: http.StatusServiceUnavailable, code: "guest_rpc_unavailable", message: "隔离环境 Git 控制通道尚未就绪，请稍后重试"}
	default:
		return httpError{status: http.StatusInternalServerError, message: fallbackMsg}
	}
}

func (s *Service) getProjectGitDiff(ctx context.Context, project string) (IDEDiffResponse, error) {
	ws, guestFolder, err := s.resolveAuthorizedProject(project)
	if err != nil {
		return IDEDiffResponse{}, err
	}
	rpc, err := s.requireGuestGitRPC()
	if err != nil {
		return IDEDiffResponse{}, err
	}

	gitCtx, cancel := context.WithTimeout(ctx, gitCommandTimeout)
	defer cancel()

	var rpcRes guestd.IDEGitDiffResult
	if err := rpc.CallGuestRPC(gitCtx, "ide.git_diff", guestd.IDEGitDiffRequest{
		Workspace: guestFolder,
	}, &rpcRes); err != nil {
		return IDEDiffResponse{}, mapGuestGitError(err, "读取 Git 变更状态失败")
	}

	files := make([]IDEDiffFile, 0, len(rpcRes.Files))
	for _, f := range rpcRes.Files {
		files = append(files, IDEDiffFile{
			Path:       f.Path,
			Status:     f.Status,
			Staged:     f.Staged,
			Insertions: f.Insertions,
			Deletions:  f.Deletions,
			Binary:     f.Binary,
			Diff:       f.Diff,
		})
	}
	return IDEDiffResponse{
		Project:    ws,
		Branch:     rpcRes.Branch,
		DirtyCount: rpcRes.DirtyCount,
		Insertions: rpcRes.Insertions,
		Deletions:  rpcRes.Deletions,
		IsGitRepo:  rpcRes.IsGitRepo,
		Files:      files,
	}, nil
}

func (s *Service) revertProjectGitFile(ctx context.Context, req IDEDiffRevertRequest) (IDEDiffRevertResponse, error) {
	if strings.TrimSpace(req.Project) == "" {
		return IDEDiffRevertResponse{}, httpError{status: http.StatusBadRequest, code: "project_required", message: "请指定项目路径"}
	}
	ws, guestFolder, err := s.resolveAuthorizedProject(req.Project)
	if err != nil {
		return IDEDiffRevertResponse{}, err
	}
	cleanRel, _, err := validateProjectRelPath(ws, req.Path)
	if err != nil {
		return IDEDiffRevertResponse{}, err
	}
	rpc, err := s.requireGuestGitRPC()
	if err != nil {
		return IDEDiffRevertResponse{}, err
	}

	gitCtx, cancel := context.WithTimeout(ctx, gitCommandTimeout)
	defer cancel()

	var rpcRes guestd.IDEGitRevertResult
	if err := rpc.CallGuestRPC(gitCtx, "ide.git_revert", guestd.IDEGitRevertRequest{
		Workspace: guestFolder,
		Path:      cleanRel,
	}, &rpcRes); err != nil {
		return IDEDiffRevertResponse{}, mapGuestGitError(err, "撤销文件改动失败")
	}
	return IDEDiffRevertResponse{OK: rpcRes.OK, Path: rpcRes.Path}, nil
}

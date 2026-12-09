package guestd

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	ideGitMaxDiffFiles     = 100
	ideGitMaxDiffFileBytes = 64 << 10 // 64 KiB per file diff
	ideGitMaxMetaBytes     = 2 << 20  // 2 MiB cap for git status / numstat output
	ideGitCommandTimeout   = 10 * time.Second
	ideGitBinarySniffBytes = 8192
)

type ideGitLimitedBuffer struct {
	buf       bytes.Buffer
	limit     int64
	truncated bool
}

func (w *ideGitLimitedBuffer) Write(p []byte) (int, error) {
	if w.limit <= 0 {
		return w.buf.Write(p)
	}
	remain := w.limit - int64(w.buf.Len())
	if remain > 0 {
		if int64(len(p)) <= remain {
			_, _ = w.buf.Write(p)
		} else {
			_, _ = w.buf.Write(p[:remain])
			w.truncated = true
		}
	} else if len(p) > 0 {
		w.truncated = true
	}
	return len(p), nil
}

func validateGuestGitWorkspace(raw string) (string, error) {
	ws := strings.TrimSpace(raw)
	if ws == "" || strings.ContainsAny(ws, "\x00\r\n") {
		return "", errors.New("workspace_invalid:项目路径无效")
	}
	if !filepath.IsAbs(ws) {
		return "", errors.New("workspace_invalid:项目路径必须为绝对路径")
	}
	clean := filepath.Clean(ws)
	realWS, err := filepath.EvalSymlinks(clean)
	if err != nil {
		return "", errors.New("workspace_invalid:无法解析项目目录路径")
	}
	info, err := os.Stat(realWS)
	if err != nil || !info.IsDir() {
		return "", errors.New("workspace_invalid:项目目录不存在")
	}
	for _, candidate := range []string{clean, realWS} {
		for _, forbidden := range []string{"/", "/etc", "/private/etc", "/proc", "/sys", "/dev", "/root"} {
			if candidate == forbidden || (forbidden != "/" && strings.HasPrefix(candidate, forbidden+string(filepath.Separator))) {
				return "", errors.New("workspace_invalid:禁止对系统目录执行 Git 操作")
			}
		}
	}
	return realWS, nil
}

func validateGuestGitRelPath(realWS, rawPath string) (cleanRel string, absPath string, err error) {
	if rawPath == "" {
		return "", "", errors.New("invalid_diff_path:文件路径不能为空")
	}
	if strings.ContainsAny(rawPath, "\x00\r\n\\") {
		return "", "", errors.New("invalid_diff_path:文件路径包含非法字符")
	}
	if strings.HasPrefix(rawPath, "/") || filepath.IsAbs(rawPath) {
		return "", "", errors.New("invalid_diff_path:仅允许项目内相对路径")
	}
	for _, seg := range strings.Split(rawPath, "/") {
		if seg == "" || seg == "." || seg == ".." || strings.EqualFold(seg, ".git") {
			return "", "", errors.New("invalid_diff_path:文件路径不合法或禁止访问 .git 目录")
		}
	}
	cleanRel = path.Clean(rawPath)
	if cleanRel == "" || cleanRel == "." || cleanRel == ".." || strings.HasPrefix(cleanRel, "/") || strings.HasPrefix(cleanRel, "../") {
		return "", "", errors.New("invalid_diff_path:文件路径超出项目目录边界")
	}
	for _, seg := range strings.Split(cleanRel, "/") {
		if seg == ".." || strings.EqualFold(seg, ".git") {
			return "", "", errors.New("invalid_diff_path:文件路径不合法或禁止访问 .git 目录")
		}
	}

	absPath = filepath.Join(realWS, filepath.FromSlash(cleanRel))
	relCheck, relErr := filepath.Rel(realWS, absPath)
	if relErr != nil || relCheck == "." || relCheck == ".." || strings.HasPrefix(relCheck, ".."+string(filepath.Separator)) || filepath.ToSlash(relCheck) != cleanRel {
		return "", "", errors.New("invalid_diff_path:文件路径超出项目目录边界")
	}

	checkDir := filepath.Dir(absPath)
	for {
		if _, statErr := os.Lstat(checkDir); statErr == nil {
			realDir, evalErr := filepath.EvalSymlinks(checkDir)
			if evalErr != nil {
				return "", "", errors.New("invalid_diff_path:无法验证目标路径边界")
			}
			if realDir != realWS && !strings.HasPrefix(realDir, realWS+string(filepath.Separator)) {
				return "", "", errors.New("forbidden_diff_path:禁止通过符号链接访问项目外路径")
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

func hardenedGuestGitArgs(args ...string) []string {
	full := make([]string, 0, len(args)+18)
	full = append(full,
		"--no-pager",
		"-c", "safe.bareRepository=explicit",
		"-c", "safe.directory=*",
		"-c", "core.quotepath=false",
		"-c", "core.hooksPath=/dev/null",
		"-c", "core.fsmonitor=false",
		"-c", "core.pager=cat",
		"-c", "diff.external=false",
		"-c", "protocol.ext.allow=never",
	)
	full = append(full, args...)
	return full
}

func runGuestGitCommand(ctx context.Context, execCtx workUserExecContext, dir string, readOnly bool, maxStdout int64, args ...string) ([]byte, bool, error) {
	cmd := exec.CommandContext(ctx, "git", hardenedGuestGitArgs(args...)...)
	cmd.Dir = dir
	configureExecProcessGroupWithCred(cmd, execCtx.cred)
	extraEnv := []string{"GIT_TERMINAL_PROMPT=0", "LC_ALL=C"}
	if readOnly {
		extraEnv = append(extraEnv, "GIT_OPTIONAL_LOCKS=0")
	}
	cmd.Env = execCtx.env(extraEnv...)

	out := &ideGitLimitedBuffer{limit: maxStdout}
	stderr := &ideGitLimitedBuffer{limit: 8192}
	cmd.Stdout = out
	cmd.Stderr = stderr

	err := cmd.Run()
	if err != nil {
		msg := strings.TrimSpace(stderr.buf.String())
		if msg != "" {
			return out.buf.Bytes(), out.truncated, fmt.Errorf("%w: %s", err, msg)
		}
		return out.buf.Bytes(), out.truncated, err
	}
	return out.buf.Bytes(), out.truncated, nil
}

func guestGitIsWorkTree(ctx context.Context, execCtx workUserExecContext, ws string) bool {
	out, _, err := runGuestGitCommand(ctx, execCtx, ws, true, 1024, "rev-parse", "--is-inside-work-tree")
	return err == nil && strings.TrimSpace(string(out)) == "true"
}

func guestGitHasHead(ctx context.Context, execCtx workUserExecContext, ws string) bool {
	_, _, err := runGuestGitCommand(ctx, execCtx, ws, true, 1024, "rev-parse", "--verify", "HEAD")
	return err == nil
}

func guestGitBranchName(ctx context.Context, execCtx workUserExecContext, ws string) string {
	out, _, err := runGuestGitCommand(ctx, execCtx, ws, true, 4096, "rev-parse", "--abbrev-ref", "HEAD")
	if err == nil {
		name := strings.TrimSpace(string(out))
		if name != "" && name != "HEAD" {
			return name
		}
		if shortOut, _, shortErr := runGuestGitCommand(ctx, execCtx, ws, true, 1024, "rev-parse", "--short", "HEAD"); shortErr == nil {
			if short := strings.TrimSpace(string(shortOut)); short != "" {
				return short
			}
		}
		return "HEAD"
	}
	if symOut, _, symErr := runGuestGitCommand(ctx, execCtx, ws, true, 4096, "symbolic-ref", "--short", "HEAD"); symErr == nil {
		return strings.TrimSpace(string(symOut))
	}
	return ""
}

type guestGitStatusItem struct {
	Path        string
	OrigPath    string
	Status      string
	Code        string
	Staged      bool
	HasUnstaged bool
}

func parseGuestGitStatusPorcelainZ(raw []byte) []guestGitStatusItem {
	if len(raw) == 0 {
		return nil
	}
	parts := bytes.Split(raw, []byte{0})
	items := make([]guestGitStatusItem, 0, len(parts))
	for i := 0; i < len(parts); i++ {
		entry := parts[i]
		if len(entry) < 4 {
			continue
		}
		x := entry[0]
		y := entry[1]
		if entry[2] != ' ' {
			continue
		}
		filePath := string(entry[3:])
		if filePath == "" {
			continue
		}
		var origPath string
		if (x == 'R' || x == 'C' || y == 'R' || y == 'C') && i+1 < len(parts) {
			origPath = string(parts[i+1])
			i++
		}
		status := "modified"
		staged := x != ' ' && x != '?'
		hasUnstaged := y != ' ' && y != '?'
		switch {
		case x == '?' && y == '?':
			status = "untracked"
			staged = false
		case x == 'U' || y == 'U' || (x == 'A' && y == 'A') || (x == 'D' && y == 'D'):
			status = "conflicted"
		case x == 'R' || y == 'R':
			status = "renamed"
			staged = x == 'R'
		case x == 'C' || y == 'C':
			status = "copied"
			staged = x == 'C'
		case x == 'D' || y == 'D':
			status = "deleted"
			staged = x == 'D'
		case x == 'A' || y == 'A':
			status = "added"
			staged = x == 'A'
		}
		items = append(items, guestGitStatusItem{
			Path:        filePath,
			OrigPath:    origPath,
			Status:      status,
			Code:        string([]byte{x, y}),
			Staged:      staged,
			HasUnstaged: hasUnstaged,
		})
	}
	return items
}

type guestGitNumstat struct {
	Insertions int
	Deletions  int
	Binary     bool
}

func parseGuestGitNumstatZ(raw []byte) map[string]guestGitNumstat {
	stats := make(map[string]guestGitNumstat)
	if len(raw) == 0 {
		return stats
	}
	parts := bytes.Split(raw, []byte{0})
	for i := 0; i < len(parts); i++ {
		part := parts[i]
		if len(part) == 0 {
			continue
		}
		tab1 := bytes.IndexByte(part, '\t')
		if tab1 < 0 {
			continue
		}
		rest := part[tab1+1:]
		tab2 := bytes.IndexByte(rest, '\t')
		if tab2 < 0 {
			continue
		}
		insStr := string(part[:tab1])
		delStr := string(rest[:tab2])
		filePath := string(rest[tab2+1:])
		if filePath == "" && i+2 < len(parts) {
			filePath = string(parts[i+2])
			i += 2
		}
		if filePath == "" {
			continue
		}
		cur := stats[filePath]
		if insStr == "-" || delStr == "-" {
			cur.Binary = true
		} else {
			if n, err := strconv.Atoi(insStr); err == nil {
				cur.Insertions += n
			}
			if n, err := strconv.Atoi(delStr); err == nil {
				cur.Deletions += n
			}
		}
		stats[filePath] = cur
	}
	return stats
}

func isGuestBinaryData(data []byte) bool {
	sample := data
	if len(sample) > ideGitBinarySniffBytes {
		sample = sample[:ideGitBinarySniffBytes]
	}
	return bytes.IndexByte(sample, 0) >= 0
}

func readGuestWorktreeFileBounded(ctx context.Context, execCtx workUserExecContext, realWS, cleanRel, absPath string, maxBytes int64) ([]byte, error) {
	if execCtx.cred != nil {
		// Drop to work user privileges when reading untrusted guest workspace files
		// so a TOCTOU symlink race can never read root-only host/guest files.
		cmd := exec.CommandContext(ctx, "/bin/sh", "-c", `test ! -L "$1" && test -f "$1" && exec head -c "$2" -- "$1"`, "_", cleanRel, strconv.FormatInt(maxBytes, 10))
		cmd.Dir = realWS
		configureExecProcessGroupWithCred(cmd, execCtx.cred)
		cmd.Env = execCtx.env("LC_ALL=C")
		out := &ideGitLimitedBuffer{limit: maxBytes}
		cmd.Stdout = out
		if err := cmd.Run(); err != nil {
			return nil, err
		}
		return out.buf.Bytes(), nil
	}
	fd, err := syscall.Open(absPath, syscall.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, err
	}
	f := os.NewFile(uintptr(fd), absPath)
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return nil, errors.New("not a regular file")
	}
	return io.ReadAll(io.LimitReader(f, maxBytes))
}

func removeGuestWorktreeFile(ctx context.Context, execCtx workUserExecContext, realWS, cleanRel, absPath string) error {
	info, lerr := os.Lstat(absPath)
	if lerr != nil {
		if errors.Is(lerr, os.ErrNotExist) {
			return nil
		}
		return lerr
	}
	if info.IsDir() {
		return errors.New("invalid_diff_path:不支持直接撤销整个目录")
	}
	if execCtx.cred != nil {
		cmd := exec.CommandContext(ctx, "/bin/sh", "-c", `if [ -d "$1" ] && [ ! -L "$1" ]; then exit 21; fi; rm -f -- "$1"`, "_", cleanRel)
		cmd.Dir = realWS
		configureExecProcessGroupWithCred(cmd, execCtx.cred)
		cmd.Env = execCtx.env("LC_ALL=C")
		if err := cmd.Run(); err != nil {
			var exitErr *exec.ExitError
			if errors.As(err, &exitErr) && exitErr.ExitCode() == 21 {
				return errors.New("invalid_diff_path:不支持直接撤销整个目录")
			}
			return err
		}
		return nil
	}
	if rmErr := os.Remove(absPath); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
		return rmErr
	}
	return nil
}

func buildGuestUntrackedFileDiff(ctx context.Context, execCtx workUserExecContext, realWS, relPath string) (diffText string, insertions int, binary bool) {
	cleanRel, absPath, err := validateGuestGitRelPath(realWS, relPath)
	if err != nil {
		return "", 0, false
	}
	info, err := os.Lstat(absPath)
	if err != nil {
		return "", 0, false
	}
	if info.Mode()&os.ModeSymlink != 0 {
		target, _ := os.Readlink(absPath)
		return fmt.Sprintf("diff --git a/%s b/%s\nnew file mode 120000\n--- /dev/null\n+++ b/%s\n@@ -0,0 +1 @@\n+%s\n", cleanRel, cleanRel, cleanRel, target), 1, false
	}
	if !info.Mode().IsRegular() {
		return "", 0, false
	}
	data, readErr := readGuestWorktreeFileBounded(ctx, execCtx, realWS, cleanRel, absPath, ideGitMaxDiffFileBytes+1)
	if readErr != nil {
		return "", 0, false
	}
	if isGuestBinaryData(data) {
		return "", 0, true
	}
	truncated := len(data) > ideGitMaxDiffFileBytes
	if truncated {
		data = data[:ideGitMaxDiffFileBytes]
	}
	if len(data) == 0 {
		return fmt.Sprintf("diff --git a/%s b/%s\nnew file mode 100644\n--- /dev/null\n+++ b/%s\n", cleanRel, cleanRel, cleanRel), 0, false
	}

	content := string(data)
	trimmed := strings.TrimSuffix(content, "\n")
	lines := strings.Split(trimmed, "\n")
	insertions = len(lines)

	var b strings.Builder
	fmt.Fprintf(&b, "diff --git a/%s b/%s\nnew file mode 100644\n--- /dev/null\n+++ b/%s\n@@ -0,0 +1,%d @@\n", cleanRel, cleanRel, cleanRel, insertions)
	for _, line := range lines {
		if b.Len()+len(line)+2 > ideGitMaxDiffFileBytes {
			truncated = true
			break
		}
		b.WriteByte('+')
		b.WriteString(line)
		b.WriteByte('\n')
	}
	if truncated {
		b.WriteString("... (diff truncated at 64KB)\n")
	}
	return b.String(), insertions, false
}

func handleIDEGitDiff(ctx context.Context, req IDEGitDiffRequest) (IDEGitDiffResult, error) {
	realWS, err := validateGuestGitWorkspace(req.Workspace)
	if err != nil {
		return IDEGitDiffResult{}, err
	}
	execCtx, err := resolveWorkUserExecContext()
	if err != nil {
		return IDEGitDiffResult{}, err
	}

	gitCtx, cancel := context.WithTimeout(ctx, ideGitCommandTimeout)
	defer cancel()

	resp := IDEGitDiffResult{
		Files: []IDEGitDiffFile{},
	}
	if !guestGitIsWorkTree(gitCtx, execCtx, realWS) {
		return resp, nil
	}
	resp.IsGitRepo = true
	resp.Branch = guestGitBranchName(gitCtx, execCtx, realWS)

	statusOut, _, err := runGuestGitCommand(gitCtx, execCtx, realWS, true, ideGitMaxMetaBytes, "status", "--porcelain=v1", "-uall", "-z")
	if err != nil {
		return IDEGitDiffResult{}, errors.New("读取 Git 变更状态失败")
	}
	statusItems := parseGuestGitStatusPorcelainZ(statusOut)
	resp.DirtyCount = len(statusItems)
	if len(statusItems) == 0 {
		return resp, nil
	}
	if len(statusItems) > ideGitMaxDiffFiles {
		statusItems = statusItems[:ideGitMaxDiffFiles]
	}

	if req.StatusOnly {
		for _, item := range statusItems {
			resp.Files = append(resp.Files, IDEGitDiffFile{
				Path:     item.Path,
				OrigPath: item.OrigPath,
				Status:   item.Status,
				Code:     item.Code,
				Staged:   item.Staged,
			})
		}
		return resp, nil
	}

	hasHead := guestGitHasHead(gitCtx, execCtx, realWS)
	numstats := make(map[string]guestGitNumstat)
	if hasHead {
		if out, _, nerr := runGuestGitCommand(gitCtx, execCtx, realWS, true, ideGitMaxMetaBytes, "diff", "--no-ext-diff", "--no-textconv", "--numstat", "-z", "HEAD"); nerr == nil {
			numstats = parseGuestGitNumstatZ(out)
		}
	} else {
		if out, _, nerr := runGuestGitCommand(gitCtx, execCtx, realWS, true, ideGitMaxMetaBytes, "diff", "--cached", "--no-ext-diff", "--no-textconv", "--numstat", "-z"); nerr == nil {
			for k, v := range parseGuestGitNumstatZ(out) {
				numstats[k] = v
			}
		}
		if out, _, nerr := runGuestGitCommand(gitCtx, execCtx, realWS, true, ideGitMaxMetaBytes, "diff", "--no-ext-diff", "--no-textconv", "--numstat", "-z"); nerr == nil {
			for k, v := range parseGuestGitNumstatZ(out) {
				cur := numstats[k]
				cur.Insertions += v.Insertions
				cur.Deletions += v.Deletions
				cur.Binary = cur.Binary || v.Binary
				numstats[k] = cur
			}
		}
	}

	for _, item := range statusItems {
		fileEntry := IDEGitDiffFile{
			Path:     item.Path,
			OrigPath: item.OrigPath,
			Status:   item.Status,
			Code:     item.Code,
			Staged:   item.Staged,
		}
		if item.Status == "untracked" {
			diffText, ins, bin := buildGuestUntrackedFileDiff(gitCtx, execCtx, realWS, item.Path)
			fileEntry.Insertions = ins
			fileEntry.Binary = bin
			fileEntry.Diff = diffText
		} else {
			if st, ok := numstats[item.Path]; ok {
				fileEntry.Insertions = st.Insertions
				fileEntry.Deletions = st.Deletions
				fileEntry.Binary = st.Binary
			}
			if !fileEntry.Binary {
				var (
					diffOut   []byte
					truncated bool
					diffErr   error
				)
				if hasHead {
					args := []string{"diff", "--no-color", "--no-ext-diff", "--no-textconv", "HEAD", "--"}
					if item.OrigPath != "" {
						args = append(args, item.OrigPath, item.Path)
					} else {
						args = append(args, item.Path)
					}
					diffOut, truncated, diffErr = runGuestGitCommand(gitCtx, execCtx, realWS, true, ideGitMaxDiffFileBytes, args...)
				} else {
					diffOut, truncated, diffErr = runGuestGitCommand(gitCtx, execCtx, realWS, true, ideGitMaxDiffFileBytes, "diff", "--cached", "--no-color", "--no-ext-diff", "--no-textconv", "--", item.Path)
					if diffErr == nil && len(diffOut) == 0 {
						diffOut, truncated, diffErr = runGuestGitCommand(gitCtx, execCtx, realWS, true, ideGitMaxDiffFileBytes, "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--", item.Path)
					}
				}
				if diffErr == nil {
					text := string(diffOut)
					if truncated {
						if !strings.HasSuffix(text, "\n") {
							text += "\n"
						}
						text += "... (diff truncated at 64KB)\n"
					}
					fileEntry.Diff = text
				}
			}
		}
		resp.Insertions += fileEntry.Insertions
		resp.Deletions += fileEntry.Deletions
		resp.Files = append(resp.Files, fileEntry)
	}

	return resp, nil
}

func handleIDEGitRevert(ctx context.Context, req IDEGitRevertRequest) (IDEGitRevertResult, error) {
	realWS, err := validateGuestGitWorkspace(req.Workspace)
	if err != nil {
		return IDEGitRevertResult{}, err
	}
	cleanRel, absPath, err := validateGuestGitRelPath(realWS, req.Path)
	if err != nil {
		return IDEGitRevertResult{}, err
	}
	execCtx, err := resolveWorkUserExecContext()
	if err != nil {
		return IDEGitRevertResult{}, err
	}

	gitCtx, cancel := context.WithTimeout(ctx, ideGitCommandTimeout)
	defer cancel()

	if !guestGitIsWorkTree(gitCtx, execCtx, realWS) {
		return IDEGitRevertResult{}, errors.New("not_git_repo:当前项目不是 Git 仓库")
	}

	statusOut, _, err := runGuestGitCommand(gitCtx, execCtx, realWS, true, ideGitMaxMetaBytes, "status", "--porcelain=v1", "-uall", "-z", "--", cleanRel)
	if err != nil {
		return IDEGitRevertResult{}, errors.New("查询文件 Git 状态失败")
	}
	items := parseGuestGitStatusPorcelainZ(statusOut)
	var matched *guestGitStatusItem
	for i := range items {
		if items[i].Path == cleanRel {
			matched = &items[i]
			break
		}
	}
	if matched == nil {
		return IDEGitRevertResult{}, errors.New("file_not_dirty:该文件没有待撤销的改动")
	}

	if matched.Status == "untracked" {
		if rmErr := removeGuestWorktreeFile(gitCtx, execCtx, realWS, cleanRel, absPath); rmErr != nil {
			if strings.HasPrefix(rmErr.Error(), "invalid_diff_path:") {
				return IDEGitRevertResult{}, rmErr
			}
			return IDEGitRevertResult{}, errors.New("删除未跟踪文件失败")
		}
		return IDEGitRevertResult{OK: true, Path: cleanRel}, nil
	}

	hasHead := guestGitHasHead(gitCtx, execCtx, realWS)
	existsInHead := false
	if hasHead {
		_, _, catErr := runGuestGitCommand(gitCtx, execCtx, realWS, true, 1024, "cat-file", "-e", "HEAD:"+cleanRel)
		existsInHead = catErr == nil
	}

	if existsInHead {
		if _, _, restoreErr := runGuestGitCommand(gitCtx, execCtx, realWS, false, 4096, "restore", "--staged", "--worktree", "--", cleanRel); restoreErr != nil {
			_, _, _ = runGuestGitCommand(gitCtx, execCtx, realWS, false, 4096, "reset", "-q", "HEAD", "--", cleanRel)
			if _, _, coErr := runGuestGitCommand(gitCtx, execCtx, realWS, false, 4096, "checkout", "HEAD", "--", cleanRel); coErr != nil {
				return IDEGitRevertResult{}, errors.New("撤销文件改动失败")
			}
		}
		return IDEGitRevertResult{OK: true, Path: cleanRel}, nil
	}

	if _, _, rmIdxErr := runGuestGitCommand(gitCtx, execCtx, realWS, false, 4096, "rm", "--cached", "-f", "--", cleanRel); rmIdxErr != nil {
		if _, _, resetErr := runGuestGitCommand(gitCtx, execCtx, realWS, false, 4096, "reset", "-q", "--", cleanRel); resetErr != nil {
			return IDEGitRevertResult{}, errors.New("取消暂存文件失败")
		}
	}
	if rmErr := removeGuestWorktreeFile(gitCtx, execCtx, realWS, cleanRel, absPath); rmErr != nil {
		if strings.HasPrefix(rmErr.Error(), "invalid_diff_path:") {
			return IDEGitRevertResult{}, rmErr
		}
		return IDEGitRevertResult{}, errors.New("清理新增文件失败")
	}
	if matched.OrigPath != "" && hasHead {
		if cleanOrig, _, origErr := validateGuestGitRelPath(realWS, matched.OrigPath); origErr == nil {
			_, _, _ = runGuestGitCommand(gitCtx, execCtx, realWS, false, 4096, "restore", "--staged", "--worktree", "--", cleanOrig)
		}
	}
	return IDEGitRevertResult{OK: true, Path: cleanRel}, nil
}

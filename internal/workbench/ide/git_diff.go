package ide

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const (
	maxDiffFiles      = 100
	maxDiffFileBytes  = 64 << 10 // 64 KiB per file diff
	maxGitMetaBytes   = 2 << 20  // 2 MiB cap for git status / numstat output
	gitCommandTimeout = 10 * time.Second
	binarySniffBytes  = 8192
)

type limitedBuffer struct {
	buf       bytes.Buffer
	limit     int64
	truncated bool
}

func (w *limitedBuffer) Write(p []byte) (int, error) {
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

func runGitCommand(ctx context.Context, dir string, readOnly bool, maxStdout int64, args ...string) ([]byte, bool, error) {
	fullArgs := make([]string, 0, len(args)+2)
	fullArgs = append(fullArgs, "-c", "core.quotepath=false")
	fullArgs = append(fullArgs, args...)
	cmd := exec.CommandContext(ctx, "git", fullArgs...)
	cmd.Dir = dir
	env := append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "LC_ALL=C")
	if readOnly {
		env = append(env, "GIT_OPTIONAL_LOCKS=0")
	}
	cmd.Env = env

	out := &limitedBuffer{limit: maxStdout}
	var stderr limitedBuffer
	stderr.limit = 8192
	cmd.Stdout = out
	cmd.Stderr = &stderr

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

func gitIsWorkTree(ctx context.Context, ws string) bool {
	out, _, err := runGitCommand(ctx, ws, true, 1024, "rev-parse", "--is-inside-work-tree")
	return err == nil && strings.TrimSpace(string(out)) == "true"
}

func gitHasHead(ctx context.Context, ws string) bool {
	_, _, err := runGitCommand(ctx, ws, true, 1024, "rev-parse", "--verify", "HEAD")
	return err == nil
}

func gitBranchName(ctx context.Context, ws string) string {
	out, _, err := runGitCommand(ctx, ws, true, 4096, "rev-parse", "--abbrev-ref", "HEAD")
	if err == nil {
		name := strings.TrimSpace(string(out))
		if name != "" && name != "HEAD" {
			return name
		}
		if shortOut, _, shortErr := runGitCommand(ctx, ws, true, 1024, "rev-parse", "--short", "HEAD"); shortErr == nil {
			if short := strings.TrimSpace(string(shortOut)); short != "" {
				return short
			}
		}
		return "HEAD"
	}
	if symOut, _, symErr := runGitCommand(ctx, ws, true, 4096, "symbolic-ref", "--short", "HEAD"); symErr == nil {
		return strings.TrimSpace(string(symOut))
	}
	return ""
}

type gitStatusItem struct {
	Path        string
	OrigPath    string
	Status      string
	Code        string
	Staged      bool
	HasUnstaged bool
}

func parseGitStatusPorcelainZ(raw []byte) []gitStatusItem {
	if len(raw) == 0 {
		return nil
	}
	parts := bytes.Split(raw, []byte{0})
	items := make([]gitStatusItem, 0, len(parts))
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
		items = append(items, gitStatusItem{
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

type gitNumstat struct {
	Insertions int
	Deletions  int
	Binary     bool
}

func parseGitNumstatZ(raw []byte) map[string]gitNumstat {
	stats := make(map[string]gitNumstat)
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
		// In `git diff --numstat -z`, renames have an empty path after the second tab,
		// followed by <old>\0<new>\0.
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

func isBinaryData(data []byte) bool {
	sample := data
	if len(sample) > binarySniffBytes {
		sample = sample[:binarySniffBytes]
	}
	return bytes.IndexByte(sample, 0) >= 0
}

func buildUntrackedFileDiff(ws, relPath string) (diffText string, insertions int, binary bool) {
	cleanRel, absPath, err := validateProjectRelPath(ws, relPath)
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
	f, err := os.Open(absPath)
	if err != nil {
		return "", 0, false
	}
	defer f.Close()

	data, readErr := io.ReadAll(io.LimitReader(f, maxDiffFileBytes+1))
	if readErr != nil {
		return "", 0, false
	}
	if isBinaryData(data) {
		return "", 0, true
	}
	truncated := len(data) > maxDiffFileBytes
	if truncated {
		data = data[:maxDiffFileBytes]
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
		if b.Len()+len(line)+2 > maxDiffFileBytes {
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

func (s *Service) getProjectGitDiff(ctx context.Context, project string) (IDEDiffResponse, error) {
	ws, _, err := s.resolveAuthorizedProject(project)
	if err != nil {
		return IDEDiffResponse{}, err
	}

	gitCtx, cancel := context.WithTimeout(ctx, gitCommandTimeout)
	defer cancel()

	resp := IDEDiffResponse{
		Project: ws,
		Files:   []IDEDiffFile{},
	}
	if !gitIsWorkTree(gitCtx, ws) {
		return resp, nil
	}
	resp.IsGitRepo = true
	resp.Branch = gitBranchName(gitCtx, ws)

	statusOut, _, err := runGitCommand(gitCtx, ws, true, maxGitMetaBytes, "status", "--porcelain=v1", "-uall", "-z")
	if err != nil {
		return IDEDiffResponse{}, httpError{status: http.StatusInternalServerError, message: "读取 Git 变更状态失败"}
	}
	statusItems := parseGitStatusPorcelainZ(statusOut)
	resp.DirtyCount = len(statusItems)
	if len(statusItems) == 0 {
		return resp, nil
	}
	if len(statusItems) > maxDiffFiles {
		statusItems = statusItems[:maxDiffFiles]
	}

	hasHead := gitHasHead(gitCtx, ws)
	numstats := make(map[string]gitNumstat)
	if hasHead {
		if out, _, nerr := runGitCommand(gitCtx, ws, true, maxGitMetaBytes, "diff", "--numstat", "-z", "HEAD"); nerr == nil {
			numstats = parseGitNumstatZ(out)
		}
	} else {
		if out, _, nerr := runGitCommand(gitCtx, ws, true, maxGitMetaBytes, "diff", "--cached", "--numstat", "-z"); nerr == nil {
			for k, v := range parseGitNumstatZ(out) {
				numstats[k] = v
			}
		}
		if out, _, nerr := runGitCommand(gitCtx, ws, true, maxGitMetaBytes, "diff", "--numstat", "-z"); nerr == nil {
			for k, v := range parseGitNumstatZ(out) {
				cur := numstats[k]
				cur.Insertions += v.Insertions
				cur.Deletions += v.Deletions
				cur.Binary = cur.Binary || v.Binary
				numstats[k] = cur
			}
		}
	}

	for _, item := range statusItems {
		fileEntry := IDEDiffFile{
			Path:   item.Path,
			Status: item.Status,
			Staged: item.Staged,
		}
		if item.Status == "untracked" {
			diffText, ins, bin := buildUntrackedFileDiff(ws, item.Path)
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
					args := []string{"diff", "--no-color", "--no-ext-diff", "HEAD", "--"}
					if item.OrigPath != "" {
						args = append(args, item.OrigPath, item.Path)
					} else {
						args = append(args, item.Path)
					}
					diffOut, truncated, diffErr = runGitCommand(gitCtx, ws, true, maxDiffFileBytes, args...)
				} else {
					diffOut, truncated, diffErr = runGitCommand(gitCtx, ws, true, maxDiffFileBytes, "diff", "--cached", "--no-color", "--no-ext-diff", "--", item.Path)
					if diffErr == nil && len(diffOut) == 0 {
						diffOut, truncated, diffErr = runGitCommand(gitCtx, ws, true, maxDiffFileBytes, "diff", "--no-color", "--no-ext-diff", "--", item.Path)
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

func (s *Service) revertProjectGitFile(ctx context.Context, req IDEDiffRevertRequest) (IDEDiffRevertResponse, error) {
	if strings.TrimSpace(req.Project) == "" {
		return IDEDiffRevertResponse{}, httpError{status: http.StatusBadRequest, code: "project_required", message: "请指定项目路径"}
	}
	ws, _, err := s.resolveAuthorizedProject(req.Project)
	if err != nil {
		return IDEDiffRevertResponse{}, err
	}
	cleanRel, absPath, err := validateProjectRelPath(ws, req.Path)
	if err != nil {
		return IDEDiffRevertResponse{}, err
	}

	gitCtx, cancel := context.WithTimeout(ctx, gitCommandTimeout)
	defer cancel()

	if !gitIsWorkTree(gitCtx, ws) {
		return IDEDiffRevertResponse{}, httpError{status: http.StatusBadRequest, code: "not_git_repo", message: "当前项目不是 Git 仓库"}
	}

	statusOut, _, err := runGitCommand(gitCtx, ws, true, maxGitMetaBytes, "status", "--porcelain=v1", "-uall", "-z", "--", cleanRel)
	if err != nil {
		return IDEDiffRevertResponse{}, httpError{status: http.StatusInternalServerError, message: "查询文件 Git 状态失败"}
	}
	items := parseGitStatusPorcelainZ(statusOut)
	var matched *gitStatusItem
	for i := range items {
		if items[i].Path == cleanRel {
			matched = &items[i]
			break
		}
	}
	if matched == nil {
		return IDEDiffRevertResponse{}, httpError{status: http.StatusNotFound, code: "file_not_dirty", message: "该文件没有待撤销的改动"}
	}

	if matched.Status == "untracked" {
		info, lerr := os.Lstat(absPath)
		if lerr != nil {
			if errors.Is(lerr, os.ErrNotExist) {
				return IDEDiffRevertResponse{OK: true, Path: cleanRel}, nil
			}
			return IDEDiffRevertResponse{}, httpError{status: http.StatusInternalServerError, message: "无法检查待删除文件"}
		}
		if info.IsDir() {
			return IDEDiffRevertResponse{}, httpError{status: http.StatusBadRequest, code: "invalid_diff_path", message: "不支持直接撤销整个目录"}
		}
		if rmErr := os.Remove(absPath); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
			return IDEDiffRevertResponse{}, httpError{status: http.StatusInternalServerError, message: "删除未跟踪文件失败"}
		}
		return IDEDiffRevertResponse{OK: true, Path: cleanRel}, nil
	}

	hasHead := gitHasHead(gitCtx, ws)
	existsInHead := false
	if hasHead {
		_, _, catErr := runGitCommand(gitCtx, ws, true, 1024, "cat-file", "-e", "HEAD:"+cleanRel)
		existsInHead = catErr == nil
	}

	if existsInHead {
		if _, _, restoreErr := runGitCommand(gitCtx, ws, false, 4096, "restore", "--staged", "--worktree", "--", cleanRel); restoreErr != nil {
			// Fallback for older Git versions lacking `git restore`.
			_, _, _ = runGitCommand(gitCtx, ws, false, 4096, "reset", "-q", "HEAD", "--", cleanRel)
			if _, _, coErr := runGitCommand(gitCtx, ws, false, 4096, "checkout", "HEAD", "--", cleanRel); coErr != nil {
				return IDEDiffRevertResponse{}, httpError{status: http.StatusInternalServerError, message: "撤销文件改动失败"}
			}
		}
		return IDEDiffRevertResponse{OK: true, Path: cleanRel}, nil
	}

	// File does not exist in HEAD (e.g. newly staged file or renamed destination).
	if _, _, rmIdxErr := runGitCommand(gitCtx, ws, false, 4096, "rm", "--cached", "-f", "--", cleanRel); rmIdxErr != nil {
		if _, _, resetErr := runGitCommand(gitCtx, ws, false, 4096, "reset", "-q", "--", cleanRel); resetErr != nil {
			return IDEDiffRevertResponse{}, httpError{status: http.StatusInternalServerError, message: "取消暂存文件失败"}
		}
	}
	if info, lerr := os.Lstat(absPath); lerr == nil && !info.IsDir() {
		if rmErr := os.Remove(absPath); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
			return IDEDiffRevertResponse{}, httpError{status: http.StatusInternalServerError, message: "清理新增文件失败"}
		}
	}
	if matched.OrigPath != "" && hasHead {
		if cleanOrig, _, origErr := validateProjectRelPath(ws, matched.OrigPath); origErr == nil {
			_, _, _ = runGitCommand(gitCtx, ws, false, 4096, "restore", "--staged", "--worktree", "--", cleanOrig)
		}
	}
	return IDEDiffRevertResponse{OK: true, Path: cleanRel}, nil
}

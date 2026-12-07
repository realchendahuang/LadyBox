package ide

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"
	"unicode"
)

const (
	attachmentDirName      = ".ladybox-tmp"
	maxAttachmentBytes     = 20 << 20 // 20 MiB decoded binary cap
	maxAttachmentBodyBytes = 29 << 20 // base64 overhead (~26.7 MiB) + JSON envelope
	maxSanitizedNameBytes  = 96
)

func extensionForMimeType(mimeType string) string {
	ct := strings.ToLower(strings.TrimSpace(mimeType))
	if idx := strings.IndexByte(ct, ';'); idx >= 0 {
		ct = strings.TrimSpace(ct[:idx])
	}
	switch ct {
	case "image/png":
		return ".png"
	case "image/jpeg", "image/jpg":
		return ".jpg"
	case "image/webp":
		return ".webp"
	case "image/gif":
		return ".gif"
	case "image/svg+xml":
		return ".svg"
	case "image/bmp":
		return ".bmp"
	case "application/pdf":
		return ".pdf"
	case "application/json":
		return ".json"
	case "text/markdown":
		return ".md"
	case "text/plain":
		return ".txt"
	case "text/csv":
		return ".csv"
	default:
		return ""
	}
}

func sanitizeAttachmentFilename(rawName, mimeType string) string {
	normalized := strings.ReplaceAll(strings.TrimSpace(rawName), "\\", "/")
	// Strip control characters before extracting basename so NUL/CR/LF cannot smuggle segments.
	var noCtrl strings.Builder
	noCtrl.Grow(len(normalized))
	for _, r := range normalized {
		if r == 0 || unicode.IsControl(r) {
			continue
		}
		noCtrl.WriteRune(r)
	}
	cleaned := strings.TrimRight(noCtrl.String(), "/")
	base := path.Base(cleaned)
	if base == "." || base == ".." || base == "/" {
		base = ""
	}

	var b strings.Builder
	b.Grow(len(base))
	lastUnderscore := false
	for _, r := range base {
		switch {
		case r == '/' || r == '\\' || r == ':' || r == '*' || r == '?' || r == '"' || r == '<' || r == '>' || r == '|' || unicode.IsSpace(r):
			if !lastUnderscore && b.Len() > 0 {
				b.WriteByte('_')
				lastUnderscore = true
			}
		default:
			b.WriteRune(r)
			lastUnderscore = false
		}
	}

	out := strings.Trim(b.String(), "._ ")
	// Collapse any residual ".." sequences inside filename for defense in depth.
	for strings.Contains(out, "..") {
		out = strings.ReplaceAll(out, "..", ".")
	}
	out = strings.Trim(out, "._ ")

	ext := path.Ext(out)
	if len(ext) > 16 || strings.ContainsAny(ext, "/\\ ") {
		ext = ""
	}
	if ext == "" {
		ext = extensionForMimeType(mimeType)
		if out != "" && ext != "" {
			out += ext
		}
	}
	if out == "" {
		out = "attachment" + extensionForMimeType(mimeType)
	}

	if len(out) > maxSanitizedNameBytes {
		stem := strings.TrimSuffix(out, ext)
		maxStem := maxSanitizedNameBytes - len(ext)
		if maxStem < 1 {
			maxStem = 1
		}
		for len(stem) > maxStem {
			runes := []rune(stem)
			stem = string(runes[:len(runes)-1])
		}
		stem = strings.Trim(stem, "._ ")
		if stem == "" {
			stem = "file"
		}
		out = stem + ext
	}
	return out
}

func decodeAttachmentBase64(raw string) ([]byte, error) {
	encoded := strings.TrimSpace(raw)
	if encoded == "" {
		return nil, httpError{status: http.StatusBadRequest, code: "empty_attachment", message: "附件内容不能为空"}
	}
	if strings.HasPrefix(encoded, "data:") {
		if comma := strings.IndexByte(encoded, ','); comma >= 0 {
			encoded = strings.TrimSpace(encoded[comma+1:])
		}
	}
	// Strip ASCII whitespace/newlines if callers wrap base64 lines.
	if strings.ContainsAny(encoded, "\r\n \t") {
		encoded = strings.Map(func(r rune) rune {
			if r == '\r' || r == '\n' || r == ' ' || r == '\t' {
				return -1
			}
			return r
		}, encoded)
	}
	if encoded == "" {
		return nil, httpError{status: http.StatusBadRequest, code: "empty_attachment", message: "附件内容不能为空"}
	}
	if base64.StdEncoding.DecodedLen(len(encoded)) > maxAttachmentBytes+3 {
		return nil, httpError{status: http.StatusRequestEntityTooLarge, code: "attachment_too_large", message: "附件大小不能超过 20 MB"}
	}
	decoded, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		decoded, err = base64.RawStdEncoding.DecodeString(encoded)
		if err != nil {
			return nil, httpError{status: http.StatusBadRequest, code: "invalid_base64", message: "附件编码格式无效"}
		}
	}
	if len(decoded) == 0 {
		return nil, httpError{status: http.StatusBadRequest, code: "empty_attachment", message: "附件内容不能为空"}
	}
	if len(decoded) > maxAttachmentBytes {
		return nil, httpError{status: http.StatusRequestEntityTooLarge, code: "attachment_too_large", message: "附件大小不能超过 20 MB"}
	}
	return decoded, nil
}

func ensureLadyboxTmpGitExcluded(ws string) error {
	gitPath := filepath.Join(ws, ".git")
	gitInfo, err := os.Lstat(gitPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	// Only update .git/info/exclude when .git is a real directory (not a symlink or file).
	if gitInfo.Mode()&os.ModeSymlink != 0 || !gitInfo.IsDir() {
		return nil
	}

	infoDir := filepath.Join(gitPath, "info")
	if st, lerr := os.Lstat(infoDir); lerr == nil {
		if st.Mode()&os.ModeSymlink != 0 || !st.IsDir() {
			return nil
		}
	} else if errors.Is(lerr, os.ErrNotExist) {
		if mkErr := os.MkdirAll(infoDir, 0o755); mkErr != nil {
			return mkErr
		}
	} else {
		return lerr
	}

	excludePath := filepath.Join(infoDir, "exclude")
	if st, lerr := os.Lstat(excludePath); lerr == nil {
		if st.Mode()&os.ModeSymlink != 0 || st.IsDir() {
			return nil
		}
	}

	existing, readErr := os.ReadFile(excludePath)
	if readErr != nil && !errors.Is(readErr, os.ErrNotExist) {
		return readErr
	}
	for _, line := range strings.Split(string(existing), "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == ".ladybox-tmp/" || trimmed == ".ladybox-tmp" || trimmed == "/.ladybox-tmp/" || trimmed == "/.ladybox-tmp" {
			return nil
		}
	}

	var buf bytes.Buffer
	buf.Write(existing)
	if len(existing) > 0 && existing[len(existing)-1] != '\n' {
		buf.WriteByte('\n')
	}
	buf.WriteString(".ladybox-tmp/\n")

	tmpFile, err := os.CreateTemp(infoDir, ".exclude-*")
	if err != nil {
		return err
	}
	tmpName := tmpFile.Name()
	cleanup := func() {
		_ = tmpFile.Close()
		_ = os.Remove(tmpName)
	}
	if _, err := tmpFile.Write(buf.Bytes()); err != nil {
		cleanup()
		return err
	}
	if err := tmpFile.Chmod(0o644); err != nil {
		cleanup()
		return err
	}
	if err := tmpFile.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, excludePath); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
}

func shortRandomHex() string {
	var b [4]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "0000"
	}
	return hex.EncodeToString(b[:])
}

func (s *Service) saveProjectAttachment(req IDEAttachmentRequest) (IDEAttachmentResponse, error) {
	if strings.TrimSpace(req.Project) == "" {
		return IDEAttachmentResponse{}, httpError{status: http.StatusBadRequest, code: "project_required", message: "请指定项目路径"}
	}
	ws, guestFolder, err := s.resolveAuthorizedProject(req.Project)
	if err != nil {
		return IDEAttachmentResponse{}, err
	}
	wsInfo, err := os.Stat(ws)
	if err != nil || !wsInfo.IsDir() {
		return IDEAttachmentResponse{}, httpError{status: http.StatusBadRequest, message: "项目目录不存在或不可访问"}
	}

	decoded, err := decodeAttachmentBase64(req.DataBase64)
	if err != nil {
		return IDEAttachmentResponse{}, err
	}

	sanitized := sanitizeAttachmentFilename(req.Name, req.MimeType)
	tmpDir := filepath.Join(ws, attachmentDirName)
	if st, lerr := os.Lstat(tmpDir); lerr == nil {
		if st.Mode()&os.ModeSymlink != 0 || !st.IsDir() {
			return IDEAttachmentResponse{}, httpError{status: http.StatusForbidden, code: "unsafe_attachment_dir", message: "临时附件目录不可用"}
		}
	} else if errors.Is(lerr, os.ErrNotExist) {
		if mkErr := os.MkdirAll(tmpDir, 0o755); mkErr != nil {
			return IDEAttachmentResponse{}, httpError{status: http.StatusInternalServerError, message: "创建临时附件目录失败"}
		}
	} else {
		return IDEAttachmentResponse{}, httpError{status: http.StatusInternalServerError, message: "无法访问临时附件目录"}
	}

	ts := s.now().UTC().Format("20060102-150405")
	var (
		fileName string
		hostPath string
		file     *os.File
	)
	for attempt := 0; attempt < 8; attempt++ {
		if attempt == 0 {
			fileName = fmt.Sprintf("%s-%s", ts, sanitized)
		} else {
			fileName = fmt.Sprintf("%s-%s-%s", ts, shortRandomHex(), sanitized)
		}
		candidate := filepath.Join(tmpDir, fileName)
		relCheck, relErr := filepath.Rel(tmpDir, candidate)
		if relErr != nil || relCheck != fileName || strings.Contains(relCheck, string(filepath.Separator)) || strings.Contains(relCheck, "..") {
			return IDEAttachmentResponse{}, httpError{status: http.StatusBadRequest, code: "invalid_attachment_name", message: "附件文件名无效"}
		}
		f, openErr := os.OpenFile(candidate, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
		if openErr == nil {
			hostPath = candidate
			file = f
			break
		}
		if !errors.Is(openErr, os.ErrExist) {
			return IDEAttachmentResponse{}, httpError{status: http.StatusInternalServerError, message: "写入附件文件失败"}
		}
	}
	if file == nil {
		return IDEAttachmentResponse{}, httpError{status: http.StatusInternalServerError, message: "无法分配唯一的附件文件名"}
	}
	if _, writeErr := file.Write(decoded); writeErr != nil {
		_ = file.Close()
		_ = os.Remove(hostPath)
		return IDEAttachmentResponse{}, httpError{status: http.StatusInternalServerError, message: "写入附件文件失败"}
	}
	if closeErr := file.Close(); closeErr != nil {
		_ = os.Remove(hostPath)
		return IDEAttachmentResponse{}, httpError{status: http.StatusInternalServerError, message: "保存附件文件失败"}
	}

	// Best-effort auto-exclude .ladybox-tmp/ from local git status without touching tracked .gitignore.
	_ = ensureLadyboxTmpGitExcluded(ws)

	relPath := path.Join(attachmentDirName, fileName)
	guestPath := strings.TrimRight(guestFolder, "/") + "/" + relPath
	return IDEAttachmentResponse{
		OK:           true,
		HostPath:     hostPath,
		GuestPath:    guestPath,
		RelativePath: relPath,
		SizeBytes:    int64(len(decoded)),
	}, nil
}

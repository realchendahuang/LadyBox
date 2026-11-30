package cage

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/sylvinus/agent-vm/internal/diagnostics"
	"github.com/sylvinus/agent-vm/internal/host"
)

// ErrCorruptJSON marks a JSON configuration or runtime state file as 0-byte,
// whitespace-only, truncated, or syntactically invalid JSON.
var ErrCorruptJSON = errors.New("corrupt json")

type corruptJSONError struct {
	msg   string
	cause error
}

func (e *corruptJSONError) Error() string { return e.msg }

func (e *corruptJSONError) Unwrap() []error {
	if e.cause == nil || errors.Is(e.cause, ErrCorruptJSON) {
		return []error{ErrCorruptJSON}
	}
	return []error{ErrCorruptJSON, e.cause}
}

// IsEmptyJSON reports whether raw contains zero non-whitespace bytes.
func IsEmptyJSON(raw []byte) bool {
	return len(bytes.TrimSpace(raw)) == 0
}

// IsCorruptJSON reports whether err represents a 0-byte, truncated, or
// syntactically malformed JSON payload (as opposed to missing-file, I/O,
// permission, or valid-JSON schema/type errors).
func IsCorruptJSON(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, ErrCorruptJSON) || errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
		return true
	}
	var syntaxErr *json.SyntaxError
	return errors.As(err, &syntaxErr)
}

var quarantineJSONMu sync.Mutex

// QuarantineCorruptJSON atomically renames a corrupt or 0-byte regular JSON
// file at path to "<path>.corrupt.<timestamp>" so forensic evidence is
// preserved without blocking startup or silently overwriting user files, and
// records a warning log. Missing paths return ("", nil). Directories and
// symbolic links are never renamed.
func QuarantineCorruptJSON(path string) (string, error) {
	return QuarantineCorruptJSONFile(path, nil)
}

// QuarantineCorruptJSONFile atomically quarantines path like QuarantineCorruptJSON,
// additionally verifying os.SameFile(expected, current) under a package mutex when
// expected is non-nil so a concurrent goroutine that already replaced path with a
// fresh valid file is never clobbered. Missing or already-replaced files return ("", nil).
func QuarantineCorruptJSONFile(path string, expected os.FileInfo) (string, error) {
	if path == "" {
		return "", nil
	}
	quarantineJSONMu.Lock()
	defer quarantineJSONMu.Unlock()

	st, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if st.Mode()&os.ModeSymlink != 0 {
		return "", fmt.Errorf("refusing to quarantine symbolic link %s", filepath.Base(path))
	}
	if st.IsDir() {
		return "", fmt.Errorf("refusing to quarantine directory %s", filepath.Base(path))
	}
	if !st.Mode().IsRegular() {
		return "", fmt.Errorf("refusing to quarantine non-regular file %s", filepath.Base(path))
	}
	if expected != nil && !os.SameFile(expected, st) {
		return "", nil
	}
	ts := time.Now().UTC().Format("20060102T150405.000000000Z")
	base := path + ".corrupt." + ts
	target := ""
	for i := 0; i <= 100; i++ {
		candidate := base
		if i > 0 {
			candidate = fmt.Sprintf("%s.%d", base, i)
		}
		if _, statErr := os.Lstat(candidate); errors.Is(statErr, os.ErrNotExist) {
			target = candidate
			break
		}
	}
	if target == "" {
		return "", fmt.Errorf("exhausted corrupt backup names for %s", filepath.Base(path))
	}
	if err := os.Rename(path, target); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", nil
		}
		return "", err
	}
	_ = host.ProtectFile(target)
	diagnostics.Log("warn", "config-recovery", fmt.Sprintf("quarantined corrupt json %s -> %s", filepath.Base(path), filepath.Base(target)))
	return target, nil
}

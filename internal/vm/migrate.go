package vm

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"syscall"

	continuityfs "github.com/containerd/continuity/fs"
	"github.com/sylvinus/agent-vm/internal/vzengine"
)

// OldVM is a VM left in another state directory.
type OldVM struct {
	Name    string
	Running bool
}

// FindOld lists VMs named prefix* in old that contain a vz.json or legacy lima.yaml.
func FindOld(old, prefix string) ([]OldVM, error) {
	ents, err := os.ReadDir(old)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []OldVM
	for _, e := range ents {
		if !e.IsDir() || !strings.HasPrefix(e.Name(), prefix) {
			continue
		}
		dir := filepath.Join(old, e.Name())
		_, errVZ := os.Stat(filepath.Join(dir, vzengine.ConfigFile))
		_, errLima := os.Stat(filepath.Join(dir, vzengine.LegacyLimaYAML))
		if errVZ != nil && errLima != nil {
			continue
		}
		pid, _ := vzengine.ReadPIDFile(filepath.Join(dir, vzengine.HostAgentPID))
		out = append(out, OldVM{Name: e.Name(), Running: pid != 0})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out, nil
}

// MoveOld stops and migrates VM name from old to now under new name to.
func MoveOld(ctx context.Context, old, now, name, to string) error {
	src, dst := filepath.Join(old, name), filepath.Join(now, to)
	if sock := filepath.Join(dst, vzengine.LongestSock); len(sock) >= vzengine.UnixPathMax {
		return fmt.Errorf("its name is too long for %s: sockets there would need %d characters, more than %d", now, len(sock), vzengine.UnixPathMax-1)
	}
	if _, err := os.Lstat(dst); err == nil {
		return fmt.Errorf("%s already exists", dst)
	}
	eng := vzengine.NewEngine(old, old)
	if st, err := eng.Get(ctx, name); err == nil && st.Status == "Running" {
		if err := eng.Stop(ctx, name); err != nil {
			return fmt.Errorf("could not stop it: %w", err)
		}
	}
	if err := os.MkdirAll(now, 0o700); err != nil {
		return err
	}
	if err := os.Rename(src, dst); err != nil {
		var le *os.LinkError
		if !errors.As(err, &le) || !errors.Is(le.Err, syscall.EXDEV) {
			return err
		}
		if err := copyTree(src, dst); err != nil {
			_ = os.RemoveAll(dst)
			return err
		}
		if err := os.RemoveAll(src); err != nil {
			return fmt.Errorf("copied to %s, but %s could not be removed (%w)", dst, src, err)
		}
	}
	return tidyMoved(dst)
}

func tidyMoved(dir string) error {
	return filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil || p == dir {
			return err
		}
		base := d.Name()
		skip := slices.Contains(vzengine.SkipOnClone, base) || strings.HasSuffix(base, ".tmp") || strings.HasSuffix(base, ".pid")
		switch {
		case skip:
			if err := os.RemoveAll(p); err != nil {
				return err
			}
			if d.IsDir() {
				return fs.SkipDir
			}
		case slices.Contains(vzengine.NullifyOnClone, base):
			info, err := os.Lstat(p)
			if err != nil {
				return err
			}
			if info.Mode()&fs.ModeSymlink != 0 || !info.Mode().IsRegular() {
				return fmt.Errorf("refusing to nullify non-regular file or symlink %s", base)
			}
			if err := os.Remove(p); err != nil {
				return err
			}
			f, err := os.OpenFile(p, os.O_WRONLY|os.O_CREATE|os.O_EXCL, info.Mode().Perm())
			if err != nil {
				return err
			}
			return f.Close()
		}
		return nil
	})
}

func copyTree(src, dst string) error {
	return filepath.WalkDir(src, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(src, p)
		if err != nil {
			return err
		}
		t := filepath.Join(dst, rel)
		switch {
		case d.IsDir():
			return os.MkdirAll(t, d.Type().Perm()|0o700)
		case d.Type()&fs.ModeSymlink != 0:
			l, err := os.Readlink(p)
			if err != nil {
				return err
			}
			if filepath.IsAbs(l) || !filepath.IsLocal(filepath.Clean(filepath.Join(filepath.Dir(rel), l))) {
				return fmt.Errorf("refusing symlink pointing outside migrated VM tree: %s", rel)
			}
			return os.Symlink(l, t)
		case d.Type().IsRegular():
			return continuityfs.CopyFile(t, p)
		}
		return nil
	})
}

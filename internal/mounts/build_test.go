package mounts

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestBuild(t *testing.T) {
	for _, writable := range []bool{true, false} {
		for _, cache := range []string{"", "1"} {
			gs := newSandbox(t)
			os.WriteFile(filepath.Join(gs.state, "volumes"), []byte(strings.Join([]string{
				gs.root + "/data/a:/mnt/a:rw",
				gs.root + "/data/b",
				gs.root + "/data/file.txt:/etc/f.txt",
				gs.root + "/data/file.txt:/etc/g.txt:rw",
				gs.root + "/data/a:sub/inside:ro",
			}, "\n")+"\n"), 0o644)
			t.Setenv("AGENT_VM_SSHFS_CACHE", cache)
			var warn bytes.Buffer
			mounts, files := Build(Shares{
				VM: "t-00000000", Dir: gs.proj, Writable: writable, Names: []string{".git", ".hg"},
				Entries: Entries(filepath.Join(gs.state, "volumes"), gs.proj, gs.home, gs.refs(), &warn), StateDir: gs.state, Warn: &warn,
			})
			var hasProj, hasMntA, hasInside bool
			for _, m := range mounts {
				if m.Location == gs.proj && m.Writable == writable {
					hasProj = true
				}
				if m.MountPoint == "/mnt/a" && m.Writable == writable {
					hasMntA = true
				}
				if strings.HasSuffix(m.MountPoint, "/home/proj/sub/inside") && !m.Writable {
					hasInside = true
				}
			}
			if !hasProj || !hasMntA || !hasInside {
				b, _ := json.Marshal(mounts)
				t.Errorf("writable %v cache %q: unexpected mounts %s", writable, cache, b)
			}
			if len(files) != 1 {
				t.Errorf("expected 1 staged file, got %d", len(files))
			}
			if warn.Len() == 0 {
				t.Errorf("expected warning for sub/inside volume mount")
			}
			if fi, err := os.Stat(gs.state + "/file-mounts/t-00000000/0/file.txt"); err != nil || !fi.Mode().IsRegular() {
				t.Error("the file was not staged")
			}
		}
	}
}

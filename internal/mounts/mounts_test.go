package mounts

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/paths"
)

// sandbox: a home with a project in it, and folders around.
type sandbox struct {
	root, home, proj, state string
}

func newSandbox(t *testing.T) sandbox {
	t.Helper()
	root, _ := filepath.EvalSymlinks(t.TempDir())
	// Host-spelled, as the callers pass their folders: mixed separators
	// never compare on Windows.
	root = paths.Host(root)
	s := sandbox{root: root, home: root + "/home", proj: root + "/home/proj"}
	s.state = s.home + "/.agent-vm"
	for _, d := range []string{s.proj + "/sub", s.state, root + "/data/a", root + "/data/b", root + "/bare.git/objects", root + "/bare.git/refs", root + "/repo/.git/hooks", s.home + "/.lima"} {
		os.MkdirAll(d, 0o755)
	}
	os.WriteFile(root+"/bare.git/HEAD", []byte("ref: refs/heads/main\n"), 0o644)
	os.WriteFile(root+"/data/file.txt", []byte("x"), 0o644)
	os.Symlink(root+"/data/a", root+"/alink")
	return s
}

func (s sandbox) refs() []Ref {
	return Refs(s.home, s.root+"/self", s.state, s.home+"/.lima")
}

func TestEntries(t *testing.T) {
	s := newSandbox(t)
	lines := []string{
		"# a comment",
		"",
		"   " + s.root + "/data/a   ",
		s.root + "/data/a:/mnt/a:rw",
		s.root + "/data/b:/mnt/b:ro # trailing",
		s.root + "/data/b:/mnt/a:rw",
		s.root + "/data/a:/mnt/x/../y/:rw",
		s.root + "/data/file.txt:/etc/f",
		s.root + "/missing:/mnt/m",
		"~/proj:/mnt/p",
		s.home + ":/mnt/h",
		s.state + ":/mnt/s",
		s.root + "/bare.git:/mnt/bare:rw",
		s.root + "/bare.git:/mnt/bare2:ro",
		s.root + "/repo/.git/hooks:/mnt/hooks:rw",
		s.root + "/data/a:" + filepath.Dir(s.proj) + ":ro",
		s.root + "/data/a:" + s.proj + "/inside:ro",
		s.root + "/data/a:rel/dir:ro",
		s.root + "/data/a:/mnt/f1:rw:" + s.proj,
		s.root + "/data/b:/mnt/f2:rw:/other/*",
		s.root + "/data/b:/mnt/f3:rw:~/pr*",
		s.root + "/data/b:/mnt/f4:rw:relative/p",
		s.root + "/data/b:/mnt/f5:rw:",
		s.root + "/data/b:/mnt/f6:/p",
		s.root + "/data/b:/mnt/f7:rw:/p:x",
		s.root + "/data/a:/mnt/q\"uote",
		s.root + "/data/a:/mnt/tab\there",
		"crlf:" + s.root + "/data/b:/mnt/crlf\r",
		s.root + "/alink:/mnt/alink:rw",
	}
	content := strings.Join(lines, "\n") + "\n"
	os.WriteFile(filepath.Join(s.state, "volumes"), []byte(content), 0o644)

	var warn bytes.Buffer
	got := Entries(filepath.Join(s.state, "volumes"), s.proj, s.home, s.refs(), &warn)
	byDst := map[string]Entry{}
	for _, e := range got {
		byDst[e.Dst] = e
	}
	for _, expectedDst := range []string{"/mnt/a", "/mnt/b", "/mnt/y", "/etc/f", "/mnt/f1", "/mnt/f3", "/mnt/alink"} {
		if _, ok := byDst[expectedDst]; !ok {
			t.Errorf("missing expected dst %q in %+v", expectedDst, got)
		}
	}
	if byDst["/mnt/b"].Mode != "ro" || byDst["/mnt/a"].Mode != "rw" {
		t.Errorf("unexpected modes: %+v", byDst)
	}
	for _, forbiddenDst := range []string{"/mnt/m", "/mnt/h", "/mnt/s", "/mnt/bare", "/mnt/hooks", "/mnt/f2"} {
		if _, ok := byDst[forbiddenDst]; ok {
			t.Errorf("unsafe/filtered dst %q was admitted", forbiddenDst)
		}
	}
	if warn.Len() == 0 {
		t.Error("expected warnings for invalid/unsafe volume entries")
	}
}

func TestMatches(t *testing.T) {
	s := newSandbox(t)
	cases := []struct {
		filter string
		want   bool
		warned bool
	}{
		{s.proj, true, false},
		{s.proj + "/", true, false},
		{s.home + "/*", true, false},
		{"~/proj", true, false},
		{"~", false, false},
		{"~/p?oj", true, false},
		{"~/[pq]roj", true, false},
		{"~/[!p]roj", false, false},
		{"/*", true, false},
		{"/", false, false},
		{"relative", false, true},
		{"~other/proj", false, true},
		{s.home + "/*/sub", false, false},
		{"~/pro[", false, false},
		{`~/pro\j`, true, false},
	}
	for _, c := range cases {
		var warn bytes.Buffer
		got := Matches(c.filter, s.proj, s.home, &warn)
		if got != c.want || (warn.Len() > 0) != c.warned {
			t.Errorf("Matches(%q) = %v (%q), want %v (warned=%v)", c.filter, got, warn.String(), c.want, c.warned)
		}
	}
}

func TestUnsafeProject(t *testing.T) {
	s := newSandbox(t)
	safe := map[string]bool{s.proj: true, s.root + "/repo": true, s.root + "/alink": true}
	for _, d := range []string{s.proj, s.home, s.root, s.state, s.state + "/x", s.root + "/self", s.root + "/self/lib", s.home + "/.lima",
		s.root + "/bare.git", s.root + "/bare.git/objects", s.root + "/repo/.git", s.root + "/repo/.GIT", s.root + "/repo/.git/hooks", s.root + "/repo", s.root + "/alink"} {
		os.MkdirAll(d, 0o755)
		why, bad := UnsafeProject(d, s.refs())
		wantBad := !safe[d]
		if bad != wantBad || (bad && why == "") {
			t.Errorf("UnsafeProject(%q) = %q %v, want bad=%v", d, why, bad, wantBad)
		}
	}
}

func TestProjectMountpoint(t *testing.T) {
	for _, c := range []struct {
		rel, src string
		ok       bool
	}{
		{"sub/new", "dir", true},
		{"deep/a/b", "dir", true},
		{"f.txt", "file", true},
		{"../out", "dir", false},
		{".", "dir", false},
		{"link/x", "dir", false},
		{"sub", "file", false},
		{"plainfile", "dir", false},
		{"./sub/./x/", "dir", true},
	} {
		gs := newSandbox(t)
		os.Symlink(gs.root+"/data/a", gs.proj+"/link")
		os.WriteFile(gs.proj+"/plainfile", nil, 0o644)
		src := gs.root + "/data/a"
		if c.src == "file" {
			src = gs.root + "/data/file.txt"
		}
		var warn bytes.Buffer
		p, ok := ProjectMountpoint(gs.proj, c.rel, src, &warn)
		if ok != c.ok || (ok && !strings.HasPrefix(p, gs.proj+"/")) {
			t.Errorf("ProjectMountpoint(%q, %s) = %q %v (warn=%q), want ok=%v", c.rel, c.src, p, ok, warn.String(), c.ok)
		}
		if _, err := os.Stat(gs.root + "/data/a/x"); err == nil {
			t.Errorf("%q made something through the link", c.rel)
		}
	}
}

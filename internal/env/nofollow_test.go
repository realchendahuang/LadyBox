//go:build !windows

package env

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func code(err error) int {
	switch {
	case err == nil:
		return 0
	case errors.Is(err, ErrNoFile):
		return 1
	case errors.Is(err, ErrUnsafe):
		return 3
	}
	return 2
}

// layout makes a project with every kind of thing NoFollow meets, and a
// secret outside it.
func layout(t *testing.T) (top, secret string) {
	t.Helper()
	root := t.TempDir()
	top = filepath.Join(root, "proj")
	secret = filepath.Join(root, "secret")
	must := func(err error) {
		if err != nil {
			t.Fatal(err)
		}
	}
	must(os.MkdirAll(filepath.Join(top, "d/e"), 0o755))
	must(os.WriteFile(secret, []byte("SECRET\n"), 0o600))
	must(os.MkdirAll(filepath.Join(root, "outdir"), 0o755))
	must(os.WriteFile(filepath.Join(top, "plain"), []byte("A=1\n"), 0o644))
	must(os.WriteFile(filepath.Join(top, "d/e/f"), []byte("deep\n"), 0o644))
	must(os.Symlink(secret, filepath.Join(top, "link")))
	must(os.Symlink(filepath.Join(root, "outdir"), filepath.Join(top, "dirlink")))
	must(os.Symlink("plain", filepath.Join(top, "innerlink")))
	must(syscall.Mkfifo(filepath.Join(top, "fifo"), 0o644))
	return top, secret
}

var rels = []string{"plain", "d/e/f", "missing", "new/dir/file", "link", "dirlink/x", "innerlink", "fifo", "d", "d/e", "../secret", "", "./plain", "d//e/./f"}

func TestNoFollow(t *testing.T) {
	safeOps := map[string]bool{"read": true, "write": true, "mkdir": true, "touch": true}
	_ = safeOps
	for _, op := range []string{"read", "write", "mkdir", "touch"} {
		for _, rel := range rels {
			gtop, gsecret := layout(t)
			var got []byte
			var err error
			switch op {
			case "read":
				got, err = ReadIn(gtop, rel)
			case "write":
				err = WriteIn(gtop, rel, []byte("NEW\n"))
			case "mkdir":
				err = MkdirIn(gtop, rel)
			case "touch":
				err = TouchIn(gtop, rel)
			}
			switch rel {
			case "dirlink/x", "../secret", "":
				if !errors.Is(err, ErrUnsafe) {
					t.Errorf("%s %q: err = %v, want ErrUnsafe", op, rel, err)
				}
			case "link", "innerlink", "fifo":
				if op == "write" {
					if err != nil {
						t.Errorf("write %q: %v", rel, err)
					}
				} else if !errors.Is(err, ErrUnsafe) {
					t.Errorf("%s %q: err = %v, want ErrUnsafe", op, rel, err)
				}
			case "plain":
				if op == "mkdir" {
					if err == nil {
						t.Errorf("mkdir plain succeeded")
					}
				} else if err != nil {
					t.Errorf("%s plain: %v", op, err)
				}
				if op == "read" && string(got) != "A=1\n" {
					t.Errorf("read plain: %q", got)
				}
			case "missing", "new/dir/file":
				if op == "read" && !errors.Is(err, ErrNoFile) {
					t.Errorf("read %q: %v", rel, err)
				} else if op != "read" && err != nil {
					t.Errorf("%s %q: %v", op, rel, err)
				}
			}
			if b, _ := os.ReadFile(gsecret); string(b) != "SECRET\n" {
				t.Errorf("%s %q changed the secret outside the project", op, rel)
			}
			if _, err := os.Stat(filepath.Join(filepath.Dir(gtop), "outdir", "x")); err == nil {
				t.Errorf("%s %q wrote through a linked folder", op, rel)
			}
			if op == "write" && err == nil {
				if b, _ := os.ReadFile(filepath.Join(gtop, rel)); string(b) != "NEW\n" {
					t.Errorf("write %q: %q", rel, b)
				}
				fi, _ := os.Lstat(filepath.Join(gtop, rel))
				if fi.Mode().Perm() != 0o600 || !fi.Mode().IsRegular() {
					t.Errorf("write %q: mode %v", rel, fi.Mode())
				}
			}
		}
	}
}

func TestProjectRel(t *testing.T) {
	root := t.TempDir()
	proj := filepath.Join(root, "proj")
	os.MkdirAll(filepath.Join(proj, "sub"), 0o755)
	os.MkdirAll(filepath.Join(root, "else"), 0o755)
	os.Symlink(proj, filepath.Join(root, "projlink"))
	os.Symlink(filepath.Join(root, "else"), filepath.Join(root, "elselink"))
	os.Symlink(filepath.Join(proj, "sub"), filepath.Join(root, "else", "into"))
	os.Symlink("../proj/sub", filepath.Join(root, "rellink"))
	loop := filepath.Join(root, "loop")
	os.Symlink(loop, loop)
	cases := []struct {
		target, want string
		ok           bool
	}{
		{proj + "/.agent-vm.env", ".agent-vm.env", true},
		{proj + "/sub/x", "sub/x", true},
		{root + "/projlink/x", "x", true},
		{root + "/elselink/x", "", false},
		{root + "/else/into/y", "sub/y", true},
		{root + "/rellink/z", "", false},
		{root + "/proj", "", true},
		{root + "/other/x", "", false},
		{loop + "/x", "", false},
		{"/etc/passwd", "", false},
		{proj + "/../proj/x", "../proj/x", true},
		{root + "/elselink/../proj/x", "x", true},
	}
	for _, c := range cases {
		rel, ok := ProjectRel(proj, c.target)
		if ok != c.ok || (ok && rel != c.want) {
			t.Errorf("ProjectRel(%q) = %q %v, want %q %v", c.target, rel, ok, c.want, c.ok)
		}
	}
}

func TestPayload(t *testing.T) {
	root := t.TempDir()
	proj := filepath.Join(root, "proj")
	os.MkdirAll(proj, 0o755)
	st := filepath.Join(root, "state")
	os.MkdirAll(st, 0o755)
	for i, c := range []struct{ shared, projEnv, projFile, want string }{
		{"A=1\r\nB=2", "", "", "A=1\nB=2\n\n"},
		{"A=1\n", "../outside.env", "P=1\r\n", "A=1\n\nP=1\n"},
		{"", ".agent-vm.env", "P=1\n", ""},
		{"A=1", "", "", "A=1\n\n"},
	} {
		os.Remove(filepath.Join(st, "env"))
		if c.shared != "" {
			os.WriteFile(filepath.Join(st, "env"), []byte(c.shared), 0o600)
		}
		if c.projEnv != "" {
			t.Setenv("AGENT_VM_PROJECT_ENV", c.projEnv)
			os.WriteFile(ProjectPath(proj, c.projEnv), []byte(c.projFile), 0o600)
		} else {
			t.Setenv("AGENT_VM_PROJECT_ENV", "")
		}
		if got := Payload(filepath.Join(st, "env"), proj); got != c.want {
			t.Errorf("case %d: Payload = %q, want %q", i, got, c.want)
		}
	}
}

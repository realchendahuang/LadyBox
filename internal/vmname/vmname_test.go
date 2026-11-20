package vmname

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/paths"
)

var dirs = []string{
	"/home/u/proj",
	"/home/u/proj/",
	"/home/u/My Project.v2",
	"/home/u/café",
	"/home/u/-lead-",
	"/home/u/__",
	"/home/u/a__b",
	"/home/u/" + strings.Repeat("x", 40),
	"/home/u/a-very_long.name-with.many-parts-2026",
	"/",
	"/home/u/x\ty",
}

func TestName(t *testing.T) {
	cases := map[string]string{
		"/home/u/proj":          "proj-",
		"/home/u/My Project.v2": "My-Project-v2-",
		"/home/u/café":          "caf-",
		"/home/u/-lead-":        "lead-",
		"/":                     "project-",
		"/home/u/__":            "project-",
	}
	for dir, prefix := range cases {
		got := Name(dir)
		if !strings.HasPrefix(got, prefix) || len(got) != len(prefix)+8 {
			t.Errorf("Name(%q) = %q, want %q and 8 hex digits", dir, got, prefix)
		}
	}
	if Name("/a/b") == Name("/a/b/") {
		t.Error("the path is hashed as spelled: /a/b and /a/b/ differ")
	}
}

// A name longer than this machine allows is cut in its folder part, the
// hash of the whole path kept; 0.2's name of the same folder is cut alike.
func TestNameFits(t *testing.T) {
	limit := Limit(20)
	dir := "/home/u/" + strings.Repeat("long-folder-", 4)
	n := limit.Name(dir)
	full := strings.TrimSuffix(strings.Repeat("long-folder-", 4), "-")
	// The hash is of the whole path, whatever the cut.
	sum := sha256.Sum256([]byte(paths.Guest(dir)))
	hash := "-" + hex.EncodeToString(sum[:])[:8]
	if n != "long-folder"+hash {
		t.Errorf("Name = %q, want %q", n, "long-folder"+hash)
	}
	if other := limit.Name("/elsewhere/" + strings.Repeat("long-folder-", 4)); other == n {
		t.Error("two folders, one name")
	}
	oldName := OldPrefix + Name(dir)
	if limit.FromOld(oldName) != n {
		t.Errorf("FromOld(%q) = %q, Name %q", oldName, limit.FromOld(oldName), n)
	}
	if s, _ := limit.Scratch(dir); len(s) > 20 || !IsScratch(s) {
		t.Errorf("Scratch = %q", s)
	}
	if Name(dir) != full+hash {
		t.Errorf("cut though it fits: %q", Name(dir))
	}
}

func TestFromOld(t *testing.T) {
	for old, want := range map[string]string{
		"agent-vm-base":               "base",
		"agent-vm-proj-1234abcd":      "proj-1234abcd",
		"agent-vm-base-1234abcd":      "base-1234abcd",
		"agent-vm-p-scratch-0123abcd": "p-scratch-0123abcd",
	} {
		if got := FromOld(old); got != want {
			t.Errorf("FromOld(%q) = %q, want %q", old, got, want)
		}
	}
}

func TestScratch(t *testing.T) {
	for _, dir := range dirs {
		got, err := Scratch(dir)
		if err != nil {
			t.Fatal(err)
		}
		if !IsScratch(got) || len(got) > 76 || !strings.Contains(got, "-scratch-") {
			t.Errorf("Scratch(%q) = %q", dir, got)
		}
	}
}

func TestIsScratch(t *testing.T) {
	for name, want := range map[string]bool{
		"proj-scratch-0123abcd":   true,
		"proj-scratch-0123abc":    false,
		"proj-1234abcd":           false,
		"base":                    false,
		"p/x-scratch-0123abcd":    false,
		"proj-scratch-0123abcd\n": false,
	} {
		if IsScratch(name) != want {
			t.Errorf("IsScratch(%q) != %v", name, want)
		}
	}
}

func TestAbsDir(t *testing.T) {
	tmp := t.TempDir()
	// Host-spelled, as AbsDir spells its answers.
	tmp = paths.Host(tmp)
	sub := tmp + "/sub"
	if err := os.Mkdir(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Chdir(tmp)
	for in, want := range map[string]string{
		"":          tmp,
		"sub":       sub,
		"sub/":      sub,
		"./sub/../": tmp,
		sub + "/":   sub,
	} {
		got, err := AbsDir(in)
		if err != nil || got != want {
			t.Errorf("AbsDir(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	if _, err := AbsDir(filepath.Join(tmp, "missing")); err == nil {
		t.Error("a missing directory was accepted")
	}
	ctl := filepath.Join(tmp, "a\nb")
	if err := os.Mkdir(ctl, 0o755); err == nil {
		if _, err := AbsDir(ctl); err == nil {
			t.Error("a control character was accepted")
		}
	}
}

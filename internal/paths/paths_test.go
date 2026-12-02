package paths

import (
	"testing"
)

func TestPaths(t *testing.T) {
	for _, c := range [][3]string{
		{"/Users/me", "proj", "/Users/me/proj"},
		{"/Users/me", "../../../x", "/x"},
		{"/", "..", "/"},
		{"/Users", "/x", "/x"},
		{"/a/", "./b/../c", "/a/c"},
	} {
		if got := Abs(c[0], c[1]); got != c[2] {
			t.Errorf("Abs(%q, %q) = %q, want %q", c[0], c[1], got, c[2])
		}
	}
	for p, want := range map[string]bool{"/x": true, "/": true, "x": false, "rel/x": false} {
		if IsAbs(p) != want {
			t.Errorf("IsAbs(%q) != %v", p, want)
		}
	}
	if Guest("/tmp") != "/tmp" || Host("/tmp") != "/tmp" || Root("/x") != "/" {
		t.Error("Guest, Host, or Root")
	}
	if rel, ok := In("/Users/me/proj/src", "/users/me/proj"); !ok || rel != "src" {
		t.Errorf("In, case ignored: %q %v", rel, ok)
	}
}

func TestJoin(t *testing.T) {
	for _, c := range [][3]string{
		{"/a/b", "c", "/a/b/c"},
		{"/a/b/", "./c/", "/a/b/c"},
		{"/a/b", "../c", "/a/c"},
		{"/a/b", "../../..", "/"},
		{"/a/b", "../../../x", "/x"},
		{"/", "x", "/x"},
		{"/", "..", "/"},
		{"", "x", "/x"},
		{"/a", "b//c/./d/../e", "/a/b/c/e"},
		{"/a/b", "", "/a/b"},
		{"/a", "../", "/"},
		{"/a/b", "c/..", "/a/b"},
	} {
		if got := Join(c[0], c[1]); got != c[2] {
			t.Errorf("Join(%q, %q) = %q, want %q", c[0], c[1], got, c[2])
		}
	}
}

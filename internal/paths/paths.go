// Package paths compares and joins host paths as agent-vm's checks need:
// textually, as `cd` does, and case-insensitively on macOS APFS.
package paths

import (
	"os"
	"strings"
	"unicode/utf8"
)

// Host returns p in agent-vm's canonical slash-separated host spelling.
func Host(p string) string {
	return p
}

// Home is the user's home folder, spelled as Host does; "" when unknown.
func Home() string {
	h, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return Host(h)
}

// Real is p with its symlinks resolved, spelled as Host does.
func Real(p string) (string, error) {
	r, err := Resolve(p)
	return Host(r), err
}

// IsAbs reports whether p is absolute (starts with /).
func IsAbs(p string) bool {
	return strings.HasPrefix(p, "/")
}

// Root returns the POSIX root ("/").
func Root(_ string) string {
	return "/"
}

// Join is dir/p, with "." and ".." resolved in the text, as `cd` does: a
// path that only goes through dir on its way out of it (../x) names a file
// outside. "/" when nothing is left: ".." stops there.
func Join(dir, p string) string {
	out := strings.TrimSuffix(dir, "/")
	for _, comp := range strings.Split(p, "/") {
		switch comp {
		case "", ".":
		case "..":
			if i := strings.LastIndexByte(out, '/'); i >= 0 {
				out = out[:i]
			} else {
				out = ""
			}
		default:
			out += "/" + comp
		}
	}
	if out == "" {
		return "/"
	}
	return out
}

// Abs is p made absolute against dir, as Join, an absolute p against its
// root.
func Abs(dir, p string) string {
	if IsAbs(p) {
		r := Root(p)
		return Join(r, p[len(r):])
	}
	return Join(dir, p)
}

// Guest returns the guest path corresponding to the host path p.
func Guest(p string) string {
	return p
}

// NoCase reports whether this host's file system ignores case by default
// (true on macOS). A variable, for tests.
var NoCase = func() bool {
	return true
}

// Fold is s as the file system compares it: lowercased where case is
// ignored, as is elsewhere.
func Fold(s string) string {
	if NoCase() {
		return strings.ToLower(s)
	}
	return s
}

// Equal compares two paths as the file system does.
func Equal(a, b string) bool {
	if NoCase() {
		return strings.EqualFold(a, b)
	}
	return a == b
}

// CutPrefix is s without prefix, compared as the file system does, and
// whether s starts with it. The rest is s's own spelling: case folding can
// change the length of a string, so it is cut where the match ends in s.
func CutPrefix(s, prefix string) (string, bool) {
	if !NoCase() {
		return strings.CutPrefix(s, prefix)
	}
	i := 0
	for _, pr := range prefix {
		if i >= len(s) {
			return s, false
		}
		sr, n := utf8.DecodeRuneInString(s[i:])
		if !strings.EqualFold(string(sr), string(pr)) {
			return s, false
		}
		i += n
	}
	return s[i:], true
}

// In is p relative to dir, "." for dir itself, compared as the file system
// does; false when p is not inside dir.
func In(p, dir string) (string, bool) {
	p, dir = strings.TrimSuffix(p, "/"), strings.TrimSuffix(dir, "/")
	if Equal(p, dir) {
		return ".", true
	}
	if dir == "" {
		return "", false
	}
	rest, ok := CutPrefix(p, dir+"/")
	return rest, ok
}

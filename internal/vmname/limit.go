package vmname

import "path/filepath"

const (
	unixPathMax = 104
	longestSock = "ha.sock"
)

// HomeLimit fits the longest instance socket in this profile's UNIX socket path.
// A Cage-managed storage link keeps the original logical home after migration.
func HomeLimit(home string, logical bool) Limit {
	real, rest := home, ""
	for !logical {
		if p, err := filepath.EvalSymlinks(real); err == nil {
			real = filepath.Join(p, rest)
			break
		}
		parent := filepath.Dir(real)
		if parent == real {
			real = home
			break
		}
		rest = filepath.Join(filepath.Base(real), rest)
		real = parent
	}
	// <home>/<name>/<socket>, shorter than unixPathMax (its NUL).
	n := unixPathMax - 1 - len(real) - len("/") - len("/"+longestSock)
	return Limit(max(1, min(n, 76)))
}

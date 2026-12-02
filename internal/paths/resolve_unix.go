package paths

import "path/filepath"

// Resolve returns the physical path with symlinks evaluated.
func Resolve(path string) (string, error) { return filepath.EvalSymlinks(path) }

package limaembed

import "embed"

// Only Debian Linux guests are supported; never embed macOS Darwin guestagent binaries.
//
//go:embed all:assets/[^D]*
var assets embed.FS

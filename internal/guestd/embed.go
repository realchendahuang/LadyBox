package guestd

import (
	"bytes"
	"compress/gzip"
	"embed"
	"errors"
	"fmt"
	"io"
	"path"
)

//go:embed all:assets
var embeddedAssets embed.FS

// Binary returns the uncompressed Linux ARM64 ws-sessiond ELF binary for arch
// ("aarch64"/"arm64") if embedded during `make assets`.
func Binary(arch string) ([]byte, error) {
	switch arch {
	case "arm64", "aarch64":
	default:
		return nil, fmt.Errorf("unsupported guestd arch %q", arch)
	}
	name := path.Join("assets", "ws-sessiond.Linux-aarch64.gz")
	raw, err := embeddedAssets.ReadFile(name)
	if err != nil {
		return nil, errors.New("embedded ws-sessiond binary not built")
	}
	gz, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	defer gz.Close()
	return io.ReadAll(gz)
}

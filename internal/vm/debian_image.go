package vm

import (
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"runtime"
	"strings"

	"github.com/lima-vm/lima/v2/pkg/limatype"
	"github.com/opencontainers/go-digest"
)

//go:embed prebaked-debian-13.json
var prebakedDebianManifestRaw []byte

// PrebakedImageManifest lists signed/checksum-pinned Debian 13 golden images
// produced by the CI image pipeline (deploy/image/bake-debian13.sh).
type PrebakedImageManifest struct {
	SchemaVersion int                  `json:"schema_version"`
	Distro        string               `json:"distro"`
	Version       string               `json:"version"`
	BaseBuild     string               `json:"base_build"`
	Images        []PrebakedImageEntry `json:"images"`
}

// PrebakedImageEntry describes a verified pre-baked golden disk image.
type PrebakedImageEntry struct {
	Arch      string `json:"arch"`
	Location  string `json:"location"`
	MirrorURL string `json:"mirror_url,omitempty"`
	Digest    string `json:"digest"`
	Variant   string `json:"variant,omitempty"`
}

func loadPrebakedManifest() (PrebakedImageManifest, error) {
	var m PrebakedImageManifest
	if err := json.Unmarshal(prebakedDebianManifestRaw, &m); err != nil {
		return m, fmt.Errorf("invalid embedded prebaked Debian manifest: %w", err)
	}
	return m, nil
}

func validatePrebakedEntry(e PrebakedImageEntry, allowLocalFile bool) ([]limatype.Image, error) {
	arch := limatype.Arch(e.Arch)
	if arch != limatype.X8664 && arch != limatype.AARCH64 {
		return nil, fmt.Errorf("unsupported prebaked image architecture %q", e.Arch)
	}
	d := digest.Digest(strings.TrimSpace(e.Digest))
	if err := d.Validate(); err != nil || d.Algorithm() != "sha512" {
		return nil, fmt.Errorf("prebaked image for %s requires a sha512 digest, got %q", e.Arch, e.Digest)
	}
	loc := strings.TrimSpace(e.Location)
	validScheme := strings.HasPrefix(loc, "https://") || (allowLocalFile && (strings.HasPrefix(loc, "file://") || strings.HasPrefix(loc, "/")))
	if !validScheme {
		return nil, fmt.Errorf("prebaked image location %q has disallowed scheme", loc)
	}
	variant := strings.TrimSpace(e.Variant)
	if variant == "" {
		variant = "ladybox-prebaked"
	}
	out := []limatype.Image{{
		File:    limatype.File{Location: loc, Arch: arch, Digest: d},
		Variant: variant,
	}}
	if m := strings.TrimSpace(e.MirrorURL); m != "" {
		if !strings.HasPrefix(m, "https://") {
			return nil, fmt.Errorf("prebaked mirror location %q must use https://", m)
		}
		out = append(out, limatype.Image{
			File:    limatype.File{Location: m, Arch: arch, Digest: d},
			Variant: variant,
		})
	}
	return out, nil
}

func stockDebianCandidates(images []limatype.Image) ([]limatype.Image, error) {
	const upstream = "https://cloud.debian.org/images/cloud/"
	var candidates []limatype.Image
	for _, img := range images {
		suffix, ok := strings.CutPrefix(img.Location, upstream)
		if !ok || img.Variant != "genericcloud" || img.Digest.Validate() != nil || img.Digest.Algorithm() != "sha512" {
			continue
		}
		for _, base := range []string{upstream, "https://mirrors.nju.edu.cn/debian-cdimage/cloud/", "https://mirrors.ustc.edu.cn/debian-cdimage/cloud/"} {
			candidate := img
			candidate.Location = base + suffix
			candidates = append(candidates, candidate)
		}
	}
	if len(candidates) == 0 {
		return nil, errors.New("embedded Debian template contains no pinned cloud image")
	}
	return candidates, nil
}

// resolveDebianImages selects verified pre-baked Debian 13 golden images when
// configured (via LADYBOX_DEBIAN_IMAGE_URL/SHA512 or embedded prebaked
// manifest), falling back to the pinned official genericcloud images + mirrors.
func resolveDebianImages(stock []limatype.Image) ([]byte, error) {
	fallback, err := stockDebianCandidates(stock)
	if err != nil {
		return nil, err
	}

	if url := strings.TrimSpace(os.Getenv("LADYBOX_DEBIAN_IMAGE_URL")); url != "" {
		sha := strings.TrimSpace(os.Getenv("LADYBOX_DEBIAN_IMAGE_SHA512"))
		arch := strings.TrimSpace(os.Getenv("LADYBOX_DEBIAN_IMAGE_ARCH"))
		if arch == "" {
			arch = string(limatype.NewArch(runtime.GOARCH))
		}
		override, verr := validatePrebakedEntry(PrebakedImageEntry{
			Arch:     arch,
			Location: url,
			Digest:   sha,
			Variant:  "ladybox-prebaked",
		}, true)
		if verr != nil {
			return nil, verr
		}
		candidates := append(override, fallback...)
		return json.Marshal(candidates)
	}

	manifest, err := loadPrebakedManifest()
	if err != nil {
		return nil, err
	}
	if len(manifest.Images) == 0 {
		return json.Marshal(fallback)
	}

	var prebaked []limatype.Image
	for _, entry := range manifest.Images {
		imgs, verr := validatePrebakedEntry(entry, false)
		if verr != nil {
			return nil, verr
		}
		prebaked = append(prebaked, imgs...)
	}
	candidates := append(prebaked, fallback...)
	return json.Marshal(candidates)
}

package vm

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"os"
	"strings"

	"github.com/opencontainers/go-digest"
	"github.com/sylvinus/agent-vm/internal/vzengine"
)

//go:embed prebaked-debian-13.json
var prebakedDebianManifestRaw []byte

// PrebakedImageManifest lists signed/checksum-pinned Debian 13 golden images.
type PrebakedImageManifest struct {
	SchemaVersion int                  `json:"schema_version"`
	Distro        string               `json:"distro"`
	Version       string               `json:"version"`
	BaseBuild     string               `json:"base_build"`
	Images        []PrebakedImageEntry `json:"images"`
}

// PrebakedImageEntry describes a verified pre-baked golden disk image.
type PrebakedImageEntry struct {
	Arch        string   `json:"arch"`
	Location    string   `json:"location"`
	Parts       []string `json:"parts,omitempty"`
	PartDigests []string `json:"part_digests,omitempty"`
	PartSizes   []int64  `json:"part_sizes,omitempty"`
	MirrorURL   string   `json:"mirror_url,omitempty"`
	Digest      string   `json:"digest"`
	Variant     string   `json:"variant,omitempty"`
}

func isAllowedImageLocation(loc string, allowLocalFile bool) bool {
	return strings.HasPrefix(loc, "https://") || (allowLocalFile && (strings.HasPrefix(loc, "file://") || strings.HasPrefix(loc, "/")))
}

func loadPrebakedManifest() (PrebakedImageManifest, error) {
	var m PrebakedImageManifest
	if err := json.Unmarshal(prebakedDebianManifestRaw, &m); err != nil {
		return m, fmt.Errorf("invalid embedded prebaked Debian manifest: %w", err)
	}
	return m, nil
}

func validatePrebakedEntry(e PrebakedImageEntry, allowLocalFile bool) ([]vzengine.ImageCandidate, error) {
	arch := strings.TrimSpace(e.Arch)
	if arch != "aarch64" && arch != "arm64" {
		return nil, fmt.Errorf("unsupported prebaked image architecture %q", e.Arch)
	}
	d := digest.Digest(strings.TrimSpace(e.Digest))
	if err := d.Validate(); err != nil || d.Algorithm() != "sha512" {
		return nil, fmt.Errorf("prebaked image for %s requires a sha512 digest, got %q", e.Arch, e.Digest)
	}
	loc := strings.TrimSpace(e.Location)
	if !isAllowedImageLocation(loc, allowLocalFile) {
		return nil, fmt.Errorf("prebaked image location %q has disallowed scheme", loc)
	}
	var parts []string
	if len(e.Parts) > 0 {
		parts = make([]string, 0, len(e.Parts))
		for _, rawPart := range e.Parts {
			p := strings.TrimSpace(rawPart)
			if !isAllowedImageLocation(p, allowLocalFile) {
				return nil, fmt.Errorf("prebaked image part %q has disallowed scheme", rawPart)
			}
			parts = append(parts, p)
		}
	}
	var partDigests []string
	if len(e.PartDigests) > 0 {
		if len(parts) == 0 || len(e.PartDigests) != len(parts) {
			return nil, fmt.Errorf("prebaked image part_digests count (%d) must match parts count (%d)", len(e.PartDigests), len(parts))
		}
		partDigests = make([]string, 0, len(e.PartDigests))
		for i, rawDigest := range e.PartDigests {
			pd := digest.Digest(strings.TrimSpace(rawDigest))
			if err := pd.Validate(); err != nil || (pd.Algorithm() != "sha256" && pd.Algorithm() != "sha512") {
				return nil, fmt.Errorf("prebaked image part_digests[%d] requires sha256 or sha512 digest, got %q", i, rawDigest)
			}
			partDigests = append(partDigests, string(pd))
		}
	}
	var partSizes []int64
	if len(e.PartSizes) > 0 {
		if len(parts) == 0 || len(e.PartSizes) != len(parts) {
			return nil, fmt.Errorf("prebaked image part_sizes count (%d) must match parts count (%d)", len(e.PartSizes), len(parts))
		}
		partSizes = make([]int64, 0, len(e.PartSizes))
		for i, sz := range e.PartSizes {
			if sz <= 0 {
				return nil, fmt.Errorf("prebaked image part_sizes[%d] must be positive, got %d", i, sz)
			}
			partSizes = append(partSizes, sz)
		}
	}
	variant := strings.TrimSpace(e.Variant)
	if variant == "" {
		variant = "ladybox-prebaked"
	}
	out := []vzengine.ImageCandidate{{
		Location:    loc,
		Parts:       parts,
		PartDigests: partDigests,
		PartSizes:   partSizes,
		Digest:      string(d),
		Variant:     variant,
	}}
	if m := strings.TrimSpace(e.MirrorURL); m != "" {
		if !strings.HasPrefix(m, "https://") {
			return nil, fmt.Errorf("prebaked mirror location %q must use https://", m)
		}
		out = append(out, vzengine.ImageCandidate{
			Location: m,
			Digest:   string(d),
			Variant:  variant,
		})
	}
	return out, nil
}

// resolveDebianImages selects verified pre-baked Debian 13 arm64 golden images
// when configured, falling back to pinned official Debian 13 arm64 cloud images + mirrors.
func resolveDebianImages() ([]vzengine.ImageCandidate, error) {
	fallback := vzengine.DefaultArm64DebianImages()

	if url := strings.TrimSpace(os.Getenv("LADYBOX_DEBIAN_IMAGE_URL")); url != "" {
		sha := strings.TrimSpace(os.Getenv("LADYBOX_DEBIAN_IMAGE_SHA512"))
		override, err := validatePrebakedEntry(PrebakedImageEntry{
			Arch:     "aarch64",
			Location: url,
			Digest:   sha,
			Variant:  "ladybox-prebaked",
		}, true)
		if err != nil {
			return nil, err
		}
		return append(override, fallback...), nil
	}

	manifest, err := loadPrebakedManifest()
	if err != nil {
		return nil, err
	}
	var prebaked []vzengine.ImageCandidate
	for _, entry := range manifest.Images {
		if entry.Arch != "aarch64" && entry.Arch != "arm64" {
			continue
		}
		imgs, verr := validatePrebakedEntry(entry, false)
		if verr != nil {
			return nil, verr
		}
		prebaked = append(prebaked, imgs...)
	}
	return append(prebaked, fallback...), nil
}

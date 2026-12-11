package vm

import (
	"strings"
	"testing"
)

func TestValidatePrebakedEntryParts(t *testing.T) {
	digest := "sha512:" + strings.Repeat("a", 128)
	cands, err := validatePrebakedEntry(PrebakedImageEntry{
		Arch:     "aarch64",
		Location: "https://github.com/realchendahuang/LadyBox/releases/download/guest-image-v0.1.9/ladybox-debian-13-arm64.qcow2.part00",
		Parts: []string{
			"https://github.com/realchendahuang/LadyBox/releases/download/guest-image-v0.1.9/ladybox-debian-13-arm64.qcow2.part00",
			"https://github.com/realchendahuang/LadyBox/releases/download/guest-image-v0.1.9/ladybox-debian-13-arm64.qcow2.part01",
		},
		Digest:  digest,
		Variant: "ladybox-prebaked",
	}, false)
	if err != nil {
		t.Fatalf("validatePrebakedEntry failed: %v", err)
	}
	if len(cands) != 1 || len(cands[0].Parts) != 2 {
		t.Fatalf("unexpected candidates: %+v", cands)
	}

	if _, err := validatePrebakedEntry(PrebakedImageEntry{
		Arch:     "aarch64",
		Location: "https://example.com/part00",
		Parts:    []string{"https://example.com/part00", "http://insecure.example.com/part01"},
		Digest:   digest,
	}, false); err == nil {
		t.Fatal("expected insecure http:// part URL to be rejected")
	}

	sha256A := "sha256:" + strings.Repeat("1", 64)
	sha256B := "sha256:" + strings.Repeat("2", 64)
	withMeta, err := validatePrebakedEntry(PrebakedImageEntry{
		Arch:        "aarch64",
		Location:    "https://example.com/part00",
		Parts:       []string{"https://example.com/part00", "https://example.com/part01"},
		PartDigests: []string{sha256A, sha256B},
		PartSizes:   []int64{1024, 2048},
		Digest:      digest,
	}, false)
	if err != nil {
		t.Fatalf("validatePrebakedEntry with part_digests/part_sizes failed: %v", err)
	}
	if len(withMeta[0].PartDigests) != 2 || withMeta[0].PartDigests[0] != sha256A || len(withMeta[0].PartSizes) != 2 || withMeta[0].PartSizes[1] != 2048 {
		t.Fatalf("unexpected part metadata propagation: %+v", withMeta[0])
	}

	if _, err := validatePrebakedEntry(PrebakedImageEntry{
		Arch:        "aarch64",
		Location:    "https://example.com/part00",
		Parts:       []string{"https://example.com/part00", "https://example.com/part01"},
		PartDigests: []string{sha256A},
		Digest:      digest,
	}, false); err == nil {
		t.Fatal("expected mismatched part_digests length to fail")
	}
	if _, err := validatePrebakedEntry(PrebakedImageEntry{
		Arch:      "aarch64",
		Location:  "https://example.com/part00",
		Parts:     []string{"https://example.com/part00", "https://example.com/part01"},
		PartSizes: []int64{1024, 0},
		Digest:    digest,
	}, false); err == nil {
		t.Fatal("expected non-positive part_sizes entry to fail")
	}
}

func TestResolveDebianImagesEmbeddedManifest(t *testing.T) {
	cands, err := resolveDebianImages()
	if err != nil {
		t.Fatalf("resolveDebianImages failed: %v", err)
	}
	if len(cands) < 4 {
		t.Fatalf("expected embedded prebaked candidate plus 3 fallback mirrors, got %d", len(cands))
	}
	if cands[0].Variant != "ladybox-prebaked" || len(cands[0].Parts) != 2 {
		t.Fatalf("expected prebaked multipart candidate first, got %+v", cands[0])
	}
}

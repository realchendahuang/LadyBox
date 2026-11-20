package vm

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/lima-vm/lima/v2/pkg/limatype"
	"github.com/opencontainers/go-digest"
)

func TestResolveDebianImagesRejectsUnpinnedOverride(t *testing.T) {
	stock := []limatype.Image{{
		File: limatype.File{
			Location: "https://cloud.debian.org/images/cloud/trixie/20260712-2537/debian-13-genericcloud-amd64-20260712-2537.qcow2",
			Arch:     limatype.X8664,
			Digest:   digest.Digest("sha512:" + strings.Repeat("a", 128)),
		},
		Variant: "genericcloud",
	}}

	t.Setenv("LADYBOX_DEBIAN_IMAGE_URL", "https://example.invalid/prebaked.qcow2")
	t.Setenv("LADYBOX_DEBIAN_IMAGE_SHA512", "")
	if _, err := resolveDebianImages(stock); err == nil {
		t.Fatal("accepted unpinned custom Debian image override without sha512 digest")
	}

	t.Setenv("LADYBOX_DEBIAN_IMAGE_URL", "http://example.invalid/prebaked.qcow2")
	t.Setenv("LADYBOX_DEBIAN_IMAGE_SHA512", "sha512:"+strings.Repeat("b", 128))
	if _, err := resolveDebianImages(stock); err == nil {
		t.Fatal("accepted insecure http:// custom Debian image override")
	}

	t.Setenv("LADYBOX_DEBIAN_IMAGE_URL", "file:///tmp/ladybox-debian-13-arm64.qcow2")
	t.Setenv("LADYBOX_DEBIAN_IMAGE_SHA512", "sha512:"+strings.Repeat("c", 128))
	t.Setenv("LADYBOX_DEBIAN_IMAGE_ARCH", "aarch64")
	raw, err := resolveDebianImages(stock)
	if err != nil {
		t.Fatalf("resolveDebianImages(file override): %v", err)
	}
	var got []limatype.Image
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatal(err)
	}
	if len(got) != 4 || got[0].Variant != "ladybox-prebaked" || got[0].Arch != limatype.AARCH64 {
		t.Fatalf("unexpected resolved images: %+v", got)
	}
}

func TestValidatePrebakedEntryAllowsHTTPSMirror(t *testing.T) {
	digestStr := "sha512:" + strings.Repeat("d", 128)
	imgs, err := validatePrebakedEntry(PrebakedImageEntry{
		Arch:      "x86_64",
		Location:  "https://github.com/realchendahuang/LadyBox/releases/download/guest-image-v0.1.8/ladybox-debian-13-amd64.qcow2",
		MirrorURL: "https://mirror.example.test/ladybox-debian-13-amd64.qcow2",
		Digest:    digestStr,
	}, false)
	if err != nil {
		t.Fatalf("validatePrebakedEntry: %v", err)
	}
	if len(imgs) != 2 || imgs[0].Digest.String() != digestStr || imgs[1].Location != "https://mirror.example.test/ladybox-debian-13-amd64.qcow2" {
		t.Fatalf("unexpected prebaked entries: %+v", imgs)
	}
}

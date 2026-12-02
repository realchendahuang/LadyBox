package appupdate

import (
	"testing"

	"github.com/sylvinus/agent-vm/internal/appupdate/catalog"
)

func TestPlatformReleaseSelectsMacOSArm64Only(t *testing.T) {
	r := fixtureRelease("0.2.0", false)
	otherAsset := r.Assets[0]
	otherAsset.Name = "LadyBox-0.2.0-macos-amd64.dmg"
	otherAsset.URL = "https://github.com/" + repository + "/releases/download/v0.2.0/" + otherAsset.Name
	r.Assets = append(r.Assets, otherAsset)

	c, err := catalog.Select([]release{r}, "0.1.0", "darwin", "arm64")
	if err != nil || c == nil || c.Archive.Name != r.Assets[0].Name {
		t.Fatalf("darwin/arm64: %#v %v", c, err)
	}
	for _, tc := range []struct{ os, arch string }{
		{"darwin", "amd64"},
		{"windows", "amd64"},
		{"linux", "amd64"},
		{"android", "arm64"},
	} {
		if _, err := catalog.Select([]release{r}, "0.1.0", tc.os, tc.arch); err == nil {
			t.Fatalf("unsupported platform %s/%s unexpectedly accepted", tc.os, tc.arch)
		}
	}
}

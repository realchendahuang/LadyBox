package limaembed

import (
	"os"
	"testing"
	"testing/fstest"
)

func TestGuestAgentMatchesGuestAndCurrentBuild(t *testing.T) {
	linuxArch := guestArch()
	const extraFile = "assets/Linux/extra.gz"
	files := fstest.MapFS{
		"assets/lima-guestagent.Linux-" + linuxArch + ".gz": {Data: []byte("linux")},
		extraFile: {Data: []byte("extra")},
	}
	dir := t.TempDir()
	share, err := writeShare(dir, files)
	if err != nil {
		t.Fatal(err)
	}
	path, err := share.GuestAgent("Linux", linuxArch)
	if err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil || string(data) != "linux" {
		t.Fatalf("Linux/%s: read %q, %v", linuxArch, data, err)
	}
	if path, err := share.GuestAgent("Linux", "missing"); err == nil {
		t.Fatalf("used %s for an unbundled architecture", path)
	}
}

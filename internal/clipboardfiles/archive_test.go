package clipboardfiles

import (
	"archive/tar"
	"bytes"
	"io"
	"os"
	"path/filepath"
	"testing"
)

func TestWriteFiltersSensitiveFilesAndZeroesOwnership(t *testing.T) {
	src := filepath.Join(t.TempDir(), "bundle")
	if err := os.MkdirAll(filepath.Join(src, ".git", "hooks"), 0700); err != nil {
		t.Fatal(err)
	}
	for rel, body := range map[string]string{
		"hello.txt":             "ok",
		".git/config":           "secret",
		".git/hooks/pre-commit": "hook",
		".DS_Store":             "junk",
		"Thumbs.db":             "junk",
		".env":                  "API_KEY=1",
		".env.local":            "API_KEY=2",
		"id_rsa":                "private-key",
		"cert.pem":              "pem-key",
		"tls.key":               "raw-key",
	} {
		target := filepath.Join(src, filepath.FromSlash(rel))
		if err := os.WriteFile(target, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}

	var buf bytes.Buffer
	if err := Write(&buf, []string{src}); err != nil {
		t.Fatal(err)
	}

	reader := tar.NewReader(&buf)
	var names []string
	for {
		hdr, err := reader.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		if hdr.Uid != 0 || hdr.Gid != 0 || hdr.Uname != "" || hdr.Gname != "" {
			t.Fatalf("leaked host ownership metadata in %q: uid=%d gid=%d uname=%q gname=%q", hdr.Name, hdr.Uid, hdr.Gid, hdr.Uname, hdr.Gname)
		}
		names = append(names, hdr.Name)
	}
	if len(names) != 2 || names[0] != "bundle" || names[1] != "bundle/hello.txt" {
		t.Fatalf("unexpected archived entries: %v", names)
	}
}

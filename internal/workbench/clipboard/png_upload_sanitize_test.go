package clipboard

import (
	"bytes"
	"encoding/binary"
	"hash/crc32"
	"image"
	"image/color"
	"image/png"
	"io"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func buildTestPNGWithText(t *testing.T, keyword, text string) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 2, 2))
	img.Set(0, 0, color.RGBA{R: 12, G: 34, B: 56, A: 255})
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, img); err != nil {
		t.Fatal(err)
	}
	raw := encoded.Bytes()
	iendIdx := len(raw) - 12
	payload := append(append([]byte(keyword), 0), []byte(text)...)
	var chunk bytes.Buffer
	_ = binary.Write(&chunk, binary.BigEndian, uint32(len(payload)))
	chunk.WriteString("tEXt")
	chunk.Write(payload)
	crc := crc32.ChecksumIEEE(append([]byte("tEXt"), payload...))
	_ = binary.Write(&chunk, binary.BigEndian, crc)

	var out bytes.Buffer
	out.Write(raw[:iendIdx])
	out.Write(chunk.Bytes())
	out.Write(raw[iendIdx:])
	return out.Bytes()
}

func TestMaybeSanitizeUploadStripsPNGMetadataAndPreservesNonPNG(t *testing.T) {
	dirty := buildTestPNGWithText(t, "Software", "/Users/hostuser/secret")
	if !bytes.Contains(dirty, []byte("/Users/hostuser/secret")) {
		t.Fatal("fixture did not embed text chunk")
	}
	reader, length, err := core.MaybeSanitizeUpload("shot.PNG", bytes.NewReader(dirty), int64(len(dirty)))
	if err != nil {
		t.Fatal(err)
	}
	cleaned, err := io.ReadAll(reader)
	if err != nil {
		t.Fatal(err)
	}
	if int64(len(cleaned)) != length {
		t.Fatalf("returned length %d != actual bytes %d", length, len(cleaned))
	}
	if bytes.Contains(cleaned, []byte("/Users/hostuser/secret")) || bytes.Contains(cleaned, []byte("tEXt")) {
		t.Fatal("PNG metadata chunk survived upload sanitization")
	}
	if _, err := png.Decode(bytes.NewReader(cleaned)); err != nil {
		t.Fatalf("sanitized PNG failed decode: %v", err)
	}

	plain := "just plain text"
	r2, l2, err := core.MaybeSanitizeUpload("notes.txt", strings.NewReader(plain), int64(len(plain)))
	if err != nil {
		t.Fatal(err)
	}
	got2, err := io.ReadAll(r2)
	if err != nil || string(got2) != plain || l2 != int64(len(plain)) {
		t.Fatalf("non-PNG altered: %q (%d), err=%v", got2, l2, err)
	}
}

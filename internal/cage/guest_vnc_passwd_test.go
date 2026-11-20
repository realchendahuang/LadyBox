package cage

import (
	"bytes"
	"crypto/des"
	"os/exec"
	"strings"
	"testing"
)

func TestVNCPasswdMatchesGoDES(t *testing.T) {
	// Classic VNC fixed key {23,82,107,6,35,78,88,7} with each byte's bit order reversed for FIPS-46 DES.
	key := []byte{0xE8, 0x4A, 0xD6, 0x60, 0xC4, 0x72, 0x1A, 0xE0}
	cipher, err := des.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}

	cases := []string{
		"",
		"a",
		"12345678",
		"1234567890abcdef",
		"secret\nignored",
		"Ab!9#zQ2\r\n",
	}
	for _, tc := range cases {
		cmd := exec.Command("python3", "vnc-passwd.py")
		cmd.Stdin = strings.NewReader(tc)
		got, err := cmd.Output()
		if err != nil {
			t.Fatalf("python3 vnc-passwd.py failed on %q: %v", tc, err)
		}
		if len(got) != 8 {
			t.Fatalf("expected 8 bytes for %q, got %d", tc, len(got))
		}

		firstLine := strings.TrimRight(strings.SplitN(tc, "\n", 2)[0], "\r")
		var block [8]byte
		copy(block[:], firstLine)
		var want [8]byte
		cipher.Encrypt(want[:], block[:])
		if !bytes.Equal(got, want[:]) {
			t.Fatalf("mismatch for %q: got %x, want %x", tc, got, want)
		}
	}
}

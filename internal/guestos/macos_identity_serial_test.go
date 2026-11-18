package guestos

import (
	"strings"
	"testing"

	"github.com/google/uuid"
)

func TestApplePlatformSerialsAreAuthenticAndFreeOfCageMarkers(t *testing.T) {
	seen := make(map[string]bool)
	for range 32 {
		id := uuid.NewString()
		serial, mlb := ApplePlatformSerials(id)
		if len(serial) != 12 || !strings.HasPrefix(serial, "C02") {
			t.Fatalf("invalid Apple 12-char serial %q for %s", serial, id)
		}
		if len(mlb) != 17 || !strings.HasPrefix(mlb, "C020") {
			t.Fatalf("invalid Apple 17-char MLB %q for %s", mlb, id)
		}
		for _, marker := range []string{"CG", "CAGE"} {
			if strings.HasPrefix(serial, marker) || strings.Contains(serial, "CAGE") || strings.Contains(mlb, "CAGE") {
				t.Fatalf("synthetic Cage marker leaked into serial=%q mlb=%q", serial, mlb)
			}
		}
		serialAgain, mlbAgain := ApplePlatformSerials(id)
		if serialAgain != serial || mlbAgain != mlb {
			t.Fatalf("ApplePlatformSerials is not deterministic: (%q,%q) vs (%q,%q)", serial, mlb, serialAgain, mlbAgain)
		}
		seen[serial] = true
	}
	if len(seen) < 28 {
		t.Fatalf("insufficient entropy across Apple serials: %d unique out of 32", len(seen))
	}
}

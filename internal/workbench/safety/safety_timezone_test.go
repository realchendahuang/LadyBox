package safety

import (
	"strings"
	"testing"
	"time"
)

func TestGuestClockSkewAndUnknownTimezone(t *testing.T) {
	now := time.Now()
	within := now.Add(10 * time.Second).UnixMilli()
	if skew := guestClockSkewIssue(guestObservation{UnixTimeMs: &within}, now); skew != "" {
		t.Fatalf("acceptable clock skew rejected: %s", skew)
	}
	ahead := now.Add(45 * time.Second).UnixMilli()
	if skew := guestClockSkewIssue(guestObservation{UnixTimeMs: &ahead}, now); !strings.Contains(skew, "偏差过大") {
		t.Fatalf("excessive forward clock skew accepted: %q", skew)
	}
	behind := now.Add(-45 * time.Second).UnixMilli()
	if skew := guestClockSkewIssue(guestObservation{UnixTimeMs: &behind}, now); !strings.Contains(skew, "偏差过大") {
		t.Fatalf("excessive backward clock skew accepted: %q", skew)
	}
}

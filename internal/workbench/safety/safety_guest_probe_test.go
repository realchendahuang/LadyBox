package safety

import (
	"encoding/base64"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func TestSafetyGuestProbeEnvironmentTelemetry(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 required")
	}
	script, err := os.ReadFile(filepath.Join("..", "safety_probe.py"))
	if err != nil {
		t.Fatal(err)
	}
	payload, _ := json.Marshal(map[string]any{
		"stage":    "environment",
		"timezone": "UTC",
	})
	cmd := exec.Command("python3", "-c", string(script), base64.StdEncoding.EncodeToString(payload))
	cmd.Env = append(os.Environ(), "TZ=UTC", "LC_ALL=C.UTF-8", "LANG=C.UTF-8")
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("safety_probe.py failed: %v", err)
	}
	var obs guestObservation
	if err := json.Unmarshal(out, &obs); err != nil {
		t.Fatalf("invalid probe JSON %q: %v", string(out), err)
	}
	if obs.UnixTimeMs == nil || *obs.UnixTimeMs <= 0 || obs.TZ != "UTC" || obs.UTCOffsetExpected == nil || *obs.UTCOffsetExpected != 0 {
		t.Fatalf("unexpected guest probe telemetry: %+v", obs)
	}
}

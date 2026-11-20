package safety

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestMacOSSafetyProbeScriptPresentAndContainsContracts(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "macos_safety_probe.cjs"))
	if err != nil {
		t.Fatal(err)
	}
	src := string(data)
	for _, want := range []string{"process_locale", "ipv6_unscoped_absent", "ipv6_unbound", "ipv6_scoped", "management_connected"} {
		if !strings.Contains(src, want) {
			t.Fatalf("macos_safety_probe.cjs missing %q", want)
		}
	}
}

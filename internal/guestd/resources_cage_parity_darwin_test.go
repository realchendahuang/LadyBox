//go:build darwin

package guestd

import (
	"testing"

	"github.com/sylvinus/agent-vm/internal/cage"
)

func TestSampleResourcesRawMatchesCageParseResources(t *testing.T) {
	for _, withPSI := range []bool{true, false} {
		procDir := writeFakeProcTree(t, withPSI)
		res, err := sampleResourcesFromProc(procDir, 4096)
		if err != nil {
			t.Fatalf("sampleResourcesFromProc(withPSI=%v) failed: %v", withPSI, err)
		}
		parsed, err := cage.ParseResources([]byte(res.Raw))
		if err != nil {
			t.Fatalf("cage.ParseResources rejected Raw output (withPSI=%v):\n%s\nerr=%v", withPSI, res.Raw, err)
		}
		if parsed.Total != res.MemTotalBytes ||
			parsed.Available != res.MemAvailableBytes ||
			parsed.SwapTotal != res.SwapTotalBytes ||
			parsed.SwapFree != res.SwapFreeBytes ||
			parsed.OOMKills != res.OOMKills ||
			parsed.Balloon != res.BalloonBytes ||
			parsed.Stall != res.MemoryStallPercent ||
			parsed.Boot != res.BootID {
			t.Fatalf("parity mismatch (withPSI=%v):\nstructured=%+v\nparsed=%+v", withPSI, res, parsed)
		}
	}
}

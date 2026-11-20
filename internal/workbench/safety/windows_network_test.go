package safety

import (
	"bufio"
	"encoding/json"
	"runtime"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/sylvinus/agent-vm/internal/guestos"
)

func TestWindowsPacketMACsAndHandshakeValidation(t *testing.T) {
	vmID := uuid.MustParse("11223344-5566-7788-99aa-bbccddeeff00")
	gw1, guest1 := WindowsPacketMACs(vmID)
	gw2, guest2 := WindowsPacketMACs(vmID)
	if gw1 != gw2 || guest1 != guest2 || gw1 == guest1 {
		t.Fatalf("non-deterministic or colliding MACs: gw=%s guest=%s", gw1, guest1)
	}
	if !strings.HasPrefix(gw1, "00:15:5d:") || !strings.HasPrefix(guest1, "00:15:5d:") {
		t.Fatalf("MACs do not use Hyper-V OUI 00:15:5d: gw=%s guest=%s", gw1, guest1)
	}

	profile := &guestos.WindowsProfile{VMID: vmID, GUIUserSID: "S-1-5-21-1001"}
	goodPayload, _ := json.Marshal(map[string]any{
		"network_ready": true,
		"version":       1,
		"vm_id":         vmID.String(),
		"gui_user_sid":  profile.GUIUserSID,
		"session":       "sess-1",
		"network":       "packet",
		"available":     true,
	})
	if err := readWindowsPacketReady(bufio.NewReader(strings.NewReader(string(goodPayload)+"\n")), profile); err != nil {
		t.Fatalf("valid ready handshake rejected: %v", err)
	}
	badPayload := strings.ReplaceAll(string(goodPayload), `"available":true`, `"available":false`)
	if err := readWindowsPacketReady(bufio.NewReader(strings.NewReader(badPayload+"\n")), profile); err == nil {
		t.Fatal("unavailable ready handshake accepted")
	}
	if runtime.GOOS != "windows" {
		if err := ServeWindowsPacketNetwork("/nonexistent/config.json"); err == nil {
			t.Fatal("ServeWindowsPacketNetwork unexpectedly succeeded off Windows")
		}
	}
}

package workbench

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/workbench/projects"
	"github.com/sylvinus/agent-vm/internal/workbench/safety"
)

func TestBoundaryProbeUsesGuestFilePaths(t *testing.T) {
	wire, err := json.Marshal(safety.BoundaryProbeInput(17777, "check-id", "/Users/user/Cage/private-probe", "/Users/user/work/shared-probe", "challenge"))
	if err != nil {
		t.Fatal(err)
	}
	var input struct {
		Stage     string `json:"stage"`
		Port      int    `json:"control_port"`
		Nonce     string `json:"nonce"`
		Private   string `json:"private_file"`
		Shared    string `json:"shared_file"`
		Challenge string `json:"challenge"`
	}
	if err := json.Unmarshal(wire, &input); err != nil {
		t.Fatal(err)
	}
	if input.Private != "/Users/user/Cage/private-probe" || input.Shared != "/Users/user/work/shared-probe" {
		t.Fatalf("Linux file probe received unexpected paths: private=%q shared=%q", input.Private, input.Shared)
	}
	if input.Stage != "boundary" || input.Port != 17777 || input.Nonce != "check-id" || input.Challenge != "challenge" {
		t.Fatalf("path conversion changed the probe identity: %+v", input)
	}
}

func TestProjectPathsRedactHostIdentityAndDeCage(t *testing.T) {
	for _, hostPath := range []string{
		"/Users/realhostuser/code/LadyBox",
		"/home/realhostuser/projects/secret-app",
	} {
		got := projects.LinuxProjectPath("/home/alex_chen", hostPath)
		if strings.Contains(got, "realhostuser") || !strings.HasPrefix(got, "/home/alex_chen/Projects/") {
			t.Fatalf("LinuxProjectPath(%q) leaked host username or missed Projects prefix: %q", hostPath, got)
		}
	}
}

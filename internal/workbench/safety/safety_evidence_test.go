package safety

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/vzengine"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func boolPtr(v bool) *bool { return &v }
func intPtr(v int) *int    { return &v }

func TestBoundaryEvidenceHelpersRejectLeaksAndMissingTelemetry(t *testing.T) {
	input := boundaryProbeInput(17777, "nonce-1", "/Users/host/.ws-private", "/Users/host/project/.ws-share", "tok")
	if input["management_host"] != vzengine.DefaultGatewayIP || input["control_port"] != 17777 {
		t.Fatalf("unexpected boundary probe input: %+v", input)
	}

	if filesystemBoundaryVerified(false, guestObservation{PrivateFile: "unreachable", SharedFile: true}, "tok:guest", "tok", false) {
		t.Fatal("unverified layout accepted")
	}
	if filesystemBoundaryVerified(true, guestObservation{PrivateFile: "readable", SharedFile: true}, "tok:guest", "tok", false) {
		t.Fatal("readable private file accepted")
	}
	if !filesystemBoundaryVerified(true, guestObservation{PrivateFile: "unreachable", SharedFile: true}, "tok:guest", "tok", false) {
		t.Fatal("valid boundary evidence rejected")
	}
	if !filesystemBoundaryVerified(true, guestObservation{PrivateFile: "unreachable", SharedFile: false}, "tok", "tok", true) {
		t.Fatal("no-host-project boundary check failed")
	}

	if issue, confirmed := hostReachIssue(guestObservation{LinkLocalConnected: boolPtr(true)}, false); !confirmed || issue == "" {
		t.Fatal("link-local access did not confirm failure")
	}
	if issue, confirmed := hostReachIssue(guestObservation{ProxyEndpointConnected: boolPtr(true), LinkLocalConnected: boolPtr(false)}, true); !confirmed || issue == "" {
		t.Fatal("direct proxy access did not confirm failure")
	}
	if issue, confirmed := hostReachIssue(guestObservation{}, true); confirmed || issue == "" {
		t.Fatal("missing Linux link-local observation should report unknown")
	}

	if issue, confirmed := dnsBypassIssue(guestObservation{DNSTCPConnected: boolPtr(true)}); !confirmed || issue == "" {
		t.Fatal("direct TCP/53 DNS access did not confirm failure")
	}
	if issue, confirmed := dnsBypassIssue(guestObservation{
		DNSUDPAttempted: true,
		DNSTCPConnected: boolPtr(false),
		DoTConnected:    boolPtr(false),
		Resolvers:       resolverObservation{Count: intPtr(1), Confined: boolPtr(false)},
	}); !confirmed || issue == "" {
		t.Fatal("unconfined resolver did not confirm failure")
	}
	if issue, confirmed := dnsBypassIssue(guestObservation{
		DNSUDPAttempted: true,
		DNSTCPConnected: boolPtr(false),
		DoTConnected:    boolPtr(false),
		Resolvers:       resolverObservation{Count: intPtr(2), Confined: boolPtr(false), Unconfined: []string{"192.168.5.2"}},
	}); !confirmed || !strings.Contains(issue, "192.168.5.2") {
		t.Fatalf("unconfined resolver did not include offending IP: %q %v", issue, confirmed)
	}
	if issue, confirmed := dnsBypassIssue(guestObservation{
		DNSUDPAttempted: true,
		DNSTCPConnected: boolPtr(false),
		DoTConnected:    boolPtr(false),
		Resolvers:       resolverObservation{Count: intPtr(1), Confined: boolPtr(true)},
	}); confirmed || issue != "" {
		t.Fatalf("clean confined DNS failed: %q %v", issue, confirmed)
	}

	reason := firstFailedCheckReason(cage.SafetyReport{
		Checks: []cage.SafetyCheck{
			{ID: "third_party_reputation", Title: "第三方 IP 信誉", State: cage.CheckFailed, Critical: false, Evidence: "机房 IP", Remedy: "更换节点"},
			{ID: "dns_transport", Title: "DNS 与解析约束", State: cage.CheckFailed, Critical: true, Evidence: "隔离环境解析器指向环境外的地址。", Remedy: "请点击「重启环境」刷新隔离 DNS。"},
		},
	})
	if !strings.Contains(reason, "DNS 与解析约束") || !strings.Contains(reason, "修复建议：请点击「重启环境」刷新隔离 DNS") {
		t.Fatalf("expected critical failure reason to prioritize critical check and include remedy, got %q", reason)
	}

	h := newSafetyHarness(t)
	h.svc.finalizeSafetyReport(&cage.SafetyReport{
		Policy: cage.SafetyPolicyVersion,
		ID:     "ev-1",
	})
	if _, err := os.Stat(filepath.Join(h.profile, "last-safety-report.json")); err != nil {
		t.Fatalf("last-safety-report.json not written: %v", err)
	}
	snap := h.svc.SafetySnapshot()
	if snap.Report == nil || snap.Report.ID != "ev-1" {
		t.Fatalf("unexpected report snapshot: %+v", snap)
	}
	_ = strings.Contains
	_ = core.Location{}
}

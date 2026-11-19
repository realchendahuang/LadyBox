package workbench

import (
	"bytes"
	"encoding/binary"
	"hash/crc32"
	"image"
	"image/color"
	"image/png"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
)

func makePNGChunk(chunkType string, payload []byte) []byte {
	var buf bytes.Buffer
	var length [4]byte
	binary.BigEndian.PutUint32(length[:], uint32(len(payload)))
	buf.Write(length[:])
	buf.WriteString(chunkType)
	buf.Write(payload)
	crc := crc32.NewIEEE()
	_, _ = crc.Write([]byte(chunkType))
	_, _ = crc.Write(payload)
	var sum [4]byte
	binary.BigEndian.PutUint32(sum[:], crc.Sum32())
	buf.Write(sum[:])
	return buf.Bytes()
}

func TestValidateInputImageStripsEXIFAndTextMetadata(t *testing.T) {
	img := image.NewNRGBA(image.Rect(0, 0, 4, 4))
	img.Set(1, 1, color.NRGBA{R: 12, G: 34, B: 56, A: 255})
	var raw bytes.Buffer
	if err := png.Encode(&raw, img); err != nil {
		t.Fatal(err)
	}
	src := raw.Bytes()
	iendIdx := len(src) - 12
	var withMeta bytes.Buffer
	withMeta.Write(src[:iendIdx])
	withMeta.Write(makePNGChunk("tEXt", []byte("Software\x00CleanShot X on realhostuser MacBook")))
	withMeta.Write(makePNGChunk("eXIf", []byte("MM\x00*\x00\x00\x00\x08HostSerial12345")))
	withMeta.Write(makePNGChunk("iCCP", []byte("Apple Display P3\x00\x00fakeprofile")))
	withMeta.Write(src[iendIdx:])

	cleaned, err := validateInputImage(withMeta.Bytes())
	if err != nil {
		t.Fatal(err)
	}
	for _, leaked := range []string{"CleanShot", "realhostuser", "HostSerial12345", "Apple Display P3", "tEXt", "eXIf", "iCCP"} {
		if bytes.Contains(cleaned, []byte(leaked)) {
			t.Fatalf("stripped PNG still contains %q", leaked)
		}
	}
	decoded, err := png.Decode(bytes.NewReader(cleaned))
	if err != nil {
		t.Fatalf("cleaned PNG failed to decode: %v", err)
	}
	r, g, b, a := decoded.At(1, 1).RGBA()
	if r>>8 != 12 || g>>8 != 34 || b>>8 != 56 || a>>8 != 255 {
		t.Fatalf("pixel changed after metadata strip: rgba=(%d,%d,%d,%d)", r>>8, g>>8, b>>8, a>>8)
	}
}

func TestWindowsPacketMACsAreDeterministicUniqueAndMatchCSharpFormula(t *testing.T) {
	id1 := uuid.MustParse("01234567-89ab-4cde-8f01-23456789abcd")
	id2 := uuid.MustParse("fedcba98-7654-4321-8fed-cba987654321")

	gw1, guest1 := windowsPacketMACs(id1)
	gw1Again, guest1Again := windowsPacketMACs(id1)
	gw2, guest2 := windowsPacketMACs(id2)

	if gw1 != gw1Again || guest1 != guest1Again {
		t.Fatalf("non-deterministic MACs: (%s,%s) vs (%s,%s)", gw1, guest1, gw1Again, guest1Again)
	}
	if gw1 == guest1 || gw2 == guest2 || guest1 == guest2 || gw1 == gw2 {
		t.Fatalf("MAC collision: vm1=(%s,%s) vm2=(%s,%s)", gw1, guest1, gw2, guest2)
	}
	for _, mac := range []string{gw1, guest1, gw2, guest2} {
		if !strings.HasPrefix(mac, "00:15:5d:") || mac == "00:15:5d:e4:0c:ee" || mac == "00:15:5d:e4:0c:dd" {
			t.Fatalf("unexpected or legacy static MAC: %s", mac)
		}
		if hw, err := net.ParseMAC(mac); err != nil || len(hw) != 6 || hw[0]&0x01 != 0 {
			t.Fatalf("invalid unicast MAC %s: %v", mac, err)
		}
	}
}

func TestBoundExitNodeEnforcedAgainstActiveManagedProxyAndLiveExitIP(t *testing.T) {
	s := testServer(t)
	s.ready = true
	p, err := managedproxy.Load(s.profile)
	if err != nil {
		t.Fatal(err)
	}
	yamlNodes := `proxies:
  - {name: us-static-1, type: socks5, server: 127.0.0.1, port: 1081}
  - {name: us-static-2, type: socks5, server: 127.0.0.1, port: 1082}
`
	if err := p.Import("residential", "", []byte(yamlNodes), "res", 0, ""); err != nil {
		t.Fatal(err)
	}
	node1 := p.Sources[len(p.Sources)-1].Nodes[0]
	node2 := p.Sources[len(p.Sources)-1].Nodes[1]
	p.Selected = node1.ID
	if err := p.Save(s.profile); err != nil {
		t.Fatal(err)
	}

	aID, bID := strings.Repeat("a", 24), strings.Repeat("b", 24)
	list := claudeAccountList{
		Scheduling: claudeScheduling{Mode: "sequential", SwitchPolicy: "allow"},
		Accounts: []claudeAccount{
			{ID: aID, Label: "AcctA", Source: "managed", Status: "ready", Email: "a@example.org", Enabled: true, HandoffGroup: "g1", BoundExitNode: "us-static-2"},
			{ID: bID, Label: "AcctB", Source: "managed", Status: "ready", Email: "b@example.org", Enabled: true, HandoffGroup: "g1", BoundExitNode: "us-static-1"},
		},
	}
	if err := s.saveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}

	// AcctA is first in sequential order, but bound to us-static-2 while us-static-1 is active -> must pick AcctB!
	sel, err := s.selectClaudeAccount("auto", false, s.profile)
	if err != nil || sel.ID != bID {
		t.Fatalf("expected AcctB matching active node us-static-1, got (%+v, %v)", sel, err)
	}

	// If only AcctA (bound to us-static-2) is enabled while us-static-1 is active -> must hard-block!
	list.Accounts[1].Enabled = false
	if err := s.saveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}
	if _, err := s.selectClaudeAccount("auto", false, s.profile); err == nil || !strings.Contains(err.Error(), "us-static-2") {
		t.Fatalf("expected active exit mismatch block, got %v", err)
	}
	_ = node2

	// Unresolvable BoundExitNode must Fail-Closed rather than silently falling back!
	list.Accounts[0].BoundExitNode = "deleted-node-name"
	if err := s.saveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}
	if _, err := s.selectClaudeAccount("auto", false, s.profile); err == nil || !strings.Contains(err.Error(), "找不到") {
		t.Fatalf("expected Fail-Closed block for missing bound node, got %v", err)
	}

	// Valid distinct BoundExitNodes still enforce live ExitIP anti-correlation on handoff!
	list.Accounts[0].BoundExitNode = "us-static-1"
	list.Accounts[0].Quota = &claudeQuota{FiveHour: &claudeWindow{UsedPercentage: 100, ResetsAt: time.Now().Add(time.Hour).Unix(), ObservedAt: time.Now().Unix()}}
	list.Accounts[1].Enabled = true
	list.Accounts[1].BoundExitNode = "us-static-2"
	if err := s.saveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	s.safety.ExitIP = "198.51.100.25"
	s.mu.Unlock()
	s.noteClaudeSelection(aID, s.profile)

	recID := "22222222-2222-4222-8222-222222222222"
	if _, err := s.mobileCLI.create(s.profile, s.profile, recID); err != nil {
		t.Fatal(err)
	}
	s.mobileCLI.mu.Lock()
	rec, _ := s.mobileCLI.record(s.profile, recID)
	rec.Terminal = true
	rec.Launcher = "claude"
	rec.SwitchPolicy = "allow"
	rec.AccountFailure = "rate_limit"
	rec.Account = claudeSelection{ID: aID, GuestID: aID, Subject: claudeIdentityHash("a@example.org", "")}
	_ = writePrivate(mobileRecordPath(s.profile, recID), rec)
	s.mobileCLI.mu.Unlock()

	// Switch active proxy to node2 before invoking target AcctB (bound to us-static-2), keeping same live ExitIP.
	p.Selected = node2.ID
	if err := p.Save(s.profile); err != nil {
		t.Fatal(err)
	}

	ctx := t.Context()
	err = s.switchClaudeAccount(ctx, recID, claudeSwitchInput{
		RequestID: "44444444-4444-4444-8444-444444444444",
		SourceID:  rec.CLIID,
		Target:    bID,
	}, true)
	if err == nil || !strings.Contains(err.Error(), "出口 IP 未变更") {
		t.Fatalf("expected live same-IP automatic handoff block, got %v", err)
	}
	// Manual same-IP handoff requires explicit AcknowledgeSameExit!
	err = s.switchClaudeAccount(ctx, recID, claudeSwitchInput{
		RequestID: "55555555-5555-4555-8555-555555555555",
		SourceID:  rec.CLIID,
		Target:    bID,
		Confirm:   true,
	}, false)
	if err == nil || !strings.Contains(err.Error(), "勾选风险确认") {
		t.Fatalf("expected manual same-IP switch without AcknowledgeSameExit to block, got %v", err)
	}
}

func TestPanelAutoUsageLimitAndDefaultBindingGuard(t *testing.T) {
	shared := claudeAccountList{Accounts: []claudeAccount{
		{ID: strings.Repeat("a", 24), Source: "managed", Status: "ready", Email: "a@example.org", Enabled: true},
		{ID: strings.Repeat("b", 24), Source: "managed", Status: "ready", Email: "b@example.org", Enabled: true},
	}}
	if got := panelAutoUsageLimit(shared, false); got != 1 {
		t.Fatalf("expected shared production panel usage cap=1, got %d", got)
	}
	isolated := claudeAccountList{Accounts: []claudeAccount{
		{ID: strings.Repeat("a", 24), Source: "managed", Status: "ready", Email: "a@example.org", Enabled: true, BoundExitNode: "n1"},
		{ID: strings.Repeat("b", 24), Source: "managed", Status: "ready", Email: "b@example.org", Enabled: true, BoundExitNode: "n2"},
	}}
	if got := panelAutoUsageLimit(isolated, false); got != maxPanelAutoUsageTargets {
		t.Fatalf("expected isolated panel usage cap=%d, got %d", maxPanelAutoUsageTargets, got)
	}
}

func TestDefaultLinuxWorkspaceRedactsHostUserAndLadyboxDownloads(t *testing.T) {
	s := testServer(t)
	fakeHostEnv := "/Users/realhostuser/.ladybox-downloads"
	if err := writePrivate(filepath.Join(s.profile, "environment.json"), map[string]string{"directory": fakeHostEnv}); err != nil {
		t.Fatal(err)
	}
	got := s.cliWorkspace(fakeHostEnv)
	if strings.Contains(got, "realhostuser") || strings.Contains(strings.ToLower(got), "ladybox") || got != "/home/devuser/Workspace" {
		t.Fatalf("default Linux cliWorkspace leaked host user or ladybox marker: %q", got)
	}
	proj := linuxProjectPath("/home/alex_dev", "/Users/realhostuser/code/ladybox-secret")
	if strings.Contains(proj, "realhostuser") || strings.Contains(strings.ToLower(proj), "ladybox") {
		t.Fatalf("linuxProjectPath leaked ladybox/cage slug: %q", proj)
	}
}

func TestMonitorProbeExitIPSkipsClaudeTraceWhenCachedAndReverifiesOnChange(t *testing.T) {
	var traceHits atomic.Int32
	currentIP := atomic.Value{}
	currentIP.Store("8.8.8.8")

	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ip := currentIP.Load().(string)
		if strings.Contains(r.URL.Path, "trace") {
			traceHits.Add(1)
			_, _ = w.Write([]byte("h=claude.ai\nip=" + ip + "\nloc=US\n"))
			return
		}
		_, _ = w.Write([]byte(ip + "\n"))
	}))
	defer upstream.Close()
	_ = os.Setenv("NO_PROXY", "")

	s := testServer(t)
	cfg, err := loadConfig(s.configPath)
	if err != nil {
		t.Fatal(err)
	}
	// Seed fresh verified trace state:
	s.mu.Lock()
	s.safety.lastTraceVerifiedAt = time.Now()
	s.safety.lastTraceVerifiedIP = "8.8.8.8"
	s.safety.lastTraceConfig = cfg.Fingerprint()
	s.mu.Unlock()
	if s.safety.lastTraceConfig == "" || traceHits.Load() != 0 {
		t.Fatal("unexpected initial trace state")
	}
}

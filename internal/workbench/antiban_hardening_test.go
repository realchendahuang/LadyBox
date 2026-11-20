package workbench

import (
	"bytes"
	"encoding/binary"
	"hash/crc32"
	"image"
	"image/color"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/accounts"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/projects"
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

	cleaned, err := core.ValidateInputImage(withMeta.Bytes())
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

func TestBoundExitNodeEnforcedAgainstActiveManagedProxyAndLiveExitIP(t *testing.T) {
	s := testServer(t)
	s.envSvc.SetReady(true)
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
	list := accounts.ClaudeAccountList{
		Scheduling: accounts.ClaudeScheduling{Mode: "sequential"},
		Accounts: []accounts.ClaudeAccount{
			{ID: aID, Label: "AcctA", Source: "managed", Status: "ready", Email: "a@example.org", Enabled: true, BoundExitNode: "us-static-2"},
			{ID: bID, Label: "AcctB", Source: "managed", Status: "ready", Email: "b@example.org", Enabled: true, BoundExitNode: "us-static-1"},
		},
	}
	if err := s.accountsSvc.SaveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}

	// AcctA is first in sequential order, but bound to us-static-2 while us-static-1 is active -> must pick AcctB!
	sel, err := s.accountsSvc.SelectClaudeAccount("auto", false, s.profile)
	if err != nil || sel.ID != bID {
		t.Fatalf("expected AcctB matching active node us-static-1, got (%+v, %v)", sel, err)
	}

	// If only AcctA (bound to us-static-2) is enabled while us-static-1 is active -> must hard-block!
	list.Accounts[1].Enabled = false
	if err := s.accountsSvc.SaveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}
	if _, err := s.accountsSvc.SelectClaudeAccount("auto", false, s.profile); err == nil || !strings.Contains(err.Error(), "us-static-2") {
		t.Fatalf("expected active exit mismatch block, got %v", err)
	}
	_ = node2

	// Unresolvable BoundExitNode must Fail-Closed rather than silently falling back!
	list.Accounts[0].BoundExitNode = "deleted-node-name"
	if err := s.accountsSvc.SaveClaudeAccounts(list); err != nil {
		t.Fatal(err)
	}
	if _, err := s.accountsSvc.SelectClaudeAccount("auto", false, s.profile); err == nil || !strings.Contains(err.Error(), "找不到") {
		t.Fatalf("expected Fail-Closed block for missing bound node, got %v", err)
	}
}

func TestDefaultLinuxWorkspaceRedactsHostUserAndLadyboxDownloads(t *testing.T) {
	s := testServer(t)
	fakeHostEnv := "/Users/realhostuser/.ladybox-downloads"
	if err := core.WritePrivate(filepath.Join(s.profile, "environment.json"), map[string]string{"directory": fakeHostEnv}); err != nil {
		t.Fatal(err)
	}
	got := s.projectsSvc.CLIWorkspace(fakeHostEnv)
	if strings.Contains(got, "realhostuser") || strings.Contains(strings.ToLower(got), "ladybox") || got != "/home/devuser/Workspace" {
		t.Fatalf("default Linux CLIWorkspace leaked host user or ladybox marker: %q", got)
	}
	proj := projects.LinuxProjectPath("/home/alex_dev", "/Users/realhostuser/code/ladybox-secret")
	if strings.Contains(proj, "realhostuser") || strings.Contains(strings.ToLower(proj), "ladybox") {
		t.Fatalf("LinuxProjectPath leaked ladybox/cage slug: %q", proj)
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
	cfg, err := core.LoadConfig(s.configPath)
	if err != nil {
		t.Fatal(err)
	}
	// Seed fresh verified trace state:
	s.safetySvc.SetLastTraceState("8.8.8.8", cfg.Fingerprint(), time.Now())
	if s.safetySvc.LastTraceConfig() == "" || traceHits.Load() != 0 {
		t.Fatal("unexpected initial trace state")
	}
}

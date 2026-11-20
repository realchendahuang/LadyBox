package env

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kballard/go-shellquote"
	"golang.org/x/crypto/ssh"
	"golang.org/x/sync/errgroup"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/host"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

type macSSHFixture struct {
	h               *testHarness
	resourceTicks   atomic.Uint32
	resourceFailure atomic.Bool
}

func newMacSSHFixture(t *testing.T, handler func(ssh.Channel, string) (uint32, bool)) *macSSHFixture {
	t.Helper()
	if _, err := os.Stat(core.SSHExecutable()); err != nil {
		t.Skip("OpenSSH is unavailable")
	}
	h := newTestHarness(t, func(d *Deps) {
		d.MacOSGuest = &guestos.MacOSProfile{Instance: "mac", User: "devuser"}
	})
	fixture := &macSSHFixture{h: h}

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	_, key, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(key)
	if err != nil {
		t.Fatal(err)
	}
	config := &ssh.ServerConfig{NoClientAuth: true}
	config.AddHostKey(signer)
	if err = os.MkdirAll(h.svc.InstanceDir(), 0700); err != nil {
		t.Fatal(err)
	}
	identity, err := ssh.MarshalPrivateKey(key, "resource-fixture")
	if err != nil {
		t.Fatal(err)
	}
	if err = os.MkdirAll(filepath.Join(h.svc.profile, "state", "lima", "_config"), 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(h.svc.profile, "state", "lima", "_config", "user"), pem.EncodeToMemory(identity), 0600); err != nil {
		t.Fatal(err)
	}
	for name, value := range map[string]string{
		"state/lima/mac/ssh.config": fmt.Sprintf("Port %d\nUser devuser\n", listener.Addr().(*net.TCPAddr).Port),
		"macos-known-hosts":         "cage-macos " + string(ssh.MarshalAuthorizedKey(signer.PublicKey())),
	} {
		if err = os.WriteFile(filepath.Join(h.svc.profile, name), []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err = core.WritePrivate(filepath.Join(h.svc.InstanceDir(), "cage-running.json"), map[string]int{"pid": os.Getpid()}); err != nil {
		t.Fatal(err)
	}

	var active errgroup.Group
	acceptDone := make(chan struct{})
	go func() {
		defer close(acceptDone)
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			active.Go(func() error {
				server, channels, requests, err := ssh.NewServerConn(conn, config)
				if err != nil {
					_ = conn.Close()
					return nil
				}
				defer server.Close()
				go ssh.DiscardRequests(requests)
				for incoming := range channels {
					channel, reqs, err := incoming.Accept()
					if err != nil {
						return nil
					}
					for req := range reqs {
						if req.Type != "exec" {
							_ = req.Reply(true, nil)
							continue
						}
						var command struct{ Command string }
						if ssh.Unmarshal(req.Payload, &command) != nil {
							_ = req.Reply(false, nil)
							break
						}
						_ = req.Reply(true, nil)
						go ssh.DiscardRequests(reqs)
						status := fixture.execute(channel, command.Command, handler)
						_, _ = channel.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{status}))
						break
					}
					_ = channel.Close()
				}
				return nil
			})
		}
	}()
	t.Cleanup(func() {
		h.svc.SetClosing(true)
		_ = listener.Close()
		<-acceptDone
		_ = active.Wait()
	})
	return fixture
}

func (f *macSSHFixture) execute(channel ssh.Channel, command string, handler func(ssh.Channel, string) (uint32, bool)) uint32 {
	if handler != nil {
		if status, handled := handler(channel, command); handled {
			return status
		}
	}
	args, err := shellquote.Split(command)
	if err != nil {
		return 1
	}
	if strings.HasPrefix(command, "exec /bin/bash --noprofile --norc -c ") {
		command = args[len(args)-1]
	}
	if strings.HasPrefix(command, "exec "+macCLIInstall+"/bin/python3 -I -c ") {
		if f.resourceFailure.Load() {
			_, _ = fmt.Fprintln(channel, `{}`)
			return 0
		}
		ticks := f.resourceTicks.Add(10)
		_ = json.NewEncoder(channel).Encode(macOSResourceSample{
			Version:   1,
			Total:     4 << 30,
			Available: 2 << 30,
			Free:      1 << 30,
			Inactive:  1 << 30,
			CPUs:      2,
			Boot:      10,
			CPUTicks:  [4]uint32{ticks, 10, 80 + ticks, 0},
		})
		return 0
	}
	return 0
}

func TestMacOSResourceSaveUsesGuestMinimumAndPreservesOtherData(t *testing.T) {
	oldMemory, oldCPUs := host.MemGiB, host.CPUs
	t.Cleanup(func() { host.MemGiB, host.CPUs = oldMemory, oldCPUs })
	host.MemGiB = func() int { return 24 }
	host.CPUs = func() int { return 10 }
	t.Setenv("AGENT_VM_HOST_SHARE", "2")

	h := newTestHarness(t, func(d *Deps) {
		d.MacOSGuest = &guestos.MacOSProfile{Instance: "mac", User: "cage"}
	})
	if err := os.MkdirAll(h.svc.InstanceDir(), 0700); err != nil {
		t.Fatal(err)
	}
	configuration := []byte("os: Darwin\nmemory: 4GiB\ncpus: 2\n")
	if err := os.WriteFile(filepath.Join(h.svc.InstanceDir(), "lima.yaml"), configuration, 0600); err != nil {
		t.Fatal(err)
	}
	network, _ := os.ReadFile(h.svc.configPath)

	for _, body := range []string{
		`{"allocation":{"memory_gib":2,"cpus":2}}`,
		`{"allocation":{"memory_gib":4,"cpus":1}}`,
		`{"allocation":{"memory_gib":13,"cpus":2}}`,
	} {
		if response := h.req(http.MethodPost, "/api/environment/resources", h.svc.origin, body, true, true); response.Code == http.StatusOK {
			t.Fatalf("accepted invalid macOS allocation %s", body)
		}
	}

	response := h.req(http.MethodPost, "/api/environment/resources", h.svc.origin, `{"allocation":{"memory_gib":6,"cpus":3}}`, true, true)
	if response.Code != http.StatusOK {
		t.Fatalf("save failed %d %s", response.Code, response.Body.String())
	}
	allocation, err := cage.LoadResourceAllocation(h.svc.configPath)
	if err != nil || allocation.MemoryGiB != 6 || allocation.CPUs != 3 {
		t.Fatalf("saved allocation %+v %v", allocation, err)
	}
	for filename, want := range map[string][]byte{
		h.svc.configPath:                                network,
		filepath.Join(h.svc.InstanceDir(), "lima.yaml"): configuration,
	} {
		got, err := os.ReadFile(filename)
		if err != nil || string(got) != string(want) {
			t.Fatalf("save changed unrelated file %s", filename)
		}
	}

	response = h.req(http.MethodGet, "/api/environment/resources", "", "", true, true)
	var status ResourceStatusResponse
	if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &status) != nil ||
		status.Runtime != "vz-macos" || status.MemoryPolicy != "fixed" ||
		status.MinMemoryGiB != 4 || status.MemoryGiB != 6 || status.Observation != nil {
		t.Fatalf("status mismatch %d %s", response.Code, response.Body.String())
	}

	h.svc.op.Lock()
	response = h.req(http.MethodPost, "/api/environment/resources", h.svc.origin, `{"allocation":{"automatic":true}}`, true, true)
	h.svc.op.Unlock()
	if response.Code != http.StatusConflict {
		t.Fatalf("resource save raced lifecycle operation: %d", response.Code)
	}

	if err = core.WritePrivate(cage.ResourceAllocationPath(h.svc.configPath), cage.ResourceAllocation{MemoryGiB: 2, CPUs: 1}); err != nil {
		t.Fatal(err)
	}
	h.safety.paused = true
	response = h.req(http.MethodPost, "/api/environment/resources", h.svc.origin, `{}`, true, true)
	if response.Code != http.StatusOK {
		t.Fatalf("apply restart failed: %d %s", response.Code, response.Body.String())
	}
	job := awaitJobIdle(t, &h.svc.jobs)
	if !strings.Contains(job.Error, "至少需要") || !h.safety.NetworkPaused() {
		t.Fatalf("invalid saved limit passed restart validation: %+v", job)
	}
}

func TestMacOSResourceSamplesKeepUnknownCPUAndResetAcrossBoots(t *testing.T) {
	sample := macOSResourceSample{
		Version:   1,
		Total:     4 << 30,
		Available: 2 << 30,
		Free:      1 << 30,
		Inactive:  1 << 30,
		CPUs:      2,
		CPUTicks:  [4]uint32{10, 10, 80, 0},
		Boot:      10,
	}
	data, _ := json.Marshal(sample)
	if _, err := parseMacOSResourceSample(data, 4<<30, 2); err != nil {
		t.Fatal(err)
	}
	observer := macOSResourceObserver{}
	now := time.Now()
	first := observer.observation(sample, now)
	if first["cpu_percent"].(*float64) != nil {
		t.Fatal("first CPU sample was fabricated")
	}
	if _, ok := first["pressure"]; ok {
		t.Fatal("unavailable pressure was reported as observed")
	}
	sample.CPUTicks = [4]uint32{20, 20, 100, 0}
	second := observer.observation(sample, now.Add(4*time.Second))
	if value := second["cpu_percent"].(*float64); value == nil || *value != 50 {
		t.Fatalf("CPU delta=%v", value)
	}
	sample.Boot++
	if observer.observation(sample, now.Add(8*time.Second))["cpu_percent"].(*float64) != nil {
		t.Fatal("CPU carried across guest restart")
	}
	sample.Boot--
	if observer.observation(sample, now.Add(30*time.Second))["cpu_percent"].(*float64) != nil {
		t.Fatal("CPU carried across stale observation")
	}
	for _, change := range []func(*macOSResourceSample){
		func(s *macOSResourceSample) { s.Total = 8 << 30 },
		func(s *macOSResourceSample) { s.CPUs = 4 },
		func(s *macOSResourceSample) { s.Available = 5 << 30 },
		func(s *macOSResourceSample) { s.Inactive = 3 << 30 },
		func(s *macOSResourceSample) { s.Boot = 0 },
	} {
		invalid := sample
		change(&invalid)
		data, _ = json.Marshal(invalid)
		if _, err := parseMacOSResourceSample(data, 4<<30, 2); err == nil {
			t.Fatal("inconsistent guest metrics accepted")
		}
	}
}

func TestMacOSResourcesReadThroughBoundSSHAndDiscardFailures(t *testing.T) {
	guest := newMacSSHFixture(t, nil)
	if err := os.WriteFile(filepath.Join(guest.h.svc.InstanceDir(), "lima.yaml"), []byte("os: Darwin\nmemory: 4GiB\ncpus: 2\n"), 0600); err != nil {
		t.Fatal(err)
	}
	read := func() map[string]any {
		t.Helper()
		response := guest.h.req(http.MethodGet, "/api/environment/resources", "", "", true, true)
		var status map[string]any
		if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &status) != nil {
			t.Fatalf("resource HTTP response %d %s", response.Code, response.Body.String())
		}
		return status
	}
	first := read()
	if first["observation"].(map[string]any)["cpu_percent"] != nil {
		t.Fatal("first SSH sample fabricated CPU usage")
	}
	second := read()
	if second["observation"].(map[string]any)["cpu_percent"] != float64(50) {
		t.Fatalf("bound SSH samples lost CPU delta: %v", second["observation"])
	}
	guest.resourceFailure.Store(true)
	failed := read()
	if failed["observation"] != nil || failed["resource_error"] == "" {
		t.Fatalf("failed observation exposed stale metrics or hid the error: %+v", failed)
	}
}

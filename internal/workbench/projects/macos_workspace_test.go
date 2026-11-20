package projects

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kballard/go-shellquote"
	"github.com/pkg/sftp"
	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"golang.org/x/crypto/ssh"
)

// macWorkspaceGuest runs a real localhost OpenSSH server paired with the confined host SFTP server.
type macWorkspaceGuest struct {
	h         *projectsHarness
	hostPath  string
	guestPath string
	approved  atomic.Bool
	mu        sync.Mutex
	files     *sftp.Client
	command   func(ssh.Channel, string) (uint32, bool)
}

func newMacWorkspaceGuest(t *testing.T, commands ...func(ssh.Channel, string) (uint32, bool)) *macWorkspaceGuest {
	t.Helper()
	if _, err := os.Stat(core.SSHExecutable()); err != nil {
		t.Skip("OpenSSH is unavailable")
	}
	h := newProjectsHarness(t)
	h.rt.mu.Lock()
	h.rt.macosGuest = &guestos.MacOSProfile{Instance: "mac", User: "devuser"}
	h.rt.mu.Unlock()
	hostPath, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err = core.WritePrivate(filepath.Join(h.profile, "environment.json"), map[string]string{"directory": hostPath}); err != nil {
		t.Fatal(err)
	}
	h.prefs.prefs.Workspace = hostPath
	h.rt.SetReady(true)
	guest := &macWorkspaceGuest{h: h, hostPath: hostPath, guestPath: h.service.MacOSProjectPath("devuser", hostPath)}
	if len(commands) > 0 {
		guest.command = commands[0]
	}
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
	if err = os.MkdirAll(h.guest.InstanceDir(), 0700); err != nil {
		t.Fatal(err)
	}
	identity, err := ssh.MarshalPrivateKey(key, "workspace-fixture")
	if err != nil {
		t.Fatal(err)
	}
	if err = os.MkdirAll(filepath.Join(h.profile, "state", "lima", "_config"), 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(h.profile, "state", "lima", "_config", "user"), pem.EncodeToMemory(identity), 0600); err != nil {
		t.Fatal(err)
	}
	for name, value := range map[string]string{
		"state/lima/mac/ssh.config": fmt.Sprintf("Port %d\nUser devuser\n", listener.Addr().(*net.TCPAddr).Port),
		"macos-known-hosts":         "cage-macos " + string(ssh.MarshalAuthorizedKey(signer.PublicKey())),
	} {
		if err = os.WriteFile(filepath.Join(h.profile, name), []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err = core.WritePrivate(filepath.Join(h.guest.InstanceDir(), "cage-running.json"), map[string]int{"pid": os.Getpid()}); err != nil {
		t.Fatal(err)
	}
	var active sync.WaitGroup
	acceptDone := make(chan struct{})
	go func() {
		defer close(acceptDone)
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			active.Add(1)
			go func() {
				defer active.Done()
				server, channels, requests, err := ssh.NewServerConn(conn, config)
				if err != nil {
					_ = conn.Close()
					return
				}
				defer server.Close()
				go ssh.DiscardRequests(requests)
				for incoming := range channels {
					channel, requests, err := incoming.Accept()
					if err != nil {
						return
					}
					for req := range requests {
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
						go ssh.DiscardRequests(requests)
						status := guest.execute(channel, command.Command)
						_, _ = channel.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{status}))
						break
					}
					_ = channel.Close()
				}
			}()
		}
	}()
	t.Cleanup(func() {
		h.rt.SetClosing(true)
		h.service.CloseProjectShares()
		_ = listener.Close()
		<-acceptDone
		active.Wait()
	})
	return guest
}

func (g *macWorkspaceGuest) execute(channel ssh.Channel, command string) uint32 {
	if g.command != nil {
		if status, handled := g.command(channel, command); handled {
			return status
		}
	}
	args, err := shellquote.Split(command)
	if err != nil {
		return 1
	}
	if strings.HasPrefix(command, "exec /bin/bash --noprofile --norc -c ") {
		command = args[len(args)-1]
		args, err = shellquote.Split(command)
		if err != nil {
			return 1
		}
	}
	switch {
	case command == "/usr/bin/open -a /Applications/WsProjectAccess.app":
		return 0
	case strings.HasPrefix(command, "set -e;"):
		return 0
	case strings.HasPrefix(command, "exec /usr/local/libexec/ws-sshfs "):
		files, err := sftp.NewClientPipe(channel, channel)
		if err != nil {
			return 1
		}
		g.mu.Lock()
		g.files = files
		g.mu.Unlock()
		_ = files.Wait()
		return 0
	case len(args) == 5 && args[0] == macProjectAgent && args[1] == "probe":
		if !g.approved.Load() {
			return 75
		}
		g.mu.Lock()
		files := g.files
		g.mu.Unlock()
		if files == nil || args[2] != g.guestPath {
			return 1
		}
		file, err := files.Open("/" + args[3])
		if err != nil {
			return 1
		}
		body, err := io.ReadAll(file)
		_ = file.Close()
		if err != nil || string(body) != args[4] {
			return 1
		}
		fmt.Fprint(channel, "OK")
		return 0
	case strings.HasPrefix(command, "/sbin/mount |"):
		fmt.Fprintf(channel, "macfuse://3c7e13b5-dc9f-4d09-b7c3-707987db4e34 on %s (fskit, nodev, nosuid, mounted by devuser)\n", g.guestPath)
		return 0
	case strings.HasPrefix(command, "if test "):
		return 0
	default:
		fmt.Fprintln(channel.Stderr(), "unexpected fixture command")
		return 1
	}
}

func TestMacOSProjectOpenWithRequiresSSHFSCapability(t *testing.T) {
	for _, capability := range []struct {
		name   string
		output string
		want   bool
	}{
		{name: "legacy helper"},
		{name: "supported helper", output: "\nCAGE_SSHFS_OPENWITH\n", want: true},
		{name: "unrelated diagnostic", output: "unknown CAGE_SSHFS_OPENWITH option\n"},
	} {
		t.Run(capability.name, func(t *testing.T) {
			mounts := make(chan string, 1)
			guest := newMacWorkspaceGuest(t, func(channel ssh.Channel, command string) (uint32, bool) {
				if strings.Contains(command, "CAGE_SSHFS_OPENWITH") {
					fmt.Fprint(channel, capability.output)
					return 0, true
				}
				if strings.HasPrefix(command, "exec /usr/local/libexec/ws-sshfs ") {
					mounts <- command
				}
				return 0, false
			})
			guest.approved.Store(true)
			if err := guest.h.service.ensureMacOSProjectShare(guest.hostPath); err != nil {
				t.Fatal(err)
			}
			command := <-mounts
			args, err := shellquote.Split(command)
			if err != nil {
				t.Fatal(err)
			}
			found := false
			for _, arg := range args {
				if strings.HasPrefix(arg, "ws_openwith=") {
					found = true
					if arg != "ws_openwith=/Users/devuser/Library/Caches/local.ws.GuestClaudeWindow/openwith.data" {
						t.Fatalf("unexpected guest metadata path %q", arg)
					}
				}
			}
			if found != capability.want {
				t.Fatalf("OpenWith option present = %v, want %v", found, capability.want)
			}
		})
	}
}

func TestMacOSLegacyFSKitCleanupPinsRegistryIdentity(t *testing.T) {
	const id = "0x100000504"
	var guest *macWorkspaceGuest
	cleanup := make(chan string, 1)
	guest = newMacWorkspaceGuest(t, func(channel ssh.Channel, command string) (uint32, bool) {
		if strings.HasPrefix(command, "exec /bin/bash --noprofile --norc -c ") {
			args, err := shellquote.Split(command)
			if err != nil {
				return 1, true
			}
			command = args[len(args)-1]
		}
		switch {
		case strings.HasPrefix(command, "/sbin/mount |"):
			fmt.Fprintf(channel, "/dev/disk8s1 on %s (macfuse, local, nodev, nosuid, noowners, fskit, mounted by devuser)\n", guest.guestPath)
			return 0, true
		case strings.HasPrefix(command, "/usr/sbin/ioreg -r -c IOMedia "):
			fmt.Fprintln(channel, id)
			return 0, true
		case strings.HasPrefix(command, "if test "):
			cleanup <- command
			return 0, true
		}
		return 0, false
	})
	guest.approved.Store(true)
	if err := guest.h.service.ensureMacOSProjectShare(guest.hostPath); err != nil {
		t.Fatal(err)
	}
	guest.h.service.CloseProjectShares()
	var command string
	select {
	case command = <-cleanup:
	case <-time.After(time.Second):
		t.Fatal("project cleanup did not run")
	}
	if !strings.Contains(command, "ioreg -r -c IOMedia") || !strings.Contains(command, id) || !strings.Contains(command, "disk8s1") {
		t.Fatal("legacy FSKit cleanup could detach a replacement using the same BSD device")
	}
}

func TestMacOSLegacyFSKitRejectsInvalidRegistryIdentity(t *testing.T) {
	for _, value := range []string{"", "0x0", "12", "0x1; touch /tmp/invalid", "0x123\n0x124", strings.Repeat("a", 33)} {
		if _, err := macOSLegacyMountID([]byte(value)); err == nil {
			t.Fatalf("accepted invalid media identity: %q", value)
		}
	}
}

func TestMacOSMediaRegistryParserHandlesSubclassesAndLabels(t *testing.T) {
	perl, err := exec.LookPath("perl")
	if err != nil {
		t.Skip("requires the system Perl used by macOS")
	}
	for _, tc := range []struct{ name, input, want string }{
		{"regular", "+-o Media <class IOMedia, id 0x101, registered>\n    \"BSD Name\" = \"disk4s1\"\n", "0x101\n"},
		{"reused-name-subclass", "+-o Old <class IOMedia, id 0x101, registered>\n    \"BSD Name\" = \"disk3s1\"\n+-o New <class AppleAPFSMedia, id 0x202, registered>\n    \"BSD Name\" = \"disk4s1\"\n", "0x202\n"},
		{"untrusted-label", "+-o Media <class IOMedia, id 0x303, registered>\n    \"Label\" = \"<class IOMedia, id 0x999, fake>\"\n    \"BSD Name\" = \"disk4s1\"\n", "0x303\n"},
		{"missing", "+-o Media <class IOMedia, id 0x101, registered>\n    \"BSD Name\" = \"disk3s1\"\n", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			command := exec.Command(perl, "-e", macOSMediaIdentityMatch, "disk4s1")
			command.Stdin = strings.NewReader(tc.input)
			out, err := command.Output()
			if strings.ReplaceAll(string(out), "\r\n", "\n") != tc.want || (err != nil) != (tc.want == "") {
				t.Fatalf("registry identity %q, %v; want %q", out, err, tc.want)
			}
		})
	}
}

func TestMacOSDefaultWorkspaceUsesApprovedSharedProject(t *testing.T) {
	guest := newMacWorkspaceGuest(t)
	h := guest.h
	marker := filepath.Join(guest.hostPath, "keep.txt")
	if err := os.WriteFile(marker, []byte("original-host-data"), 0600); err != nil {
		t.Fatal(err)
	}
	body, _ := json.Marshal(map[string]any{"workspace": guest.hostPath, "activate": true})
	response := h.trustedRequest(http.MethodPost, "/api/projects/open", body)
	var pending OpenProjectResponse
	if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &pending) != nil || pending.Approval == "" || pending.Workspace != guest.hostPath {
		t.Fatalf("default workspace bypassed project approval: %d %s", response.Code, response.Body.String())
	}
	if h.service.IsMacOSProjectApproved(guest.hostPath) {
		t.Fatal("unapproved share was accepted")
	}
	approvalBody, _ := json.Marshal(MacOSProjectApprovalRequest{
		Workspace: guest.hostPath,
		Grant:     pending.Approval,
		Action:    "frame",
	})
	if w := h.trustedRequest(http.MethodPost, "/api/macos/project-approval", approvalBody); w.Code != http.StatusOK || h.desktop.lastReq == nil || h.desktop.lastReq.Project != guest.guestPath {
		t.Fatalf("macOS approval relay failed: code=%d req=%+v body=%s", w.Code, h.desktop.lastReq, w.Body.String())
	}
	guest.approved.Store(true)
	response = h.trustedRequest(http.MethodPost, "/api/projects/open", body)
	if response.Code != http.StatusOK || strings.Contains(response.Body.String(), "approval") || !h.service.IsMacOSProjectApproved(guest.hostPath) {
		t.Fatalf("approved default workspace failed: %d %s", response.Code, response.Body.String())
	}
	if got := h.service.CLIWorkspace(guest.hostPath); got != guest.guestPath {
		t.Fatalf("Claude cwd=%q", got)
	}
	got, err := os.ReadFile(marker)
	if err != nil || string(got) != "original-host-data" {
		t.Fatal("existing host data changed")
	}
}

func TestMacOSDefaultWorkspaceRestoresWithVisibleFailureAndRetry(t *testing.T) {
	guest := newMacWorkspaceGuest(t)
	h := guest.h
	h.service.RestoreProjectShares()
	errs := h.service.ProjectErrors()
	if len(errs) != 1 || errs[0].Path != guest.hostPath || h.service.projectShares[guest.hostPath] == nil {
		t.Fatal("default workspace restoration omitted its pending authorization")
	}
	guest.approved.Store(true)
	if _, err := h.service.ConnectProject(guest.hostPath, false); err != nil {
		t.Fatal(err)
	}
	if len(h.service.ProjectErrors()) != 0 {
		t.Fatal("successful retry retained the old project error")
	}
}

func TestMacOSProjectOpenRestoresPendingApprovalWindow(t *testing.T) {
	var activations atomic.Int32
	var activationFails atomic.Bool
	guest := newMacWorkspaceGuest(t, func(channel ssh.Channel, command string) (uint32, bool) {
		if strings.Contains(command, "/usr/bin/open -a /Applications/WsProjectAccess.app") {
			activations.Add(1)
			if activationFails.Load() {
				return 1, true
			}
			return 0, true
		}
		return 0, false
	})
	h := guest.h
	h.service.RestoreProjectShares()
	share := h.service.projectShares[guest.hostPath]
	if share == nil || share.approval == "" {
		t.Fatal("expected a pending project authorization")
	}
	grant := share.approval
	if err := h.service.EnsureProjectShare(guest.hostPath); !errors.Is(err, ErrMacOSProjectApproval) {
		t.Fatalf("background project probe: %v", err)
	}
	if activations.Load() != 0 {
		t.Fatal("background project recovery stole guest focus")
	}
	body, _ := json.Marshal(map[string]any{"workspace": guest.hostPath, "add": false})
	open := func() *httptest.ResponseRecorder {
		return h.trustedRequest(http.MethodPost, "/api/projects/open", body)
	}
	response := open()
	var pending OpenProjectResponse
	if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &pending) != nil || pending.Approval != grant || pending.Workspace != guest.hostPath {
		t.Fatalf("pending project open: %d %s", response.Code, response.Body.String())
	}
	if activations.Load() != 1 || share.detach != nil {
		t.Fatal("explicit project open did not show the pending window without approving it")
	}
	activationFails.Store(true)
	response = open()
	if response.Code == http.StatusOK || share.approval != grant || h.service.projectShares[guest.hostPath] != share || share.detach != nil {
		t.Fatal("failed window activation lost its pending grant or reported success")
	}
	activationFails.Store(false)
	guest.approved.Store(true)
	response = open()
	if response.Code != http.StatusOK || strings.Contains(response.Body.String(), "approval") || share.detach == nil {
		t.Fatalf("approved project open: %d %s", response.Code, response.Body.String())
	}
	if activations.Load() != 2 {
		t.Fatal("opening an approved project stole guest focus")
	}
}

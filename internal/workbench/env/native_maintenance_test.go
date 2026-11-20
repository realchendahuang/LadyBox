package env

import (
	"archive/tar"
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"golang.org/x/crypto/ssh"

	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func macMaintenanceKit(t *testing.T) string {
	t.Helper()
	kit := filepath.Join(t.TempDir(), "guest-os")
	for _, name := range []string{
		"Workspace Window.app/Contents/MacOS/WsGuestWindow",
		"Workspace Clipboard.app/Contents/MacOS/WsGuestClipboard",
		"project/ws-sshfs",
		"project/ws-macos-terminal",
		"native-browser/macos-native-browser.mjs",
		"native-browser/macos-browser-service.mjs",
		"native-browser/macos-browser-window.mjs",
		"register-macos-browser.sh",
		"native-browser/macos-phone-browser.mjs",
		"macos-cli.py",
		"cli_channel.py",
	} {
		filename := filepath.Join(kit, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(filename), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filename, []byte("current"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	return kit
}

func TestNativeVersionsUsesBoundTransportAndActualManifest(t *testing.T) {
	var mu sync.Mutex
	snapshot := nativeComponentSnapshot{}
	guest := newMacSSHFixture(t, func(channel ssh.Channel, command string) (uint32, bool) {
		if !strings.Contains(command, "ws-components.json") {
			return 0, false
		}
		if !strings.Contains(command, "ws-cli/bin/python3") || !strings.Contains(command, "hashlib.file_digest") {
			t.Error("version read omitted the bundled Python and actual file verification")
			return 1, true
		}
		mu.Lock()
		defer mu.Unlock()
		if err := json.NewEncoder(channel).Encode(snapshot); err != nil {
			return 1, true
		}
		return 0, true
	})
	kit := macMaintenanceKit(t)
	guest.h.svc.exe = filepath.Join(filepath.Dir(kit), "cage")
	required, err := guestos.RequiredNativeComponents(kit, guestos.MacOS)
	if err != nil {
		t.Fatal(err)
	}

	check := func(status string, installed bool) {
		t.Helper()
		response := guest.h.req(http.MethodGet, "/api/environment/versions", guest.h.svc.origin, "", true, true)
		var result struct {
			Components  ComponentVersions      `json:"components"`
			Installed   bool                   `json:"installed"`
			Tools       map[string]ToolVersion `json:"tools"`
			Maintenance struct{ Native bool }  `json:"maintenance"`
		}
		if response.Code != http.StatusOK || json.Unmarshal(response.Body.Bytes(), &result) != nil {
			t.Fatal(response.Code, response.Body.String())
		}
		if result.Components.Status != status || result.Installed != installed || !result.Maintenance.Native {
			t.Fatal(response.Body.String())
		}
		if status == "current" && result.Tools["claude"].Current != "2.1.311 (Claude Code)" {
			t.Fatal("tool version was inferred from required version")
		}
	}

	check("update_required", false)
	mu.Lock()
	snapshot.Manifest = &required.GuestManifest
	snapshot.Installed = true
	snapshot.Tools = map[string]string{"claude": "2.1.311 (Claude Code)"}
	mu.Unlock()
	check("current", true)

	mu.Lock()
	snapshot.Installed = false
	snapshot.Missing = []string{"/Applications/Workspace Clipboard.app/Contents/MacOS/WsGuestClipboard"}
	mu.Unlock()
	check("update_required", false)

	if err = os.Remove(filepath.Join(kit, "macos-cli.py")); err != nil {
		t.Fatal(err)
	}
	check("unknown", false)
}

func TestNativeMaintenanceTransfersToExistingMacIdentity(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS maintenance executes the host OpenSSH and BSD tar")
	}
	var calls atomic.Int32
	var fail atomic.Bool
	var mu sync.Mutex
	files := map[string][]byte{}
	guest := newMacSSHFixture(t, func(channel ssh.Channel, command string) (uint32, bool) {
		calls.Add(1)
		switch {
		case strings.Contains(command, "mktemp -d /private/var/tmp/ws-components."):
			if !strings.Contains(command, "devuser") {
				t.Error("missing provisioning identity")
			}
			_, _ = fmt.Fprintln(channel, "/private/var/tmp/ws-components.ABCDEFGH")
		case strings.Contains(command, "/usr/bin/tar -xf -"):
			archive := tar.NewReader(channel)
			for {
				header, err := archive.Next()
				if err == io.EOF {
					break
				}
				if err != nil {
					t.Error(err)
					return 1, true
				}
				if header.Typeflag == tar.TypeReg {
					contents, err := io.ReadAll(archive)
					if err != nil {
						t.Error(err)
						return 1, true
					}
					mu.Lock()
					files[strings.TrimPrefix(header.Name, "./")] = contents
					mu.Unlock()
				}
			}
			_, _ = io.Copy(io.Discard, channel)
		case strings.Contains(command, "maintain-macos-workbench.sh"):
			if !strings.Contains(command, "cageuser components") || !strings.Contains(command, "/Users/devuser/password") {
				t.Errorf("maintenance did not retain old provisioning/user identities: %s", command)
			}
			if fail.Load() {
				return 1, true
			}
		case strings.Contains(command, "/usr/sbin/chown -R root:wheel /private/var/tmp/ws-components.ABCDEFGH"),
			strings.Contains(command, "/bin/rm -rf /private/var/tmp/ws-components.ABCDEFGH"):
		default:
			t.Errorf("unexpected operation: %s", command)
			return 1, true
		}
		return 0, true
	})

	s := guest.h.svc
	identifier := []byte("existing-mac-identity")
	if err := os.WriteFile(filepath.Join(s.InstanceDir(), "vz-identifier"), identifier, 0600); err != nil {
		t.Fatal(err)
	}
	binding := guestos.MacOSProfile{Version: 1, Instance: "mac", User: "cageuser", MachineID: fmt.Sprintf("%x", sha256.Sum256(identifier))}
	if err := core.WritePrivate(filepath.Join(s.profile, "macos-guest.json"), binding); err != nil {
		t.Fatal(err)
	}
	kit := macMaintenanceKit(t)
	manifest, err := guestos.RequiredNativeComponents(kit, guestos.MacOS)
	if err != nil {
		t.Fatal(err)
	}
	manifestFile := filepath.Join(t.TempDir(), "manifest.json")
	if err = guestos.WriteNativeComponentManifest(manifestFile, manifest); err != nil {
		t.Fatal(err)
	}
	var logBuf bytes.Buffer
	for _, shouldFail := range []bool{true, false, false} {
		fail.Store(shouldFail)
		err = guestos.MaintainMacOSComponents(t.Context(), s.profile, kit, manifestFile, false, &logBuf, &logBuf)
		if (err != nil) != shouldFail {
			t.Fatal(err, logBuf.String())
		}
	}
	mu.Lock()
	var transferred guestos.NativeComponentManifest
	err = json.Unmarshal(files["native-components.json"], &transferred)
	phone := string(files["native-browser/macos-phone-browser.mjs"])
	mu.Unlock()
	if err != nil || transferred.Revision != manifest.Revision || phone != "current" {
		t.Fatal("new capability or manifest missing from native transfer", err)
	}
	before := calls.Load()
	if err = os.WriteFile(filepath.Join(kit, "macos-cli.py"), []byte("changed"), 0600); err != nil {
		t.Fatal(err)
	}
	if guestos.MaintainMacOSComponents(t.Context(), s.profile, kit, manifestFile, false, &logBuf, &logBuf) == nil || calls.Load() != before {
		t.Fatal("changed source was transferred after manifest selection")
	}
}

func TestNativeMaintenanceRejectsLiveTerminalsBeforeJob(t *testing.T) {
	for _, system := range []string{guestos.MacOS, guestos.Windows11} {
		t.Run(system, func(t *testing.T) {
			h := newTestHarness(t, func(d *Deps) {
				if system == guestos.MacOS {
					d.MacOSGuest = &guestos.MacOSProfile{Instance: "mac", User: "cage"}
				} else {
					d.WindowsGuest = &guestos.WindowsProfile{}
				}
			})
			h.terminals.live = true
			for _, route := range []string{"/api/environment/update", "/api/environment/tools"} {
				response := h.req(http.MethodPost, route, h.svc.origin, "{}", true, true)
				if response.Code != http.StatusConflict || !strings.Contains(response.Body.String(), "结束正在运行的终端") || h.svc.jobs.snapshot().Running {
					t.Fatal(response.Code, response.Body.String())
				}
			}
			h.terminals.live = false
			response := h.req(http.MethodPost, "/api/environment/update", h.svc.origin, "{}", true, true)
			if response.Code != http.StatusConflict || !strings.Contains(response.Body.String(), "启动并登录客机") {
				t.Fatal(response.Code, response.Body.String())
			}
		})
	}
}

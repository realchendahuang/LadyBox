package cage

import (
	"github.com/sylvinus/agent-vm/internal/guestprofile"
	"os/exec"
	"strings"
	"testing"
)

func TestConfiguredGuestScripts(t *testing.T) {
	p, e := guestprofile.New(guestprofile.Options{Username: "alex", BrowserUsername: "web", AudioName: "speaker123", AudioDescription: "USB Speakers", ExtensionName: "My Tab Layout", DisplayWidth: 1920, DisplayHeight: 1080, BrowserWidth: 1280, BrowserHeight: 720, WebGL: "disabled", Canvas: "blocked"})
	if e != nil {
		t.Fatal(e)
	}
	c := DefaultConfig()
	c.GuestProfile = p
	for name, script := range map[string]string{"setup": c.SetupScript(), "start": c.StartScript()} {
		for _, bad := range []string{"/home/devuser", "/home/webuser", "/home/cage", "User=devuser\n", "User=webuser\n", "User=cage\n", "User=cage-browser\n", "-u webuser ", "-u devuser ", "webuser ALL=", "getpwnam('devuser')", "getpwnam('webuser')", "ws_audio_out", "cage_output", "2880x1800", "--window-size=1440,900", "Browser Workspace Panes", "Cage browser panes", "--disable-webgl", "--disable-3d-apis", "--disable-reading-from-canvas", "ladybox"} {
			if strings.Contains(script, bad) {
				t.Fatalf("%s retains %q", name, bad)
			}
		}
		for _, want := range []string{"/usr/local/lib/browser-input.mjs", "User=web\n", "/home/alex", "--window-size=1280,720", "browser-panes-" + p.ExtensionSuffix, `"name": "My Tab Layout"`, "1920x1080"} {
			if !strings.Contains(script, want) {
				t.Fatalf("%s misses %q", name, want)
			}
		}
		cmd := exec.Command("bash", "-n")
		cmd.Stdin = strings.NewReader(script)
		if b, e := cmd.CombinedOutput(); e != nil {
			t.Fatalf("%s invalid: %v %s", name, e, b)
		}
	}
}

func TestVirGLProvisioningAndCustomHomes(t *testing.T) {
	p, err := guestprofile.New(guestprofile.Options{Username: "alex", BrowserUsername: "web", WorkHome: "/home/projects", BrowserHome: "/home/browsing", GPUBackend: "virgl", GraphicsBackend: "opengl"})
	if err != nil {
		t.Fatal(err)
	}
	c := DefaultConfig()
	c.GuestProfile = p
	if !strings.Contains(c.SetupScript(), "--home-dir /home/browsing") {
		t.Fatal("initial browser account does not use the selected home")
	}
	for name, script := range map[string]string{"setup": c.SetupScript(), "start": c.StartScript()} {
		dependencies := strings.Index(script, "apt-get install -y --no-install-recommends openbox")
		dri := strings.Index(script, "# CAGE_VIRGL_SETUP")
		if dependencies < 0 || dri <= dependencies {
			t.Fatalf("%s checks DRI3 before installing KasmVNC", name)
		}
		for _, want := range []string{"/home/projects", "/home/browsing", "--use-angle=gl", "/usr/bin/Xkasmvnc :77 -hw3d -drinode /dev/dri/renderD128"} {
			if !strings.Contains(script, want) {
				t.Fatalf("%s misses the configured graphics/home path %q", name, want)
			}
		}
		if p.Linux(script) != script {
			t.Fatalf("%s changes on repeated profile rendering", name)
		}
		cmd := exec.Command("bash", "-n")
		cmd.Stdin = strings.NewReader(script)
		if data, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%s invalid shell: %v %s", name, err, data)
		}
	}
}

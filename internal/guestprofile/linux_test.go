package guestprofile

import (
	"os/exec"
	"strings"
	"testing"
)

func TestLinuxAccountsAndRoles(t *testing.T) {
	p, e := New(Options{Username: "alex", BrowserUsername: "web"})
	if e != nil {
		t.Fatal(e)
	}
	s := p.Linux("User=webuser\nGroup=ws-audio\nUser=devuser\nsudo -H -u devuser cat /home/devuser/file\nsudo useradd --create-home --shell /bin/bash webuser\nwebuser ALL=(devuser) NOPASSWD: /usr/local/bin/tool\nsystemctl restart ws-browser.service\nmessage['source'] = 'webuser'\naccount = pwd.getpwnam(user)\n")
	for _, want := range []string{"User=web\n", "Group=ws-audio\n", "User=alex\n", "-u alex cat /home/alex/file", "/bin/bash web", "web ALL=(alex)", "restart ws-browser.service", "message['source'] = 'webuser'", "'devuser': 'alex', 'webuser': 'web'"} {
		if !strings.Contains(s, want) {
			t.Fatalf("missing %q", want)
		}
	}
	if p.Linux(s) != s {
		t.Fatal("rendering is not idempotent")
	}
}

func TestLinuxDimensionsAndBrowser(t *testing.T) {
	p, e := New(Options{AudioName: "speakers", AudioDescription: "My Audio", ExtensionName: "My Tabs", WebGL: "disabled", Canvas: "blocked"})
	if e != nil {
		t.Fatal(e)
	}
	s := p.Linux(`load-module module-null-sink sink_name=ws_audio_out sink_properties="device.description='Built-in Audio Analog Stereo'"
load-module module-null-sink sink_name=ws_audio_out sink_properties=device.description=Audio
set-default-source ws_audio_out.monitor
const flags = ["--no-first-run", "--window-size=1440,900"];
const directory = "/usr/local/lib/ws-panes";
{"name": "Browser Workspace Panes"}
`)
	for _, want := range []string{"sink_name=speakers", `sink_properties="device.description='My Audio'"`, "speakers.monitor", "browser-panes-" + p.ExtensionSuffix, `"name": "My Tabs"`} {
		if !strings.Contains(s, want) {
			t.Fatalf("missing %q in:\n%s", want, s)
		}
	}
	if strings.Contains(s, "Built-in Audio Analog Stereo") || strings.Contains(s, "device.description=Audio") {
		t.Fatalf("audio description template anchor remained unreplaced:\n%s", s)
	}
	for _, forbidden := range []string{"--disable-webgl", "--disable-3d-apis", "--disable-reading-from-canvas"} {
		if strings.Contains(s, forbidden) {
			t.Fatalf("rendered self-incriminating flag %q", forbidden)
		}
	}
	if p.Linux(s) != s {
		t.Fatal("browser flags duplicated")
	}
}

func TestLiteralOptionsDoNotChangeShellGrammar(t *testing.T) {
	p, e := New(Options{Username: "alpha", BrowserUsername: "beta", AudioDescription: "Desktop (USB)", ExtensionName: "Tab Tools"})
	if e != nil {
		t.Fatal(e)
	}
	s := p.Linux("sudo -u webuser true\ncat <<'PULSE'\nload-module module-null-sink sink_name=ws_audio_out sink_properties=device.description=Audio\nPULSE\n")
	cmd := exec.Command("bash", "-n")
	cmd.Stdin = strings.NewReader(s)
	if b, e := cmd.CombinedOutput(); e != nil {
		t.Fatalf("invalid generated shell: %v %s", e, b)
	}
}

func TestLinuxAudioChownAndInstallTemplateReplacement(t *testing.T) {
	p, err := New(Options{Username: "dev42", BrowserUsername: "clairew35"})
	if err != nil {
		t.Fatal(err)
	}
	tpl := "ExecStartPre=+/usr/bin/install -d -o webuser -g webuser -m 0700 /run/user/webuser-audio\nchown webuser:webuser /run/user/webuser-audio\nchown devuser:devuser /tmp/work\n"
	rendered := p.Linux(tpl)
	for _, want := range []string{
		"-o clairew35 -g clairew35 -m 0700 /run/ws-audio",
		"chown clairew35:clairew35 /run/ws-audio",
		"chown dev42:dev42 /tmp/work",
	} {
		if !strings.Contains(rendered, want) {
			t.Fatalf("missing %q in rendered:\n%s", want, rendered)
		}
	}
	if strings.Contains(rendered, "webuser-audio") {
		t.Fatalf("username leaked in audio socket path:\n%s", rendered)
	}
	if p.Linux(rendered) != rendered {
		t.Fatal("audio template rendering is not idempotent")
	}
}

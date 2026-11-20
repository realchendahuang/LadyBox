package cage

import (
	"os/exec"
	"strings"
	"testing"
)

func TestGuestScriptsSetLocalCacheDefaultsAndUserDataHook(t *testing.T) {
	c := DefaultConfig()
	setup := c.SetupScript()
	start := c.StartScript()

	for _, want := range []string{
		`UV_CACHE_DIR="${UV_CACHE_DIR:-$HOME/.cache/uv}"`,
		`PIP_CACHE_DIR="${PIP_CACHE_DIR:-$HOME/.cache/pip}"`,
		`npm_config_cache="${npm_config_cache:-$HOME/.cache/npm}"`,
		`CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$HOME/.cache/cargo-target}"`,
		`GOCACHE="${GOCACHE:-$HOME/.cache/go-build}"`,
		`GOMODCACHE="${GOMODCACHE:-$HOME/.cache/go-mod}"`,
		`/etc/bash.bashrc`,
	} {
		if !strings.Contains(start, want) {
			t.Fatalf("StartScript missing VM-local cache setting %q", want)
		}
	}

	if !strings.Contains(setup, "dpkg-query -W -f=") || !strings.Contains(setup, "/usr/local/sbin/ladybox-bind-userdata") {
		t.Fatal("SetupScript missing idempotent package check or userdata bind hook")
	}

	for name, script := range map[string]string{"setup": setup, "start": start} {
		cmd := exec.Command("bash", "-n")
		cmd.Stdin = strings.NewReader(script)
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%s invalid bash syntax: %v\n%s", name, err, out)
		}
	}
}

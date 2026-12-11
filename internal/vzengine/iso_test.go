package vzengine

import (
	"os/exec"
	"strings"
	"testing"

	"al.essio.dev/pkg/shellescape"
	"github.com/sylvinus/agent-vm/internal/mounts/spec"
)

func TestEscapeFstabField(t *testing.T) {
	got := escapeFstabField(`/home/dev/My Projects\2026` + "\t" + `dir` + "\n" + `end`)
	want := `/home/dev/My\040Projects\1342026\011dir\012end`
	if got != want {
		t.Fatalf("escapeFstabField mismatch:\n got: %q\nwant: %q", got, want)
	}
}

func TestBuildCloudInitUserDataShellEscapingAndFstabOctal(t *testing.T) {
	hostileMP := `/home/dev/Projects/My Repo $(id) ` + "`whoami`" + ` 'quoted'\tab` + "\tdir"
	cfg := &InstanceConfig{
		Name:            "test-vm",
		WorkUser:        "dev",
		WorkHome:        "/home/dev",
		AdditionalDisks: []string{"userdata-1234"},
		Mounts: []spec.Mount{
			{
				Location:   "/Users/tester/My Repo",
				MountPoint: hostileMP,
				Writable:   true,
			},
		},
	}

	userData := buildCloudInitUserData(cfg, "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITest test@host", "devbox", "0123456789abcdef0123456789abcdef", "")

	// Extract /usr/local/sbin/ladybox-vz-init script content from write_files block.
	const marker = "    content: |\n"
	idx := strings.Index(userData, marker)
	if idx < 0 {
		t.Fatalf("missing write_files content marker in user-data:\n%s", userData)
	}
	rest := userData[idx+len(marker):]
	endIdx := strings.Index(rest, "\nruncmd:\n")
	if endIdx < 0 {
		t.Fatalf("missing runcmd marker in user-data")
	}
	rawLines := strings.Split(rest[:endIdx], "\n")
	var scriptLines []string
	for _, line := range rawLines {
		scriptLines = append(scriptLines, strings.TrimPrefix(line, "      "))
	}
	script := strings.Join(scriptLines, "\n") + "\n"

	// Must be valid POSIX sh syntax.
	shCheck := exec.Command("sh", "-n")
	shCheck.Stdin = strings.NewReader(script)
	if out, err := shCheck.CombinedOutput(); err != nil {
		t.Fatalf("cloud-init script has invalid sh syntax: %v\n%s\nscript:\n%s", err, out, script)
	}

	// Hostile mount point must NEVER appear inside double quotes (which would expand $(id) / `whoami`).
	if strings.Contains(script, `"`+hostileMP) || strings.Contains(script, `$(id) "` ) {
		t.Fatalf("hostile mount point appeared in double-quoted shell context:\n%s", script)
	}
	if !strings.Contains(script, "mkdir -p -- '"+`/home/dev/Projects/My Repo $(id) `+"`whoami`"+` '"'"'quoted'"'"'\tab`+"\tdir'") {
		t.Fatalf("expected shellescape single-quoted mkdir argument in script:\n%s", script)
	}

	// /etc/fstab entry must escape spaces (\040), backslashes (\134), and tabs (\011),
	// and be shell-escaped so sh evaluates zero command substitutions.
	wantTag := MountTag("/Users/tester/My Repo", hostileMP)
	wantEscapedMP := escapeFstabField(hostileMP)
	wantFstabLine := wantTag + " " + wantEscapedMP + " virtiofs rw,nofail 0 0"
	wantPrintfArg := shellescape.Quote(wantFstabLine)
	if !strings.Contains(script, "printf '%s\\n' "+wantPrintfArg+" >> /etc/fstab") {
		t.Fatalf("expected shell-quoted fstab printf %q in script:\n%s", wantPrintfArg, script)
	}
	// Execute the printf expression under sh to prove $(id) / `whoami` are never expanded
	// and the emitted /etc/fstab line matches wantFstabLine byte-for-byte.
	out, err := exec.Command("sh", "-c", "printf '%s' "+wantPrintfArg).CombinedOutput()
	if err != nil {
		t.Fatalf("sh evaluation of printf arg failed: %v (%s)", err, out)
	}
	if string(out) != wantFstabLine {
		t.Fatalf("emitted /etc/fstab line mismatch:\n got: %q\nwant: %q", string(out), wantFstabLine)
	}
}

package projects

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestGitOverrideSafelyQuotesSpacesAndShellMetacharacters(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX bash execution test")
	}
	if _, err := exec.LookPath("bash"); err != nil {
		t.Skip("bash not available")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not available")
	}

	cases := []struct {
		label string
		name  string
		email string
	}{
		{
			label: "space in author name",
			name:  "Alice Smith",
			email: "alice.smith@users.noreply.github.com",
		},
		{
			label: "shell injection payload",
			name:  `O'Brien $(touch "$HOME/pwned"); echo boom`,
			email: `dev+$(touch "$HOME/pwned2")@example.com`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.label, func(t *testing.T) {
			h := newProjectsHarness(t)
			h.rt.SetReady(true)
			fakeHome := t.TempDir()
			var capturedScript string
			h.guest.guestControlFn = func(ctx context.Context, script, domain string) ([]byte, error) {
				if domain != "projects" {
					t.Fatalf("unexpected domain: %q", domain)
				}
				capturedScript = script
				cmd := exec.CommandContext(ctx, "/bin/bash", "--noprofile", "--norc", "-c", script)
				cmd.Env = []string{
					"HOME=" + fakeHome,
					"PATH=" + os.Getenv("PATH"),
				}
				return cmd.CombinedOutput()
			}

			body, _ := json.Marshal(GitOverrideRequest{
				Name:  tc.name,
				Email: tc.email,
			})
			w := h.request(http.MethodPost, "/api/projects/git-override", h.origin, string(body), true)
			if w.Code != http.StatusOK {
				t.Fatalf("status=%d body=%s script=\n%s", w.Code, w.Body.String(), capturedScript)
			}
			if !strings.Contains(capturedScript, `mktemp "$HOME/.agent-vm.env.XXXXXX"`) || !strings.Contains(capturedScript, `trap 'rm -f "$tmp"' EXIT`) {
				t.Fatalf("expected mktemp in $HOME with EXIT trap, got:\n%s", capturedScript)
			}

			// Source ~/.agent-vm.env under both /bin/bash and /bin/sh and verify
			// values round-trip verbatim without executing any embedded commands.
			for _, shell := range []string{"/bin/bash", "/bin/sh"} {
				probe := exec.Command(shell, "-c", `. "$HOME/.agent-vm.env" && printf '%s\0%s\0%s\0%s' "$GIT_AUTHOR_NAME" "$GIT_AUTHOR_EMAIL" "$GIT_COMMITTER_NAME" "$GIT_COMMITTER_EMAIL"`)
				probe.Env = []string{
					"HOME=" + fakeHome,
					"PATH=" + os.Getenv("PATH"),
				}
				out, err := probe.CombinedOutput()
				if err != nil {
					t.Fatalf("%s source failed: %v\noutput=%s", shell, err, string(out))
				}
				parts := strings.Split(string(out), "\x00")
				if len(parts) != 4 {
					t.Fatalf("%s unexpected output parts: %q", shell, parts)
				}
				if parts[0] != tc.name || parts[1] != tc.email || parts[2] != tc.name || parts[3] != tc.email {
					t.Fatalf("%s round-trip mismatch: got=%q want=(%q, %q)", shell, parts, tc.name, tc.email)
				}
			}

			for _, marker := range []string{"pwned", "pwned2"} {
				if _, err := os.Stat(filepath.Join(fakeHome, marker)); !os.IsNotExist(err) {
					t.Fatalf("shell injection executed: %s exists", marker)
				}
			}
			leftovers, _ := filepath.Glob(filepath.Join(fakeHome, ".agent-vm.env.*"))
			if len(leftovers) != 0 {
				t.Fatalf("mktemp leftovers in $HOME: %v", leftovers)
			}
		})
	}
}

func TestGitOverrideNonDefaultAccountDoesNotTouchGlobalEnv(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX bash execution test")
	}
	if _, err := exec.LookPath("bash"); err != nil {
		t.Skip("bash not available")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not available")
	}

	h := newProjectsHarness(t)
	h.rt.SetReady(true)
	fakeHome := t.TempDir()
	globalEnv := filepath.Join(fakeHome, ".agent-vm.env")
	const initialGlobal = "export GIT_AUTHOR_NAME='Default User'\n"
	if err := os.WriteFile(globalEnv, []byte(initialGlobal), 0600); err != nil {
		t.Fatal(err)
	}

	var capturedScript string
	h.guest.guestControlFn = func(ctx context.Context, script, _ string) ([]byte, error) {
		capturedScript = script
		cmd := exec.CommandContext(ctx, "/bin/bash", "--noprofile", "--norc", "-c", script)
		cmd.Env = []string{
			"HOME=" + fakeHome,
			"PATH=" + os.Getenv("PATH"),
		}
		return cmd.CombinedOutput()
	}

	const acctID = "0123456789abcdef01234567"
	body, _ := json.Marshal(GitOverrideRequest{
		AccountID: acctID,
		Name:      "Scoped Bot",
		Email:     "scoped@example.com",
	})
	w := h.request(http.MethodPost, "/api/projects/git-override", h.origin, string(body), true)
	if w.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
	if strings.Contains(capturedScript, ".agent-vm.env") {
		t.Fatalf("non-default account script must not touch .agent-vm.env:\n%s", capturedScript)
	}
	var resp GitOverrideResponse
	if err := json.Unmarshal(w.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	wantTarget := "~/.local/share/workbench/claude-accounts/" + acctID + "/gitconfig"
	if resp.Target != wantTarget {
		t.Fatalf("target=%q want=%q", resp.Target, wantTarget)
	}
	afterGlobal, err := os.ReadFile(globalEnv)
	if err != nil || string(afterGlobal) != initialGlobal {
		t.Fatalf("global .agent-vm.env modified: %q (%v)", string(afterGlobal), err)
	}
	acctCfg := filepath.Join(fakeHome, ".local/share/workbench/claude-accounts", acctID, "gitconfig")
	out, err := exec.Command("git", "config", "--file", acctCfg, "--get", "user.name").CombinedOutput()
	if err != nil || strings.TrimSpace(string(out)) != "Scoped Bot" {
		t.Fatalf("scoped gitconfig user.name=%q err=%v", string(out), err)
	}
}

func TestGitOverrideReturnsErrorWhenHostRecordWriteFails(t *testing.T) {
	h := newProjectsHarness(t)
	h.rt.SetReady(true)
	h.guest.guestControlFn = func(context.Context, string, string) ([]byte, error) {
		return nil, nil
	}
	// Block core.WritePrivate by creating a directory at the target file path.
	if err := os.MkdirAll(filepath.Join(h.profile, "git-identity-override.json"), 0700); err != nil {
		t.Fatal(err)
	}
	body, _ := json.Marshal(GitOverrideRequest{
		Name:  "Alice Smith",
		Email: "alice@example.com",
	})
	w := h.request(http.MethodPost, "/api/projects/git-override", h.origin, string(body), true)
	if w.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 when host persistence fails, got %d: %s", w.Code, w.Body.String())
	}
}

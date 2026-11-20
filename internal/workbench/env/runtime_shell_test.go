package env

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestGuestScriptWithZshMiseInitialization(t *testing.T) {
	zsh, err := exec.LookPath("zsh")
	if err != nil {
		t.Skip("zsh unavailable")
	}
	if _, err := os.Stat(core.SSHExecutable()); err != nil {
		t.Skip("OpenSSH unavailable")
	}
	home := t.TempDir()
	initScript := `[ -n "$(declare -f command_not_found_handler)" ] && true
command_not_found_handler() { return 127; }
`
	if err := os.WriteFile(filepath.Join(home, ".zshenv"), []byte(initScript), 0600); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name, script, output string
		fail                 bool
	}{
		{"resize-lock", "set -eu\nexport DISPLAY=:78\nexec 9>\"$HOME/resize.lock\"\nprintf '%s\\n' \"single ' quote\" 'literal $HOME'\n", "single ' quote\nliteral $HOME\n", false},
		{"script-failure", "printf before-failure\nexit 7\n", "", true},
	}

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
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

	go func() {
		for range cases {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			server, channels, requests, err := ssh.NewServerConn(conn, config)
			if err != nil {
				_ = conn.Close()
				continue
			}
			go ssh.DiscardRequests(requests)
			for incoming := range channels {
				channel, reqs, err := incoming.Accept()
				if err != nil {
					break
				}
				for request := range reqs {
					if request.Type != "exec" {
						_ = request.Reply(false, nil)
						continue
					}
					var command struct{ Command string }
					if err := ssh.Unmarshal(request.Payload, &command); err != nil {
						_ = request.Reply(false, nil)
						break
					}
					_ = request.Reply(true, nil)
					cmd := exec.Command(zsh, "-c", command.Command)
					cmd.Dir = home
					cmd.Env = []string{"HOME=" + home, "ZDOTDIR=" + home, "PATH=/usr/bin:/bin"}
					cmd.Stdin, cmd.Stdout, cmd.Stderr = channel, channel, channel.Stderr()
					status := uint32(0)
					if err := cmd.Run(); err != nil {
						status = 1
						var exit *exec.ExitError
						if errors.As(err, &exit) {
							status = uint32(exit.ExitCode())
						}
					}
					_, _ = channel.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{status}))
					break
				}
				_ = channel.Close()
			}
			_ = server.Close()
		}
	}()

	h := newTestHarness(t)
	dir := filepath.Join(h.svc.profile, "state", "lima", cage.InstanceName(h.svc.profile, h.svc.EnvironmentDir()))
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	clientConfig := fmt.Sprintf("Host *\n HostName 127.0.0.1\n Port %d\n User cage\n StrictHostKeyChecking no\n UserKnownHostsFile %s\n", listener.Addr().(*net.TCPAddr).Port, os.DevNull)
	if err := os.WriteFile(filepath.Join(dir, "ssh.config"), []byte(clientConfig), 0600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			out, err := h.svc.Guest(ctx, tc.script)
			if (err != nil) != tc.fail || string(out) != tc.output {
				t.Fatalf("guest returned %q, %v", out, err)
			}
		})
	}
}

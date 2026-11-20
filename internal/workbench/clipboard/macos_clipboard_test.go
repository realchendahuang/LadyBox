package clipboard

import (
	"context"
	"encoding/json"
	"io"
	"os/exec"
	"slices"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/guestos"
)

func TestMacOSClipboardUsesBoundGUIAgent(t *testing.T) {
	rt := newFakeRuntime(t)
	rt.macProfile = &guestos.MacOSProfile{Instance: "mac", User: "guestdev"}
	guest := &fakeGuestExecutor{
		sshTarget: "guestdev",
		sshCmdFn: func(ctx context.Context, args ...string) *exec.Cmd {
			return exec.CommandContext(ctx, "ssh", args...)
		},
	}
	svc := New(Deps{Runtime: rt, Guest: guest})

	selected := []string{"/tmp/中文 ' $(touch unexpected).txt"}
	for _, operation := range []string{"stream", "import", "export", "request"} {
		cmd, source, err := svc.clipboardCommand(context.Background(), operation, clipboardFileSelection{Paths: selected, User: "guest"})
		if err != nil || cmd.Err != nil || source != "guest" {
			t.Fatalf("%s transport: %v", operation, err)
		}
		command := cmd.Args[len(cmd.Args)-1]
		if command != "exec '/Applications/Workspace Clipboard.app/Contents/MacOS/WsGuestClipboard' --client "+operation ||
			!slices.Contains(cmd.Args, "guestdev") || slices.Contains(cmd.Args, "root") || strings.Contains(command, selected[0]) {
			t.Fatalf("%s escaped its fixed guest transport", operation)
		}
		if operation == "export" {
			data, _ := io.ReadAll(cmd.Stdin)
			var actual []string
			if json.Unmarshal(data, &actual) != nil || !slices.Equal(actual, selected) {
				t.Fatal("file selections did not travel as stdin JSON")
			}
		}
	}
	for _, item := range []struct{ operation, user string }{
		{"execute", "guest"},
		{"export", "root"},
		{"export", "cage-browser"},
	} {
		if _, _, err := svc.clipboardCommand(context.Background(), item.operation, clipboardFileSelection{User: item.user}); err == nil {
			t.Fatalf("accepted %s for %s", item.operation, item.user)
		}
	}
}

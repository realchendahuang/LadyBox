package cli

import (
	"os"
	"testing"

	"github.com/sylvinus/agent-vm/internal/vzengine"
)

func TestMain(m *testing.M) {
	os.Setenv("TMPDIR", "/tmp")
	if vzengine.RunDaemon(os.Args[1:]) {
		return
	}
	os.Exit(m.Run())
}

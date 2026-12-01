package cli

import (
	"os"
	"runtime"
	"testing"

	"github.com/sylvinus/agent-vm/internal/vzengine"
)

func TestMain(m *testing.M) {
	if runtime.GOOS == "darwin" {
		os.Setenv("TMPDIR", "/tmp")
	}
	if vzengine.RunDaemon(os.Args[1:]) {
		return
	}
	os.Exit(m.Run())
}

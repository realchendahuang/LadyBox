// Command agent-vm runs AI coding agents in an isolated Apple Silicon Linux VM
// backed by internal/vzengine (Apple Virtualization.framework).
package main

import (
	"os"
	"strings"

	"github.com/sylvinus/agent-vm/internal/cli"
	"github.com/sylvinus/agent-vm/internal/vzengine"
)

var extraPath string

func main() {
	if p := os.Getenv("PATH"); extraPath != "" && !strings.HasPrefix(p, extraPath+string(os.PathListSeparator)) {
		os.Setenv("PATH", extraPath+string(os.PathListSeparator)+p)
	}
	// Launch native macOS VZ daemon when invoked as `<self> vz-hostagent <instance>`.
	if vzengine.RunDaemon(os.Args[1:]) {
		return
	}
	os.Exit(cli.Main(os.Args[1:], cli.Stdio()))
}

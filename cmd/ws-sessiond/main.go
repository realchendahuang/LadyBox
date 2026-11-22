// Command ws-sessiond is the unified static Go control-plane daemon running
// inside the Debian 13 guest VM, serving NDJSON RPC requests over stdio (SSH)
// or a local Unix domain socket.
package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"github.com/sylvinus/agent-vm/internal/guestd"
)

func main() {
	stdio := flag.Bool("stdio", true, "Serve NDJSON RPC over stdin/stdout")
	sock := flag.String("socket", "", "Serve NDJSON RPC over a Unix domain socket path")
	flag.Parse()

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	var err error
	if *sock != "" {
		err = guestd.ServeUnix(ctx, *sock)
	} else if *stdio {
		err = guestd.ServeStream(ctx, os.Stdin, os.Stdout)
	} else {
		err = fmt.Errorf("specify --stdio or --socket")
	}
	if err != nil && ctx.Err() == nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

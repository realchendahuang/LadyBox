// Command ws-sessiond is the unified static Go control-plane daemon running
// inside the Debian 13 guest VM, serving NDJSON RPC, loopback TCP forwarding,
// and reverse HostBridge over native AF_VSOCK (plus legacy --stdio/--socket).
package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"github.com/sylvinus/agent-vm/internal/guestd"
)

const daemonShutdownTimeout = 3 * time.Second

func main() {
	stdio := flag.Bool("stdio", false, "Serve NDJSON RPC over stdin/stdout")
	sock := flag.String("socket", "", "Serve NDJSON RPC over a Unix domain socket path")
	vsockRPC := flag.Uint("vsock-rpc", 0, "Serve NDJSON RPC over AF_VSOCK port (e.g. 9001)")
	vsockDial := flag.Uint("vsock-dial", 0, "Serve loopback TCP forwarding over AF_VSOCK port (e.g. 9002)")
	vsockPTY := flag.Uint("vsock-pty", 0, "Serve interactive PTY sessions over AF_VSOCK port (e.g. 9003)")
	vsockBridge := flag.Uint("vsock-hostbridge", 0, "Forward guest 127.0.0.1:<port> over AF_VSOCK to host HostBridge (e.g. 18970)")
	vsockMaintBridge := flag.Uint("vsock-maintbridge", 0, "Forward guest 127.0.0.1:<port> over AF_VSOCK to host MaintBridge (e.g. 18961)")
	vsockBrowserOpen := flag.Uint("vsock-browseropen", 0, "Forward guest 127.0.0.1:<port> over AF_VSOCK to host browser-open bridge (e.g. 18971)")
	flag.Parse()

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	// Native AF_VSOCK daemon mode (systemd ws-sessiond.service).
	if *vsockRPC > 0 || *vsockDial > 0 || *vsockPTY > 0 || *vsockBridge > 0 || *vsockMaintBridge > 0 || *vsockBrowserOpen > 0 {
		var wg sync.WaitGroup
		errCh := make(chan error, 6)
		if *vsockRPC > 0 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if err := guestd.ServeVsockRPC(ctx, uint32(*vsockRPC)); err != nil && ctx.Err() == nil {
					errCh <- fmt.Errorf("vsock-rpc: %w", err)
				}
			}()
		}
		if *vsockDial > 0 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if err := guestd.ServeVsockDial(ctx, uint32(*vsockDial)); err != nil && ctx.Err() == nil {
					errCh <- fmt.Errorf("vsock-dial: %w", err)
				}
			}()
		}
		if *vsockPTY > 0 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if err := guestd.ServeVsockPTY(ctx, uint32(*vsockPTY)); err != nil && ctx.Err() == nil {
					errCh <- fmt.Errorf("vsock-pty: %w", err)
				}
			}()
		}
		if *vsockBridge > 0 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if err := guestd.ServeVsockHostBridge(ctx, int(*vsockBridge), uint32(*vsockBridge)); err != nil && ctx.Err() == nil {
					fmt.Fprintf(os.Stderr, "vsock-hostbridge: %v\n", err)
				}
			}()
		}
		if *vsockMaintBridge > 0 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if err := guestd.ServeVsockHostBridge(ctx, int(*vsockMaintBridge), uint32(*vsockMaintBridge)); err != nil && ctx.Err() == nil {
					fmt.Fprintf(os.Stderr, "vsock-maintbridge: %v\n", err)
				}
			}()
		}
		if *vsockBrowserOpen > 0 {
			wg.Add(1)
			go func() {
				defer wg.Done()
				if err := guestd.ServeVsockHostBridge(ctx, int(*vsockBrowserOpen), uint32(*vsockBrowserOpen)); err != nil && ctx.Err() == nil {
					fmt.Fprintf(os.Stderr, "vsock-browseropen: %v\n", err)
				}
			}()
		}
		done := make(chan struct{})
		go func() {
			wg.Wait()
			close(done)
		}()
		waitShutdown := func(exitCode int) {
			stop()
			select {
			case <-done:
			case <-time.After(daemonShutdownTimeout):
				fmt.Fprintln(os.Stderr, "ws-sessiond: graceful shutdown timed out; forcing exit")
			}
			if exitCode != 0 {
				os.Exit(exitCode)
			}
		}
		select {
		case err := <-errCh:
			fmt.Fprintln(os.Stderr, err)
			waitShutdown(1)
			return
		case <-ctx.Done():
			waitShutdown(0)
			return
		case <-done:
			return
		}
	}

	var err error
	if *sock != "" {
		err = guestd.ServeUnix(ctx, *sock)
	} else if *stdio || flag.NFlag() == 0 {
		err = guestd.ServeStream(ctx, os.Stdin, os.Stdout)
	} else {
		err = fmt.Errorf("specify --stdio, --socket, or --vsock-* flags")
	}
	if err != nil && ctx.Err() == nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

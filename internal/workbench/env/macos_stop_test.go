package env

import (
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"al.essio.dev/pkg/shellescape"

	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
)

func TestMacOSExplicitStopReleasesProxyAfterGuestStops(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("launchd proxy lifecycle")
	}
	for _, failGuest := range []bool{false, true} {
		t.Run(fmt.Sprintf("guest_failure_%t", failGuest), func(t *testing.T) {
			bin := t.TempDir()
			marker := filepath.Join(bin, "proxy-stopped")
			t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
			launcher := "#!/bin/sh\nif [ \"$1\" = bootout ]; then printf stopped > " + shellescape.Quote(marker) + "; fi\nexit 0\n"
			if err := os.WriteFile(filepath.Join(bin, "launchctl"), []byte(launcher), 0700); err != nil {
				t.Fatal(err)
			}
			exe := filepath.Join(bin, "cage")
			code := 0
			if failGuest {
				code = 1
			}
			if err := os.WriteFile(exe, []byte(fmt.Sprintf("#!/bin/sh\nexit %d\n", code)), 0700); err != nil {
				t.Fatal(err)
			}

			h := newTestHarness(t, func(d *Deps) {
				d.MacOSGuest = &guestos.MacOSProfile{User: "cage", Instance: "mac"}
				d.Exe = exe
			})
			h.svc.SetReady(true)
			if err := os.MkdirAll(managedproxy.Dir(h.svc.profile), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(managedproxy.Dir(h.svc.profile), "managed-service.plist"), []byte("isolated test service"), 0600); err != nil {
				t.Fatal(err)
			}

			response := h.req(http.MethodPost, "/api/stop", h.svc.origin, `{}`, true, true)
			job := awaitJobIdle(t, &h.svc.jobs)
			if response.Code != http.StatusOK || (job.Error != "") != failGuest {
				t.Fatalf("stop response %d, job %+v", response.Code, job)
			}
			_, err := os.Stat(marker)
			if failGuest && !os.IsNotExist(err) || !failGuest && err != nil {
				t.Fatalf("proxy cleanup must follow successful guest shutdown: %v", err)
			}
		})
	}
}

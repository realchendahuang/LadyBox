package env

import (
	"fmt"
	"sync"
	"testing"
)

func TestRuntimeGettersAndSettersAreRaceFree(t *testing.T) {
	svc := New(Deps{
		Profile:      t.TempDir(),
		ConfigPath:   "/tmp/config.json",
		Exe:          "/usr/local/bin/cage",
		Origin:       "http://127.0.0.1:17777",
		InstanceID:   "inst-1",
		DesktopEntry: false,
	})

	var wg sync.WaitGroup
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for n := 0; n < 200; n++ {
				prof := fmt.Sprintf("/tmp/profile-%d-%d", id, n)
				svc.SetProfilePaths(prof, prof+"/config.json", fmt.Sprintf("/bin/cage-%d", n))
				svc.SetOrigin(fmt.Sprintf("http://127.0.0.1:%d", 17000+n))
				svc.SetExe(fmt.Sprintf("/usr/bin/cage-%d", n))
				svc.SetDesktopEntry(n%2 == 0)
				svc.SetReady(n%3 == 0)
				svc.SetClosing(n%5 == 0)
			}
		}(i)
	}
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for n := 0; n < 200; n++ {
				_ = svc.Profile()
				_ = svc.ConfigPath()
				_ = svc.Exe()
				_ = svc.Origin()
				_ = svc.InstanceID()
				_ = svc.IsDesktopEntry()
				_ = svc.IsReady()
				_ = svc.IsClosing()
				_ = svc.ToolsNetworkAllowed()
				_ = svc.EnvironmentDir()
			}
		}()
	}
	wg.Wait()
}

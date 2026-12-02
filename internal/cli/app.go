package cli

import (
	"os"
	"path/filepath"
	"sync"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/paths"
	"github.com/sylvinus/agent-vm/internal/state"
	"github.com/sylvinus/agent-vm/internal/ui"
	"github.com/sylvinus/agent-vm/internal/vm"
	"github.com/sylvinus/agent-vm/internal/vmname"
)

// app is what the commands work with.
type app struct {
	io             IO
	ui             *ui.UI
	state          state.Dir
	privateStorage []string
	names          vmname.Limit
	cageProfile    string

	backOnce sync.Once
	newBack  func() (vm.Backend, error)
	back     vm.Backend
	backErr  error
}

// backend is created lazily on first use.
func (e *app) backend() (vm.Backend, error) {
	return e.readOnlyBackend()
}

// readOnlyBackend initializes and returns the VM backend.
func (e *app) readOnlyBackend() (vm.Backend, error) {
	e.backOnce.Do(func() { e.back, e.backErr = e.newBack() })
	return e.back, e.backErr
}

// absOr is p made absolute, as it is when that cannot be done: a relative
// folder would defeat the checks that compare locations.
func absOr(p string) string {
	if abs, err := filepath.Abs(p); err == nil {
		return abs
	}
	return p
}

// LimaHome is where VMs are stored (kept under state/lima for compatibility
// with existing user instances). AGENT_VM_LIMA_HOME overrides it, made
// absolute.
func LimaHome(st state.Dir) string {
	if h := os.Getenv("AGENT_VM_LIMA_HOME"); h != "" {
		return paths.Host(absOr(h))
	}
	return st.Path("lima")
}

func newApp(io IO) (*app, error) {
	st, err := state.Default()
	if err != nil {
		return nil, err
	}
	u := ui.New()
	u.Stderr = io.Stderr
	e := &app{io: io, ui: u, state: st}
	// Names that fit this machine's socket paths (a long home, a long user
	// name): cut in their folder part, not refused.
	e.names = vmname.Limit(vm.MaxName(LimaHome(st)))
	if config := os.Getenv(cage.ConfigEnv); config != "" {
		e.cageProfile = filepath.Dir(config)
		e.privateStorage, err = cage.StoragePrivatePaths(filepath.Dir(config))
		if err != nil {
			return nil, err
		}
		e.privateStorage = append(e.privateStorage, filepath.Dir(config))
	}
	e.newBack = func() (vm.Backend, error) {
		return vm.NewLima(LimaHome(st), string(st))
	}
	return e, nil
}

func (e *app) instanceName(dir string) string {
	if e.cageProfile != "" {
		return cage.InstanceName(e.cageProfile, dir)
	}
	return e.names.Name(dir)
}

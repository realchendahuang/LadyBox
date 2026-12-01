package vm

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/sylvinus/agent-vm/internal/paths"
	"github.com/sylvinus/agent-vm/internal/vmname"
	"github.com/sylvinus/agent-vm/internal/vzengine"
)

// Lima is the macOS-native Virtualization.framework VM backend implementing
// vm.Backend via internal/vzengine (retaining the Lima struct name so callers
// remain source-compatible while zero Lima code is linked).
type Lima struct {
	engine *vzengine.Engine
	home   string
}

var (
	limaHomeMu   sync.Mutex
	limaHomeSet  string
	userLimaHome string
)

// MaxName is the longest VM name whose sockets fit under home.
func MaxName(home string) int {
	stable := os.Getenv("CAGE_LOGICAL_LIMA_HOME")
	return int(vmname.HomeLimit(home, stable != "" && filepath.Clean(home) == filepath.Clean(stable)))
}

// NewLima creates a native macOS Virtualization.framework backend storing VMs under home.
func NewLima(home, stateDir string) (*Lima, error) {
	limaHomeMu.Lock()
	defer limaHomeMu.Unlock()
	if cur := os.Getenv("LIMA_HOME"); cur != limaHomeSet {
		userLimaHome = cur
	}
	if err := os.Setenv("LIMA_HOME", home); err != nil {
		return nil, err
	}
	limaHomeSet = home
	return &Lima{
		engine: vzengine.NewEngine(home, stateDir),
		home:   home,
	}, nil
}

// UserLimaHome returns the user's original LIMA_HOME before NewLima ran.
func UserLimaHome() string {
	limaHomeMu.Lock()
	defer limaHomeMu.Unlock()
	if limaHomeSet == "" {
		return os.Getenv("LIMA_HOME")
	}
	return userLimaHome
}

// Confined verifies every share is confined to its declared host folder.
func Confined(inst *Instance) error {
	if len(inst.Mounts) == 0 {
		return nil
	}
	switch inst.MountType {
	case ReverseSSHFS:
		for _, m := range inst.Mounts {
			if m.SSHFS == nil || m.SSHFS.SFTPDriver != "builtin" {
				return fmt.Errorf("%w: the share of %s is not served by the builtin SFTP server", ErrUnconfined, m.Location)
			}
		}
		return nil
	case VirtioFS:
		for _, m := range inst.Mounts {
			if strings.TrimSpace(m.Location) == "" {
				return fmt.Errorf("%w: virtiofs share has an empty host location", ErrUnconfined)
			}
			if m.SSHFS != nil && len(m.SSHFS.ReadonlyNames) > 0 {
				return fmt.Errorf("%w: virtiofs share %s cannot enforce readonlyNames", ErrUnconfined, m.Location)
			}
		}
		return nil
	default:
		return fmt.Errorf("%w: the mount type is %q, not %s or %s", ErrUnconfined, inst.MountType, ReverseSSHFS, VirtioFS)
	}
}

// LimaOverrides checks for legacy global override files under home/_config.
func LimaOverrides(home string) []string {
	var out []string
	for _, f := range []string{"default.yaml", "override.yaml"} {
		p := filepath.Join(home, vzengine.ConfigDir, f)
		if _, err := os.Lstat(p); err == nil {
			out = append(out, paths.Host(p))
		}
	}
	return out
}

func toInstance(st *vzengine.InstanceState) *Instance {
	out := &Instance{
		Name:            st.Name,
		Dir:             st.Dir,
		CPUs:            st.CPUs,
		Memory:          st.Memory,
		Disk:            st.Disk,
		SSHLocalPort:    st.SSHLocalPort,
		SSHPortConfig:   st.SSHPortConfig,
		SSHAddress:      st.SSHAddress,
		SSHConfig:       st.SSHConfig,
		VMType:          st.VMType,
		Arch:            st.Arch,
		MountType:       st.MountType,
		Mounts:          st.Mounts,
		AdditionalDisks: st.AdditionalDisks,
		ConfigErr:       st.ConfigErr,
		Orphaned:        st.Orphaned,
	}
	switch st.Status {
	case "Running":
		out.Status = Running
	case "Stopped":
		out.Status = Stopped
	default:
		out.Status = Broken
	}
	return out
}

func (l *Lima) List(ctx context.Context) ([]*Instance, error) {
	items, err := l.engine.List(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]*Instance, 0, len(items))
	for _, it := range items {
		out = append(out, toInstance(it))
	}
	return out, nil
}

func (l *Lima) Get(ctx context.Context, name string) (*Instance, error) {
	st, err := l.engine.Get(ctx, name)
	if err != nil {
		if errors.Is(err, vzengine.ErrNotFound) {
			return nil, fmt.Errorf("%w: %s", ErrNotFound, name)
		}
		return nil, err
	}
	return toInstance(st), nil
}

func (l *Lima) Create(ctx context.Context, name, template string, s Settings, log io.Writer) error {
	var candidates []vzengine.ImageCandidate
	if template == "template:debian-13" || template == "" {
		c, err := resolveDebianImages()
		if err != nil {
			return err
		}
		candidates = c
	}
	opts := vzengine.CreateOpts{
		CPUs:       s.CPUs,
		MemoryGiB:  s.MemoryGiB,
		DiskGiB:    s.DiskGiB,
		Candidates: candidates,
	}
	if s.UserDataDisk != nil && strings.TrimSpace(*s.UserDataDisk) != "" {
		diskName := strings.TrimSpace(*s.UserDataDisk)
		opts.UserDataDisk = diskName
		opts.ExtraBootScript = userDataProvisionScript(diskName, currentGuestProfile())
	}
	if s.SSHLocalPort != nil {
		opts.SSHLocalPort = *s.SSHLocalPort
	}
	if s.Mounts != nil {
		opts.Mounts = *s.Mounts
	}
	err := l.engine.Create(ctx, name, opts, log)
	if errors.Is(err, vzengine.ErrNameTooLong) {
		return fmt.Errorf("%w: %v", ErrNameTooLong, err)
	}
	return err
}

func (l *Lima) Clone(ctx context.Context, from, to string) error {
	err := l.engine.Clone(ctx, from, to)
	if errors.Is(err, vzengine.ErrNotFound) {
		return fmt.Errorf("%w: %s", ErrNotFound, from)
	}
	if errors.Is(err, vzengine.ErrNameTooLong) {
		return fmt.Errorf("%w: %v", ErrNameTooLong, err)
	}
	return err
}

func (l *Lima) Edit(ctx context.Context, name string, s Settings) error {
	err := l.engine.Edit(ctx, name, vzengine.EditOpts{
		CPUs:         s.CPUs,
		MemoryGiB:    s.MemoryGiB,
		DiskGiB:      s.DiskGiB,
		UserDataDisk: s.UserDataDisk,
		SSHLocalPort: s.SSHLocalPort,
		Mounts:       s.Mounts,
		MountType:    s.MountType,
	})
	if errors.Is(err, vzengine.ErrNotFound) {
		return fmt.Errorf("%w: %s", ErrNotFound, name)
	}
	return err
}

func (l *Lima) Start(ctx context.Context, name string, log io.Writer) error {
	inst, err := l.Get(ctx, name)
	if err != nil {
		return err
	}
	if err := Confined(inst); err != nil {
		return err
	}
	return l.engine.Start(ctx, name, log)
}

func (l *Lima) Stop(ctx context.Context, name string) error {
	err := l.engine.Stop(ctx, name)
	if errors.Is(err, vzengine.ErrNotFound) {
		return fmt.Errorf("%w: %s", ErrNotFound, name)
	}
	return err
}

// Suspend saves live VM memory state via Apple VZ for 1-2s instant resume.
func (l *Lima) Suspend(ctx context.Context, name string) error {
	return l.engine.Suspend(ctx, name)
}

func (l *Lima) Delete(ctx context.Context, name string) error {
	return l.engine.Delete(ctx, name)
}

func (l *Lima) Shell(ctx context.Context, name string, o ShellOpts) (int, error) {
	return l.engine.Shell(ctx, name, vzengine.ShellRequest{
		Workdir:     o.Workdir,
		Args:        o.Args,
		Stdin:       o.Stdin,
		Stdout:      o.Stdout,
		Stderr:      o.Stderr,
		Interactive: o.Interactive,
	})
}

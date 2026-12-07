package managedproxy

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"strconv"
)

// ConfirmStopped performs no cleanup. launchd retains its plist even after
// bootout, so an existing plist needs a service lookup.
func ConfirmStopped(ctx context.Context, profile string) error {
	path := servicePath(profile)
	if _, err := os.Lstat(path); os.IsNotExist(err) {
		return nil
	} else if err != nil {
		return err
	}
	name := "gui/" + strconv.Itoa(os.Getuid()) + "/" + label(profile)
	err := exec.CommandContext(ctx, "/bin/launchctl", "print", name).Run()
	var exit *exec.ExitError
	if errors.As(err, &exit) && exit.ExitCode() == 113 {
		return nil
	} // service not found
	return errors.New("无法确认此配置的代理进程已经退出")
}

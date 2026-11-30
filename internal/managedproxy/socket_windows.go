//go:build windows

package managedproxy

import (
	"errors"
	"os"
	"path/filepath"
	"unsafe"

	"golang.org/x/sys/windows"
)

func socketTempDir() string { return "" }

func windowsCurrentSID() (*windows.SID, error) {
	u, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return nil, err
	}
	return u.User.Sid, nil
}

func verifyWindowsPrivateObject(path string, checkDACL bool) error {
	sid, err := windowsCurrentSID()
	if err != nil {
		return err
	}
	flags := windows.SECURITY_INFORMATION(windows.OWNER_SECURITY_INFORMATION)
	if checkDACL {
		flags |= windows.DACL_SECURITY_INFORMATION
	}
	sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, flags)
	if err != nil {
		return err
	}
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(sd)))
	owner, _, err := sd.Owner()
	if err != nil || owner == nil || !windows.EqualSid(owner, sid) {
		return errors.New("proxy control socket is not owned by the current user")
	}
	if !checkDACL {
		return nil
	}
	acl, _, err := sd.DACL()
	if err != nil || acl == nil || acl.AceCount == 0 {
		return errors.New("proxy control socket has no usable access restriction")
	}
	for i := uint32(0); i < uint32(acl.AceCount); i++ {
		var ace *windows.ACCESS_ALLOWED_ACE
		if err := windows.GetAce(acl, i, &ace); err != nil {
			return err
		}
		if ace.Header.AceType != windows.ACCESS_ALLOWED_ACE_TYPE {
			return errors.New("proxy control socket has an unsupported access rule")
		}
		principal := (*windows.SID)(unsafe.Pointer(&ace.SidStart))
		if !windows.EqualSid(principal, sid) && !principal.IsWellKnown(windows.WinLocalSystemSid) {
			return errors.New("proxy control socket is accessible to other users")
		}
	}
	return nil
}

func verifyPrivateSocketDir(dir string) error {
	info, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if !info.IsDir() || info.Mode()&(os.ModeSymlink|os.ModeIrregular) != 0 {
		return errors.New("proxy control socket directory must be a real directory")
	}
	return verifyWindowsPrivateObject(dir, true)
}

func verifySocketOwnerAndType(sockPath string) error {
	info, err := os.Lstat(sockPath)
	if err != nil {
		return err
	}
	if info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return errors.New("proxy control socket must not be a directory or symbolic link")
	}
	return verifyWindowsPrivateObject(sockPath, false)
}

func verifyControlSocket(sockPath string) error {
	if err := verifyPrivateSocketDir(filepath.Dir(sockPath)); err != nil {
		return err
	}
	info, err := os.Lstat(sockPath)
	if err != nil {
		return err
	}
	if info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return errors.New("proxy control socket must not be a directory or symbolic link")
	}
	return verifyWindowsPrivateObject(sockPath, true)
}

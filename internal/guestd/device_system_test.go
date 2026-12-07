package guestd

import (
	"os"
	"os/user"
	"path/filepath"
	"testing"
)

func TestHandleDeviceSystemResolvesWorkUserWhenRunningAsRoot(t *testing.T) {
	origProfilePath := guestProfileJSONPath
	origHomesEnvPath := userdataHomesEnvPath
	origCurrentFn := currentOSUserFn
	origLookupFn := lookupOSUserFn
	t.Cleanup(func() {
		guestProfileJSONPath = origProfilePath
		userdataHomesEnvPath = origHomesEnvPath
		currentOSUserFn = origCurrentFn
		lookupOSUserFn = origLookupFn
	})

	rootUser := &user.User{Uid: "0", Gid: "0", Username: "root", HomeDir: "/root"}
	passwd := map[string]*user.User{
		"alice":   {Uid: "1000", Gid: "1000", Username: "alice", HomeDir: "/home/alice"},
		"bob":     {Uid: "1001", Gid: "1001", Username: "bob", HomeDir: "/home/bob"},
		"devuser": {Uid: "1002", Gid: "1002", Username: "devuser", HomeDir: "/home/devuser"},
	}
	lookupOSUserFn = func(name string) (*user.User, error) {
		if u, ok := passwd[name]; ok {
			return u, nil
		}
		return nil, user.UnknownUserError(name)
	}

	t.Run("prefers_profile_json_username", func(t *testing.T) {
		dir := t.TempDir()
		guestProfileJSONPath = filepath.Join(dir, "profile.json")
		userdataHomesEnvPath = filepath.Join(dir, "userdata-homes.env")
		if err := os.WriteFile(guestProfileJSONPath, []byte(`{"username":"alice"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(userdataHomesEnvPath, []byte("WORK_USER=bob\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		currentOSUserFn = func() (*user.User, error) { return rootUser, nil }

		res := handleDeviceSystem()
		if res.Username != "alice" || res.Home != "/home/alice" {
			t.Fatalf("got username=%q home=%q, want alice /home/alice", res.Username, res.Home)
		}
	})

	t.Run("falls_back_to_userdata_homes_env", func(t *testing.T) {
		dir := t.TempDir()
		guestProfileJSONPath = filepath.Join(dir, "missing-profile.json")
		userdataHomesEnvPath = filepath.Join(dir, "userdata-homes.env")
		if err := os.WriteFile(userdataHomesEnvPath, []byte("WORK_USER=\"bob\"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		currentOSUserFn = func() (*user.User, error) { return rootUser, nil }

		res := handleDeviceSystem()
		if res.Username != "bob" || res.Home != "/home/bob" {
			t.Fatalf("got username=%q home=%q, want bob /home/bob", res.Username, res.Home)
		}
	})

	t.Run("falls_back_to_devuser", func(t *testing.T) {
		dir := t.TempDir()
		guestProfileJSONPath = filepath.Join(dir, "missing-profile.json")
		userdataHomesEnvPath = filepath.Join(dir, "missing-homes.env")
		currentOSUserFn = func() (*user.User, error) { return rootUser, nil }

		res := handleDeviceSystem()
		if res.Username != "devuser" || res.Home != "/home/devuser" {
			t.Fatalf("got username=%q home=%q, want devuser /home/devuser", res.Username, res.Home)
		}
	})

	t.Run("keeps_non_root_current_user_directly", func(t *testing.T) {
		currentOSUserFn = func() (*user.User, error) {
			return &user.User{Uid: "1005", Gid: "1005", Username: "charlie", HomeDir: "/home/charlie"}, nil
		}
		res := handleDeviceSystem()
		if res.Username != "charlie" || res.Home != "/home/charlie" {
			t.Fatalf("got username=%q home=%q, want charlie /home/charlie", res.Username, res.Home)
		}
	})
}

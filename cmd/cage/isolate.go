package main

import (
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
)

func runIsolateProfile(primaryProfileDir string, args []string) int {
	fs := flag.NewFlagSet("isolate-profile", flag.ContinueOnError)
	id := fs.String("id", "", "Dedicated listener/account identifier (1-48 chars: a-zA-Z0-9_-)")
	label := fs.String("label", "", "Optional display label for the isolated profile")
	nodeRef := fs.String("node", "", "Proxy node ID or name from the primary profile's managed proxy store")
	targetDir := fs.String("dir", "", "Target directory for the new isolated profile")
	port := fs.Int("port", 0, "Optional explicit loopback port (default: auto-allocate in 17900-17999)")
	tz := fs.String("timezone", "Etc/UTC", "Guest IANA timezone")
	loc := fs.String("locale", "en_US.UTF-8", "Guest system locale")
	lang := fs.String("lang", "en-US", "Guest browser primary language")
	baseImage := fs.String("base-image", "", "Optional pre-baked base disk image to CoW-clone into the isolated profile")
	asJSON := fs.Bool("json", false, "Print structured JSON output")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if strings.TrimSpace(*id) == "" || strings.TrimSpace(*nodeRef) == "" || strings.TrimSpace(*targetDir) == "" {
		return fail(fmt.Errorf("usage: ladybox isolate-profile --id ID --node NODE --dir TARGET_DIR [--port PORT] [--timezone TZ] [--locale LOCALE] [--lang LANG] [--base-image PATH] [--json]"))
	}
	absTarget, err := filepath.Abs(*targetDir)
	if err != nil {
		return fail(err)
	}
	store, err := managedproxy.Load(primaryProfileDir)
	if err != nil {
		return fail(err)
	}
	node, ok := store.FindByIDOrName(*nodeRef)
	if !ok {
		return fail(fmt.Errorf("未在主配置代理来源中找到节点 %q", *nodeRef))
	}
	res, err := cage.ProvisionIsolatedProfile(cage.IsolatedProfileOptions{
		PrimaryProfileDir: primaryProfileDir,
		TargetProfileDir:  absTarget,
		ListenerID:        *id,
		Label:             *label,
		NodeID:            node.ID,
		PreferredPort:     *port,
		Timezone:          *tz,
		Locale:            *loc,
		BrowserLanguage:   *lang,
		BaseImageSrc:      *baseImage,
	})
	if err != nil {
		return fail(err)
	}
	if *asJSON {
		out := map[string]any{
			"profile_dir": res.ProfileDir,
			"config_path": res.ConfigPath,
			"listener_id": res.Listener.ID,
			"port":        res.Listener.Port,
			"node_id":     res.Listener.NodeID,
			"hostname":    res.GuestProfile.Hostname,
			"username":    res.GuestProfile.Username,
		}
		if res.BaseImage != nil {
			out["base_image_clone"] = res.BaseImage
		}
		_ = json.NewEncoder(os.Stdout).Encode(out)
		return 0
	}
	fmt.Printf("Isolated profile ready: %s\n", res.ProfileDir)
	fmt.Printf("  Config:   %s\n", res.ConfigPath)
	fmt.Printf("  Listener: 127.0.0.1:%d -> node %q (%s)\n", res.Listener.Port, node.Name, node.ID)
	fmt.Printf("  Identity: hostname=%s user=%s browser=%s\n", res.GuestProfile.Hostname, res.GuestProfile.Username, res.GuestProfile.BrowserUsername)
	if res.BaseImage != nil {
		fmt.Printf("  Disk CoW: %s (%d bytes)\n", res.BaseImage.Method, res.BaseImage.Bytes)
	}
	fmt.Printf("  Launch:   LADYBOX_CONFIG=%s ladybox desktop\n", res.ConfigPath)
	return 0
}

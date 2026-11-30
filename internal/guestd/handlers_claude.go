package guestd

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

var (
	validClaudeAcctIDPattern = regexp.MustCompile(`^[0-9a-f]{24}$`)
	validChannelHashPattern  = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

func handleClaudeQuotas(req ClaudeQuotasRequest) (map[string]json.RawMessage, error) {
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return nil, errors.New("home directory unavailable")
	}
	root := filepath.Join(home, ".local/share/workbench/claude-accounts")
	now := time.Now().Unix()
	out := make(map[string]json.RawMessage)
	for _, id := range req.AccountIDs {
		if !validClaudeAcctIDPattern.MatchString(id) {
			return nil, errors.New("invalid account ID")
		}
		qPath := filepath.Join(root, id, "quota.json")
		info, err := os.Lstat(qPath)
		if err != nil || !info.Mode().IsRegular() || info.Size() > 64<<10 {
			continue
		}
		raw, err := os.ReadFile(qPath)
		if err != nil {
			continue
		}
		var parsed map[string]any
		if json.Unmarshal(raw, &parsed) != nil {
			continue
		}
		identity, _ := parsed["identity"].(string)
		seenF, ok := parsed["observed_at"].(float64)
		seen := int64(seenF)
		if len(identity) != 64 || !ok || seen <= 0 || seen > now {
			continue
		}
		filtered := map[string]any{
			"identity":    identity,
			"observed_at": seen,
		}
		hasWindow := false
		for _, key := range []string{"five_hour", "seven_day"} {
			w, ok := parsed[key].(map[string]any)
			if !ok {
				continue
			}
			used, uok := w["used_percentage"].(float64)
			resetF, rok := w["resets_at"].(float64)
			reset := int64(resetF)
			if !uok || used < 0 || used > 100 || !rok || (reset != 0 && reset <= now) {
				continue
			}
			winSeen := seen
			if ws, wsok := w["observed_at"].(float64); wsok {
				winSeen = int64(ws)
			}
			if winSeen > 0 && winSeen <= now {
				filtered[key] = map[string]any{
					"used_percentage": used,
					"resets_at":       reset,
					"observed_at":     winSeen,
				}
				hasWindow = true
			}
		}
		if hasWindow {
			if encoded, err := json.Marshal(filtered); err == nil {
				out[id] = encoded
			}
		}
	}
	return out, nil
}

func handleEnvVersions(ctx context.Context) EnvVersionsResult {
	var manifest json.RawMessage = json.RawMessage("null")
	if raw, err := os.ReadFile("/etc/workbench/components.json"); err == nil {
		var tmp map[string]any
		if json.Unmarshal(raw, &tmp) == nil {
			manifest = bytes.TrimSpace(raw)
		}
	}

	home, _ := os.UserHomeDir()
	env := append(os.Environ(),
		"DISABLE_AUTOUPDATER=1",
		"PATH="+filepath.Join(home, ".local/bin")+":"+os.Getenv("PATH"),
	)

	browser := "/usr/local/lib/workbench-browser/chromium"
	if st, err := os.Stat(browser); err != nil || st.IsDir() {
		if stChrome, cerr := os.Stat("/opt/google/chrome/google-chrome"); cerr == nil && !stChrome.IsDir() {
			browser = "/usr/bin/google-chrome-stable"
		} else {
			browser = "/usr/bin/chromium"
		}
	}

	specs := map[string][]string{
		"chromium":    {browser, "--version"},
		"claude":      {"claude", "--version"},
		"gh":          {"gh", "--version"},
		"git":         {"git", "--version"},
		"mise":        {filepath.Join(home, ".local/bin/mise"), "--version"},
		"code-server": {"code-server", "--version"},
	}
	tools := make(map[string]string, len(specs)+1)
	var (
		mu sync.Mutex
		wg sync.WaitGroup
	)
	for name, args := range specs {
		wg.Add(1)
		go func(toolName string, argv []string) {
			defer wg.Done()
			cctx, cancel := context.WithTimeout(ctx, 4*time.Second)
			cmd := exec.CommandContext(cctx, argv[0], argv[1:]...)
			cmd.Env = env
			out, err := cmd.Output()
			cancel()
			val := ""
			if err == nil {
				trimmed := strings.TrimSpace(string(out))
				if trimmed != "" {
					line := strings.SplitN(trimmed, "\n", 2)[0]
					if len(line) > 200 {
						line = line[:200]
					}
					val = strings.TrimSpace(line)
				}
			}
			mu.Lock()
			tools[toolName] = val
			mu.Unlock()
		}(name, args)
	}

	wg.Add(1)
	go func() {
		defer wg.Done()
		extVer := ""
		cctx, cancel := context.WithTimeout(ctx, 4*time.Second)
		extCmd := exec.CommandContext(cctx, "code-server", "--list-extensions", "--show-versions")
		extCmd.Env = env
		if extOut, err := extCmd.Output(); err == nil {
			for _, line := range strings.Split(string(extOut), "\n") {
				if strings.HasPrefix(strings.ToLower(strings.TrimSpace(line)), "anthropic.claude-code@") {
					if _, after, ok := strings.Cut(line, "@"); ok {
						extVer = strings.TrimSpace(after)
						if len(extVer) > 200 {
							extVer = extVer[:200]
						}
						break
					}
				}
			}
		}
		cancel()
		mu.Lock()
		tools["claude-ext"] = extVer
		mu.Unlock()
	}()
	wg.Wait()

	return EnvVersionsResult{
		Manifest: manifest,
		Tools:    tools,
	}
}

func unpackCLIChannelBundle(codeDir, hash string, bundleGzip []byte) error {
	zr, err := gzip.NewReader(bytes.NewReader(bundleGzip))
	if err != nil {
		return errors.New("invalid cli channel bundle")
	}
	defer zr.Close()
	unpacked, err := io.ReadAll(io.LimitReader(zr, 2<<20))
	if err != nil {
		return errors.New("incomplete cli channel bundle")
	}
	parts := strings.Split(string(unpacked), "\x00")
	if len(parts) != 3 {
		return errors.New("malformed cli channel bundle parts")
	}
	if err := os.MkdirAll(codeDir, 0o700); err != nil {
		return err
	}
	suffixes := []string{".py", ".resume.md", ".account-resume.md"}
	for i, sfx := range suffixes {
		dst := filepath.Join(codeDir, hash+sfx)
		if _, statErr := os.Stat(dst); statErr == nil {
			continue
		}
		tmp, err := os.CreateTemp(codeDir, ".bundle-*")
		if err != nil {
			return err
		}
		tmpName := tmp.Name()
		if _, err := tmp.WriteString(parts[i]); err != nil {
			_ = tmp.Close()
			_ = os.Remove(tmpName)
			return err
		}
		_ = tmp.Sync()
		_ = tmp.Close()
		_ = os.Chmod(tmpName, 0o600)
		if err := os.Rename(tmpName, dst); err != nil {
			_ = os.Remove(tmpName)
			return err
		}
	}
	return nil
}

func handleCLIChannel(ctx context.Context, req CLIChannelRequest) (json.RawMessage, error) {
	if !validChannelHashPattern.MatchString(req.VersionHash) {
		return nil, errors.New("invalid version_hash")
	}
	switch req.Mode {
	case "discover", "view", "active", "handoff", "rpc", "purge":
	default:
		return nil, errors.New("unsupported cli.channel mode")
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return nil, errors.New("home unavailable")
	}
	codeDir := filepath.Join(home, ".local/share/workbench/cli-channel-code")
	pyPath := filepath.Join(codeDir, req.VersionHash+".py")
	if _, err := os.Stat(pyPath); err != nil {
		if len(req.BundleGzip) == 0 {
			return nil, errors.New("bundle_missing")
		}
		if err := unpackCLIChannelBundle(codeDir, req.VersionHash, req.BundleGzip); err != nil {
			return nil, err
		}
	}

	pyExe := "/usr/bin/python3"
	if _, err := os.Stat(pyExe); err != nil {
		if found, lerr := exec.LookPath("python3"); lerr == nil {
			pyExe = found
		}
	}
	runCtx, cancel := context.WithTimeout(ctx, 14*time.Second)
	defer cancel()
	cmd := exec.CommandContext(runCtx, pyExe, "-I", pyPath, req.Mode, "-")
	cmd.Env = append(os.Environ(), "PATH="+filepath.Join(home, ".local/bin")+":/usr/local/bin:/usr/bin:/bin")
	cmd.Stdin = bytes.NewReader(req.Input)
	stdout := &boundedBuffer{limit: 4 << 20}
	stderr := &boundedBuffer{limit: 64 << 10}
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	if err := cmd.Run(); err != nil {
		return nil, errors.New("cli_channel_exec_failed")
	}
	raw := bytes.TrimSpace(stdout.buf.Bytes())
	var check any
	if len(raw) == 0 || json.Unmarshal(raw, &check) != nil {
		return nil, errors.New("cli_channel_invalid_json")
	}
	return json.RawMessage(raw), nil
}

package guestd

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"os"
	"os/user"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func writeFakeProcTree(t *testing.T, withPSI bool) string {
	t.Helper()
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "sys", "kernel", "random"), 0o755); err != nil {
		t.Fatal(err)
	}
	meminfo := `MemTotal:        8192000 kB
MemFree:         2048000 kB
MemAvailable:    5120000 kB
Buffers:          123456 kB
SwapTotal:       2097148 kB
SwapFree:        1048576 kB
`
	vmstat := `nr_free_pages 512000
oom_kill 2
balloon_inflate 262144
balloon_deflate 131072
`
	stat := `cpu  1000 50 400 8000 100 10 20 30 0 0
cpu0 500 25 200 4000 50 5 10 15 0 0
`
	bootID := "12345678-1234-1234-1234-1234567890ab\n"

	if err := os.WriteFile(filepath.Join(root, "meminfo"), []byte(meminfo), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "vmstat"), []byte(vmstat), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "stat"), []byte(stat), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "sys", "kernel", "random", "boot_id"), []byte(bootID), 0o644); err != nil {
		t.Fatal(err)
	}
	if withPSI {
		if err := os.MkdirAll(filepath.Join(root, "pressure"), 0o755); err != nil {
			t.Fatal(err)
		}
		psi := "some avg10=1.25 avg60=0.40 avg300=0.05 total=98765\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n"
		if err := os.WriteFile(filepath.Join(root, "pressure", "memory"), []byte(psi), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func TestSampleResourcesFromProcMatchesCageParseResources(t *testing.T) {
	procDir := writeFakeProcTree(t, true)
	res, err := sampleResourcesFromProc(procDir, 4096)
	if err != nil {
		t.Fatalf("sampleResourcesFromProc failed: %v", err)
	}

	if res.MemTotalBytes != 8192000<<10 {
		t.Fatalf("MemTotalBytes=%d, want %d", res.MemTotalBytes, uint64(8192000<<10))
	}
	if res.MemAvailableBytes != 5120000<<10 {
		t.Fatalf("MemAvailableBytes=%d, want %d", res.MemAvailableBytes, uint64(5120000<<10))
	}
	if res.SwapTotalBytes != 2097148<<10 || res.SwapFreeBytes != 1048576<<10 {
		t.Fatalf("unexpected swap: total=%d free=%d", res.SwapTotalBytes, res.SwapFreeBytes)
	}
	if res.OOMKills != 2 {
		t.Fatalf("OOMKills=%d, want 2", res.OOMKills)
	}
	if res.BalloonBytes != 512<<20 {
		t.Fatalf("BalloonBytes=%d, want %d", res.BalloonBytes, uint64(512<<20))
	}
	if res.MemoryStallPercent != 1.25 {
		t.Fatalf("MemoryStallPercent=%v, want 1.25", res.MemoryStallPercent)
	}
	if res.BootID != "12345678-1234-1234-1234-1234567890ab" {
		t.Fatalf("BootID=%q", res.BootID)
	}
	// cpu: 1000+50+400+8000+100+10+20+30 = 9610, idle: 8000+100 = 8100
	if res.CPUTotal != 9610 || res.CPUIdle != 8100 {
		t.Fatalf("CPU total=%d idle=%d, want 9610/8100", res.CPUTotal, res.CPUIdle)
	}
	for _, wantLine := range []string{
		"MemTotal: 8192000",
		"MemAvailable: 5120000",
		"SwapTotal: 2097148",
		"SwapFree: 1048576",
		"oom_kill 2",
		"balloon_inflate 262144",
		"balloon_deflate 131072",
		"some avg10=1.25",
		"cpu  1000 50 400 8000 100 10 20 30 0 0",
		"boot 12345678-1234-1234-1234-1234567890ab",
		"page_size 4096",
	} {
		if !strings.Contains(res.Raw, wantLine) {
			t.Fatalf("Raw output missing %q:\n%s", wantLine, res.Raw)
		}
	}

	// Verify graceful handling when /proc/pressure/memory is absent.
	noPSIDir := writeFakeProcTree(t, false)
	noPSI, err := sampleResourcesFromProc(noPSIDir, 4096)
	if err != nil {
		t.Fatalf("sampleResourcesFromProc without PSI failed: %v", err)
	}
	if noPSI.MemoryStallPercent != 0 {
		t.Fatalf("expected 0 stall without PSI, got %v", noPSI.MemoryStallPercent)
	}

	// Verify invalid balloon counters (deflate > inflate) fail cleanly.
	if err := os.WriteFile(filepath.Join(noPSIDir, "vmstat"), []byte("oom_kill 0\nballoon_inflate 10\nballoon_deflate 20\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := sampleResourcesFromProc(noPSIDir, 4096); err == nil {
		t.Fatal("expected error for invalid balloon counters")
	}
}

func TestPrepareSuspendWithDropCachesAndPermissionIgnore(t *testing.T) {
	procDir := writeFakeProcTree(t, true)
	dropPath := filepath.Join(t.TempDir(), "drop_caches")
	if err := os.WriteFile(dropPath, nil, 0o600); err != nil {
		t.Fatal(err)
	}

	synced := false
	res, err := prepareSuspendWith(func() { synced = true }, dropPath, procDir, 4096)
	if err != nil {
		t.Fatalf("prepareSuspendWith failed: %v", err)
	}
	if !synced || !res.Synced || !res.CachesDropped {
		t.Fatalf("unexpected prepareSuspend result: synced=%v res=%+v", synced, res)
	}
	gotDrop, err := os.ReadFile(dropPath)
	if err != nil || string(gotDrop) != "3\n" {
		t.Fatalf("expected drop_caches to receive \"3\\n\", got %q (err=%v)", string(gotDrop), err)
	}
	if res.MemTotalBytes != 8192000<<10 || res.MemAvailableBytes != 5120000<<10 || res.BalloonBytes != 512<<20 {
		t.Fatalf("unexpected memory/balloon stats: %+v", res)
	}

	// Read-only drop_caches (non-root scenario) must silently ignore EACCES.
	roPath := filepath.Join(t.TempDir(), "drop_caches_ro")
	if err := os.WriteFile(roPath, nil, 0o444); err != nil {
		t.Fatal(err)
	}
	roRes, err := prepareSuspendWith(func() {}, roPath, procDir, 4096)
	if err != nil {
		t.Fatalf("expected read-only drop_caches error to be ignored, got %v", err)
	}
	if !roRes.Synced || roRes.CachesDropped {
		t.Fatalf("expected Synced=true CachesDropped=false on EACCES, got %+v", roRes)
	}
	if roRes.MemAvailableBytes != 5120000<<10 {
		t.Fatalf("expected memory stats even when drop_caches skipped, got %+v", roRes)
	}

	// Missing drop_caches file must also be silently ignored.
	missingRes, err := prepareSuspendWith(func() {}, filepath.Join(t.TempDir(), "missing"), procDir, 4096)
	if err != nil || missingRes.CachesDropped {
		t.Fatalf("expected missing drop_caches ignored, got res=%+v err=%v", missingRes, err)
	}
}

func TestFileReadRawWhitelistChunkingAndSecurity(t *testing.T) {
	root := t.TempDir()
	for _, sub := range []string{"boot/grub", "etc", "usr/lib", "proc"} {
		if err := os.MkdirAll(filepath.Join(root, sub), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	vmlinuz := make([]byte, 128<<10)
	for i := range vmlinuz {
		vmlinuz[i] = byte((i*31 + 7) & 0xff)
	}
	initrd := []byte("initrd-binary-\x00\xff\xfe-payload")
	osRelease := []byte("PRETTY_NAME=\"Debian GNU/Linux 13 (trixie)\"\n")
	cmdline := []byte("root=PARTUUID=abcd-1234 rw console=hvc0 quiet\n")

	if err := os.WriteFile(filepath.Join(root, "boot", "vmlinuz-6.12.0-arm64"), vmlinuz, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "boot", "initrd.img-6.12.0-arm64"), initrd, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "boot", "grub", "grub.cfg"), []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "usr", "lib", "os-release"), osRelease, 0o644); err != nil {
		t.Fatal(err)
	}
	// Debian 13 symlink layout: /etc/os-release -> ../usr/lib/os-release
	if err := os.Symlink("../usr/lib/os-release", filepath.Join(root, "etc", "os-release")); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "proc", "cmdline"), cmdline, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "etc", "shadow"), []byte("root:secret:0:0"), 0o600); err != nil {
		t.Fatal(err)
	}
	// Intra-/boot symlink to allowed kernel image
	if err := os.Symlink("vmlinuz-6.12.0-arm64", filepath.Join(root, "boot", "vmlinuz-current")); err != nil {
		t.Fatal(err)
	}
	// Symlink escape attempts
	if err := os.Symlink("../etc/shadow", filepath.Join(root, "boot", "vmlinuz-evil")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("/etc/passwd", filepath.Join(root, "boot", "initrd.img-abs-evil")); err != nil {
		t.Fatal(err)
	}

	// 1. Single-shot read of vmlinuz
	fullRes, err := handleFileReadRawWithRoot(root, FileReadRawRequest{Path: "/boot/vmlinuz-6.12.0-arm64"})
	if err != nil {
		t.Fatalf("full vmlinuz read failed: %v", err)
	}
	gotVml, err := base64.StdEncoding.DecodeString(fullRes.DataBase64)
	if err != nil {
		t.Fatal(err)
	}
	wantSum := sha256.Sum256(vmlinuz)
	if !bytes.Equal(gotVml, vmlinuz) || fullRes.SHA256 != hex.EncodeToString(wantSum[:]) || fullRes.Size != int64(len(vmlinuz)) || !fullRes.EOF {
		t.Fatalf("full vmlinuz read mismatch: len=%d size=%d eof=%v sha=%s", len(gotVml), fullRes.Size, fullRes.EOF, fullRes.SHA256)
	}

	// 2. Chunked read with offset/limit
	var rebuilt []byte
	var offset int64
	chunks := 0
	for {
		part, err := handleFileReadRawWithRoot(root, FileReadRawRequest{
			Path:   "/boot/vmlinuz-6.12.0-arm64",
			Offset: offset,
			Limit:  50000,
		})
		if err != nil {
			t.Fatalf("chunk %d failed: %v", chunks, err)
		}
		raw, err := base64.StdEncoding.DecodeString(part.DataBase64)
		if err != nil {
			t.Fatal(err)
		}
		chunkSum := sha256.Sum256(raw)
		if part.SHA256 != hex.EncodeToString(chunkSum[:]) {
			t.Fatalf("chunk %d sha mismatch", chunks)
		}
		if part.Size != int64(len(vmlinuz)) {
			t.Fatalf("chunk %d size=%d, want %d", chunks, part.Size, len(vmlinuz))
		}
		rebuilt = append(rebuilt, raw...)
		offset += int64(len(raw))
		chunks++
		if part.EOF {
			break
		}
	}
	if chunks != 3 || !bytes.Equal(rebuilt, vmlinuz) {
		t.Fatalf("chunked read mismatch: chunks=%d len=%d", chunks, len(rebuilt))
	}

	// 3. Offset beyond EOF returns empty chunk + EOF=true
	pastRes, err := handleFileReadRawWithRoot(root, FileReadRawRequest{
		Path:   "/boot/initrd.img-6.12.0-arm64",
		Offset: 999999,
	})
	if err != nil || !pastRes.EOF || pastRes.DataBase64 != "" || pastRes.Size != int64(len(initrd)) {
		t.Fatalf("unexpected past-EOF result: %+v err=%v", pastRes, err)
	}

	// 4. Allowed Debian symlink /etc/os-release, /proc/cmdline, and intra-/boot symlink
	for _, tc := range []struct {
		path string
		want []byte
	}{
		{"/etc/os-release", osRelease},
		{"/proc/cmdline", cmdline},
		{"/boot/vmlinuz-current", vmlinuz},
		{"/boot/initrd.img-6.12.0-arm64", initrd},
	} {
		r, err := handleFileReadRawWithRoot(root, FileReadRawRequest{Path: tc.path})
		if err != nil {
			t.Fatalf("allowed path %s failed: %v", tc.path, err)
		}
		b, err := base64.StdEncoding.DecodeString(r.DataBase64)
		if err != nil || !bytes.Equal(b, tc.want) || !r.EOF {
			t.Fatalf("allowed path %s content mismatch", tc.path)
		}
	}

	// 5. Security rejections: non-whitelist, traversal, symlink escape, invalid offset/limit
	forbidden := []FileReadRawRequest{
		{Path: ""},
		{Path: "/etc/shadow"},
		{Path: "/usr/lib/os-release"},
		{Path: "/boot/grub/grub.cfg"},
		{Path: "/boot/vmlinuz-"},
		{Path: "/boot/initrd.img-"},
		{Path: "/boot/vmlinuz-6.12.0-arm64/../../etc/shadow"},
		{Path: "/boot/../etc/os-release"},
		{Path: "/boot/vmlinuz-evil"},
		{Path: "/boot/initrd.img-abs-evil"},
		{Path: "boot/vmlinuz-6.12.0-arm64"},
		{Path: "/boot/vmlinuz-6.12.0-arm64\x00"},
		{Path: "/boot/vmlinuz-6.12.0-arm64", Offset: -1},
		{Path: "/boot/vmlinuz-6.12.0-arm64", Limit: -10},
	}
	for _, req := range forbidden {
		if res, err := handleFileReadRawWithRoot(root, req); err == nil {
			t.Fatalf("expected forbidden request %+v to fail, got %+v", req, res)
		}
	}
}

func TestRPCExecCmdClockSyncAliasAndLargeResponseFrame(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	clientConn, serverConn := net.Pipe()
	defer clientConn.Close()
	defer serverConn.Close()

	go func() {
		_ = ServeStream(ctx, serverConn, serverConn)
	}()

	client := NewClient(clientConn, clientConn, clientConn)
	defer client.Close()

	// 1. exec with Cmd argv array
	var execRes ExecResult
	if err := client.Call(ctx, "exec", ExecRequest{Cmd: []string{"/bin/sh", "-c", "printf argv-ok"}}, &execRes); err != nil {
		t.Fatalf("exec cmd failed: %v", err)
	}
	if execRes.Code != 0 || string(execRes.Stdout) != "argv-ok" {
		t.Fatalf("unexpected exec cmd result: code=%d stdout=%q", execRes.Code, string(execRes.Stdout))
	}

	// 2. clock.sync alias matches clock.slew
	var slewRes ClockSlewResult
	if err := client.Call(ctx, "clock.sync", ClockSlewRequest{HostUnixMs: time.Now().UnixMilli()}, &slewRes); err != nil {
		t.Fatalf("clock.sync alias failed: %v", err)
	}
	if slewRes.Method != "noop" {
		t.Fatalf("expected clock.sync noop near current time, got %+v", slewRes)
	}

	// 3. Client.readLoop accepts responses > 8 MiB (required for single-shot file.read_raw up to 64 MiB).
	bigClientConn, bigServerConn := net.Pipe()
	defer bigClientConn.Close()
	defer bigServerConn.Close()

	bigPayload := strings.Repeat("A", 10<<20) // 10 MiB > legacy 8 MiB limit
	go func() {
		buf := make([]byte, 4096)
		_, _ = bigServerConn.Read(buf)
		resRaw, _ := json.Marshal(FileReadRawResult{
			DataBase64: bigPayload,
			SHA256:     "deadbeef",
			Size:       int64(len(bigPayload)),
			EOF:        true,
		})
		respWire, _ := json.Marshal(Response{ID: 1, OK: true, Result: resRaw})
		respWire = append(respWire, '\n')
		_, _ = io.Copy(bigServerConn, bytes.NewReader(respWire))
	}()

	bigClient := NewClient(bigClientConn, bigClientConn, bigClientConn)
	defer bigClient.Close()

	var gotBig FileReadRawResult
	if err := bigClient.Call(ctx, "file.read_raw", FileReadRawRequest{Path: "/boot/vmlinuz-test"}, &gotBig); err != nil {
		t.Fatalf("large >8MiB RPC response failed: %v", err)
	}
	if len(gotBig.DataBase64) != len(bigPayload) || !gotBig.EOF {
		t.Fatalf("unexpected large response: len=%d eof=%v", len(gotBig.DataBase64), gotBig.EOF)
	}
}

func TestEmbeddedBinaryIsLinuxARM64ELF(t *testing.T) {
	bin, err := Binary("arm64")
	if err != nil {
		t.Fatalf("Binary(arm64) failed: %v", err)
	}
	if len(bin) < 64 {
		t.Fatalf("embedded binary unexpectedly small: %d bytes", len(bin))
	}
	// ELF magic + 64-bit (2) + little-endian (1) + machine EM_AARCH64 (0xB7 = 183).
	if !bytes.Equal(bin[:4], []byte{0x7f, 'E', 'L', 'F'}) || bin[4] != 2 || bin[5] != 1 {
		t.Fatalf("embedded ws-sessiond is not a 64-bit little-endian ELF binary: %x", bin[:20])
	}
	machine := uint16(bin[18]) | uint16(bin[19])<<8
	if machine != 183 {
		t.Fatalf("embedded ws-sessiond ELF machine=%d, want 183 (EM_AARCH64)", machine)
	}
	// Verify new flags/RPCs are compiled into the embedded Linux binary.
	for _, marker := range []string{
		"vsock-pty",
		"vsock-maintbridge",
		"writePTYFrame",
		"incomplete /proc/vmstat: missing oom_kill",
		"/proc/sys/vm/drop_caches",
		"invalid file.read_raw request",
		"invalid file.write_atomic request",
		"exec_v2",
	} {
		if !bytes.Contains(bin, []byte(marker)) {
			t.Fatalf("embedded ws-sessiond binary missing expected symbol/string %q", marker)
		}
	}
}

func TestPingCapabilitiesAndExecV2StdinWorkdirEnvUser(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	clientConn, serverConn := net.Pipe()
	defer clientConn.Close()
	defer serverConn.Close()

	go func() {
		_ = ServeStream(ctx, serverConn, serverConn)
	}()

	client := NewClient(clientConn, clientConn, clientConn)
	defer client.Close()

	var ping PingResult
	if err := client.Call(ctx, "ping", nil, &ping); err != nil {
		t.Fatalf("ping failed: %v", err)
	}
	for _, wantCap := range []string{CapExecV2, CapFileWriteAtomic, CapMaintBridge} {
		if !ping.HasCapability(wantCap) {
			t.Fatalf("ping capabilities %v missing %q", ping.Capabilities, wantCap)
		}
	}

	curUser, err := user.Current()
	if err != nil || curUser == nil || curUser.Username == "" {
		t.Skip("current OS user unavailable")
	}

	workDir := t.TempDir()
	realWorkDir, _ := filepath.EvalSymlinks(workDir)
	if realWorkDir == "" {
		realWorkDir = workDir
	}

	var res ExecResult
	err = client.Call(ctx, "exec", ExecRequest{
		User:    curUser.Username,
		Workdir: realWorkDir,
		Env:     []string{"CUSTOM_EXEC_V2=enabled"},
		Stdin:   []byte("piped-stdin-line\n"),
		Script:  `read -r line; printf 'USER=%s|WD=%s|ENV=%s|IN=%s' "$USER" "$(pwd -P)" "$CUSTOM_EXEC_V2" "$line"`,
	}, &res)
	if err != nil {
		t.Fatalf("exec_v2 call failed: %v", err)
	}
	if res.Code != 0 {
		t.Fatalf("exec_v2 exit code=%d stderr=%q", res.Code, string(res.Stderr))
	}
	wantOut := "USER=" + curUser.Username + "|WD=" + realWorkDir + "|ENV=enabled|IN=piped-stdin-line"
	if string(res.Stdout) != wantOut {
		t.Fatalf("exec_v2 stdout = %q, want %q", string(res.Stdout), wantOut)
	}

	// Non-existent user must fail cleanly.
	if err := client.Call(ctx, "exec", ExecRequest{
		User:   "nonexistent_user_xyz_99999",
		Script: "true",
	}, &res); err == nil {
		t.Fatal("expected error for nonexistent user")
	}
	// Non-root switching to root must fail with permission denied.
	if os.Geteuid() != 0 {
		if err := client.Call(ctx, "exec", ExecRequest{
			User:   "root",
			Script: "true",
		}, &res); err == nil || !strings.Contains(err.Error(), "permission denied") {
			t.Fatalf("expected permission denied switching to root as non-root, got %v", err)
		}
	}
}

func TestFileWriteAtomicAllowlistAndSymlinkRejection(t *testing.T) {
	root := t.TempDir()

	// 1. Allowed paths: /etc/workbench/*, /usr/local/libexec/ws-sessiond, /etc/systemd/system/ws-*.service
	allowedCases := []struct {
		path string
		data []byte
		mode uint32
		want os.FileMode
	}{
		{"/etc/workbench/userdata-homes.env", []byte("WORK_USER=dev\n"), 0o644, 0o644},
		{"/etc/workbench/account-netns.json", []byte(`{"v":1}`), 0, 0o644},
		{"/usr/local/libexec/ws-sessiond", []byte("\x7fELF-mock-binary"), 0o755, 0o755},
		{"/etc/systemd/system/ws-sessiond.service", []byte("[Unit]\nDescription=Test\n"), 0o644, 0o644},
		{"/etc/systemd/system/ws-zram.service", []byte("[Service]\nType=oneshot\n"), 0o644, 0o644},
	}
	for _, tc := range allowedCases {
		res, err := handleFileWriteAtomicWithRoot(root, FileWriteAtomicRequest{
			Path: tc.path,
			Data: tc.data,
			Mode: tc.mode,
		})
		if err != nil {
			t.Fatalf("allowed write %s failed: %v", tc.path, err)
		}
		sum := sha256.Sum256(tc.data)
		if res.Bytes != len(tc.data) || res.SHA256 != hex.EncodeToString(sum[:]) {
			t.Fatalf("unexpected write result for %s: %+v", tc.path, res)
		}
		full := filepath.Join(root, strings.TrimPrefix(tc.path, "/"))
		got, err := os.ReadFile(full)
		if err != nil || !bytes.Equal(got, tc.data) {
			t.Fatalf("written file %s mismatch: err=%v", tc.path, err)
		}
		st, err := os.Lstat(full)
		if err != nil || st.Mode().Perm() != tc.want {
			t.Fatalf("file %s mode=%v, want %v", tc.path, st.Mode().Perm(), tc.want)
		}
	}

	// Overwriting an existing regular file atomically replaces content and mode.
	updated := []byte("\x7fELF-upgraded-v2")
	if _, err := handleFileWriteAtomicWithRoot(root, FileWriteAtomicRequest{
		Path: "/usr/local/libexec/ws-sessiond",
		Data: updated,
		Mode: 0o755,
	}); err != nil {
		t.Fatalf("atomic overwrite failed: %v", err)
	}
	if got, _ := os.ReadFile(filepath.Join(root, "usr/local/libexec/ws-sessiond")); !bytes.Equal(got, updated) {
		t.Fatal("atomic overwrite did not replace content")
	}

	// 2. Reject non-allowlisted paths, traversal, NUL, special mode bits.
	outside := filepath.Join(root, "etc", "shadow")
	_ = os.WriteFile(outside, []byte("secret"), 0o600)
	if err := os.Symlink(outside, filepath.Join(root, "etc/workbench/evil-link")); err != nil {
		t.Fatal(err)
	}

	if err := os.MkdirAll(filepath.Join(root, "etc/workbench/existing-dir"), 0o755); err != nil {
		t.Fatal(err)
	}

	rejected := []FileWriteAtomicRequest{
		{Path: "", Data: []byte("x")},
		{Path: "etc/workbench/rel", Data: []byte("x")},
		{Path: "/etc/workbench/", Data: []byte("x")},
		{Path: "/etc/workbench//double-slash.json", Data: []byte("x")},
		{Path: "/etc/workbench/.hidden", Data: []byte("x")},
		{Path: "/etc/workbench/nested/sub.json", Data: []byte("x")},
		{Path: "/etc/workbench/../shadow", Data: []byte("x")},
		{Path: "/etc/workbench/./foo", Data: []byte("x")},
		{Path: "/etc/workbench/bad\x00name", Data: []byte("x")},
		{Path: "/etc/workbench/bad\nname", Data: []byte("x")},
		{Path: "/etc/workbench/back\\slash", Data: []byte("x")},
		{Path: "/etc/passwd", Data: []byte("x")},
		{Path: "/usr/local/libexec/other-bin", Data: []byte("x")},
		{Path: "/etc/systemd/system/sshd.service", Data: []byte("x")},
		{Path: "/etc/systemd/system/ws-.service", Data: []byte("x")},
		{Path: "/etc/systemd/system/ws-foo.timer", Data: []byte("x")},
		{Path: "/etc/workbench/setuid", Data: []byte("x"), Mode: 0o4755},
		{Path: "/etc/workbench/setgid", Data: []byte("x"), Mode: 0o2644},
		{Path: "/etc/workbench/sticky", Data: []byte("x"), Mode: 0o1644},
		{Path: "/etc/workbench/world-writable", Data: []byte("x"), Mode: 0o666},
		{Path: "/etc/workbench/group-writable", Data: []byte("x"), Mode: 0o664},
		{Path: "/etc/workbench/exec-config", Data: []byte("x"), Mode: 0o755},
		{Path: "/etc/systemd/system/ws-exec.service", Data: []byte("x"), Mode: 0o755},
		{Path: "/usr/local/libexec/ws-sessiond", Data: []byte("x"), Mode: 0o777},
		{Path: "/etc/workbench/evil-link", Data: []byte("overwrite-attempt")},
		{Path: "/etc/workbench/existing-dir", Data: []byte("overwrite-dir")},
	}
	for _, req := range rejected {
		if res, err := handleFileWriteAtomicWithRoot(root, req); err == nil {
			t.Fatalf("expected forbidden write %+v (mode=%#o) to fail, got %+v", req.Path, req.Mode, res)
		}
	}
	if gotShadow, _ := os.ReadFile(outside); string(gotShadow) != "secret" {
		t.Fatalf("symlink target /etc/shadow was modified!")
	}

	// 3. Reject parent directory symlink escape (/etc/workbench -> /tmp/escape).
	root2 := t.TempDir()
	escapeDir := t.TempDir()
	_ = os.MkdirAll(filepath.Join(root2, "etc"), 0o755)
	if err := os.Symlink(escapeDir, filepath.Join(root2, "etc", "workbench")); err != nil {
		t.Fatal(err)
	}
	if _, err := handleFileWriteAtomicWithRoot(root2, FileWriteAtomicRequest{
		Path: "/etc/workbench/escaped.json",
		Data: []byte("bad"),
	}); err == nil {
		t.Fatal("expected parent directory symlink escape to be rejected")
	}

	// 4. Reject ancestor directory symlink escape (/etc -> /tmp/escape).
	root3 := t.TempDir()
	escapeEtc := t.TempDir()
	if err := os.Symlink(escapeEtc, filepath.Join(root3, "etc")); err != nil {
		t.Fatal(err)
	}
	if _, err := handleFileWriteAtomicWithRoot(root3, FileWriteAtomicRequest{
		Path: "/etc/workbench/escaped-ancestor.json",
		Data: []byte("bad"),
	}); err == nil {
		t.Fatal("expected ancestor directory symlink escape to be rejected")
	}
}

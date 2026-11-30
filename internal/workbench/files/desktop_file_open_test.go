package files

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestDesktopFilePathsStayInProjectGrants(t *testing.T) {
	project := t.TempDir()
	file := filepath.Join(project, "中文 Word #+%.docx")
	if err := os.WriteFile(file, []byte("document"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{file, project} {
		got, err := resolveProjectFilePath(core.GuestPath(p), []string{project})
		want, _ := filepath.EvalSymlinks(p)
		if err != nil || got != want {
			t.Fatalf("project file did not map: %q %v", got, err)
		}
	}
	outside := filepath.Join(t.TempDir(), "secret.txt")
	if err := os.WriteFile(outside, []byte("private"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{outside, project + "-sibling/secret.txt", core.GuestPath(project) + "/../secret", "file:///etc/passwd", "relative", core.GuestPath(file) + "\x00", core.GuestPath(project) + "/missing"} {
		if got, err := resolveProjectFilePath(p, []string{project}); err == nil {
			t.Fatalf("ungranted path accepted: %q -> %q", p, got)
		}
	}
	link := filepath.Join(project, "outside-link")
	if err := os.Symlink(filepath.Dir(outside), link); err != nil {
		t.Skip("symlink unavailable: " + err.Error())
	}
	if _, err := resolveProjectFilePath(core.GuestPath(filepath.Join(link, "secret.txt")), []string{project}); err == nil {
		t.Fatal("host-side symlink escaped project")
	}
}

func TestDesktopFileCommandsPreservePathsAndRevealSemantics(t *testing.T) {
	p := "/tmp/项目/Word #+%; $(touch unsafe).docx"
	for _, tc := range []struct {
		platform, action string
		directory        bool
		want             []string
	}{
		{"darwin", "open", false, []string{"/usr/bin/open", "--", p}},
		{"darwin", "reveal", false, []string{"/usr/bin/open", "-R", "--", p}},
		{"windows", "open", false, []string{"rundll32.exe", "url.dll,FileProtocolHandler", p}},
		{"windows", "open", true, []string{"explorer.exe", p}},
		{"windows", "reveal", false, []string{"explorer.exe", "/select,", p}},
		{"linux", "open", false, []string{"gio", "open", p}},
	} {
		got := hostFileCommand(tc.platform, p, tc.action, tc.directory).Args
		if !reflect.DeepEqual(got, tc.want) {
			t.Fatalf("%s %s: %#v", tc.platform, tc.action, got)
		}
	}
	winCmdLine := windowsExplorerSelectCmdLine(`C:\Users\Alice\My Docs\a, b.txt`)
	if winCmdLine != `explorer.exe /select,"C:\Users\Alice\My Docs\a, b.txt"` {
		t.Fatalf("unexpected Windows reveal command line: %q", winCmdLine)
	}
	args := hostFileCommand("linux", p, "reveal", false).Args
	if args[0] != "gdbus" || !strings.Contains(strings.Join(args, " "), "ShowItems") || !strings.Contains(args[len(args)-2], "%23+%25") {
		t.Fatal("Linux reveal lost selection or URI escaping", args)
	}
}

func TestDesktopFileOpenAdmissionRejectsUntrustedRequests(t *testing.T) {
	rt := newFakeRuntime(t)
	rt.SetReady(true)
	svc := New(Deps{Runtime: rt})
	handler := newTestRouter(rt, svc, "session-secret")

	path := "/api/input/files/desktop/open"
	body := `{"id":"` + testBrowserFileID + `","stage":"claim"}`
	for _, tc := range []struct {
		origin string
		auth   bool
		body   string
		code   int
	}{
		{rt.Origin(), false, body, http.StatusUnauthorized},
		{"https://untrusted.example", true, body, http.StatusForbidden},
		{rt.Origin(), true, `{"id":"../host-path","stage":"claim"}`, http.StatusBadRequest},
		{rt.Origin(), true, `{"id":"` + testBrowserFileID + `","stage":"open","path":"/etc/passwd"}`, http.StatusBadRequest},
	} {
		w := doRequest(handler, rt, http.MethodPost, path, tc.origin, tc.body, tc.auth)
		if w.Code != tc.code {
			t.Fatal(w.Code, w.Body.String())
		}
	}
}

type testConnectionTransport struct {
	base http.RoundTripper
	id   string
}

func (tr testConnectionTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	clone := r.Clone(r.Context())
	clone.Header.Set(core.ConnectionHeader, tr.id)
	return tr.base.RoundTrip(clone)
}

func TestDesktopFileErrorsReachNativeCaller(t *testing.T) {
	origin := ""
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Origin") != origin || r.Header.Get(core.ConnectionHeader) != "connection-one" {
			t.Error("missing file operation origin or connection binding")
		}
		http.Error(w, "只能打开 LadyBox 项目目录中的文件和文件夹", http.StatusBadRequest)
	}))
	defer server.Close()
	origin = server.URL
	client := &core.ControllerClient{Origin: server.URL, Client: server.Client()}
	client.Client.Transport = testConnectionTransport{base: http.DefaultTransport, id: "connection-one"}
	err := desktopOpenCall(client, map[string]string{"id": testBrowserFileID, "stage": "claim"}, nil)
	if err == nil || err.Error() != "只能打开 LadyBox 项目目录中的文件和文件夹" {
		t.Fatal("native caller lost useful error", err)
	}
}

func TestDesktopFileNativeReveal(t *testing.T) {
	if os.Getenv("CAGE_TEST_NATIVE_REVEAL") != "1" {
		t.Skip("explicit desktop integration test")
	}
	project := t.TempDir()
	file := filepath.Join(project, "Cage 生成的 Word 测试.docx")
	if fixture := os.Getenv("CAGE_TEST_NATIVE_REVEAL_PATH"); fixture != "" {
		file, project = fixture, filepath.Dir(fixture)
	} else {
		if err := os.WriteFile(file, []byte("reveal fixture"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	resolved, err := resolveProjectFilePath(core.GuestPath(file), []string{project})
	if err != nil {
		t.Fatal(err)
	}
	if err = openHostFile(resolved, "reveal"); err != nil {
		t.Fatal(err)
	}
	if os.Getenv("CAGE_TEST_NATIVE_OPEN") == "1" {
		if err = openHostFile(resolved, "open"); err != nil {
			t.Fatal(err)
		}
	}
}

func TestOpenHostFileDowngradesExecutablesAndRejectsSymlinkTOCTOU(t *testing.T) {
	origExec := execHostFileCommand
	var observed []struct {
		path      string
		action    string
		directory bool
	}
	execHostFileCommand = func(path, action string, directory bool) error {
		observed = append(observed, struct {
			path      string
			action    string
			directory bool
		}{path, action, directory})
		return nil
	}
	t.Cleanup(func() { execHostFileCommand = origExec })

	dir := t.TempDir()
	// 1. Dangerous file extensions must downgrade "open" -> "reveal".
	for _, ext := range []string{
		".command", ".terminal", ".webloc", ".pkg", ".dmg", ".sh",
		".bat", ".cmd", ".ps1", ".vbs", ".js", ".jse", ".lnk",
		".exe", ".msi", ".scr", ".desktop", ".jar",
	} {
		p := filepath.Join(dir, "payload"+ext)
		if err := os.WriteFile(p, []byte("payload"), 0600); err != nil {
			t.Fatal(err)
		}
		observed = nil
		if err := openHostFile(p, "open"); err != nil {
			t.Fatalf("openHostFile(%q) error = %v", p, err)
		}
		if len(observed) != 1 || observed[0].action != "reveal" {
			t.Fatalf("expected %s to downgrade to reveal, got %+v", ext, observed)
		}
	}

	// 2. macOS .app bundle directory must downgrade "open" -> "reveal".
	appBundle := filepath.Join(dir, "Evil.app")
	if err := os.Mkdir(appBundle, 0700); err != nil {
		t.Fatal(err)
	}
	observed = nil
	if err := openHostFile(appBundle, "open"); err != nil {
		t.Fatalf("openHostFile(.app) error = %v", err)
	}
	if len(observed) != 1 || observed[0].action != "reveal" || !observed[0].directory {
		t.Fatalf("expected .app bundle to downgrade to reveal, got %+v", observed)
	}

	// 3. Regular file with +x bit must downgrade "open" -> "reveal" regardless of extension.
	execDoc := filepath.Join(dir, "notes.txt")
	if err := os.WriteFile(execDoc, []byte("#!/bin/sh\n"), 0700); err != nil {
		t.Fatal(err)
	}
	observed = nil
	if err := openHostFile(execDoc, "open"); err != nil {
		t.Fatalf("openHostFile(+x) error = %v", err)
	}
	if len(observed) != 1 || observed[0].action != "reveal" {
		t.Fatalf("expected +x file to downgrade to reveal, got %+v", observed)
	}

	// 4. Benign non-executable file and normal directory keep "open".
	benign := filepath.Join(dir, "report.pdf")
	if err := os.WriteFile(benign, []byte("%PDF-1.7"), 0600); err != nil {
		t.Fatal(err)
	}
	observed = nil
	if err := openHostFile(benign, "open"); err != nil {
		t.Fatalf("openHostFile(benign) error = %v", err)
	}
	if len(observed) != 1 || observed[0].action != "open" || observed[0].directory {
		t.Fatalf("expected benign pdf to remain open, got %+v", observed)
	}
	normalDir := filepath.Join(dir, "folder")
	if err := os.Mkdir(normalDir, 0700); err != nil {
		t.Fatal(err)
	}
	observed = nil
	if err := openHostFile(normalDir, "open"); err != nil {
		t.Fatalf("openHostFile(dir) error = %v", err)
	}
	if len(observed) != 1 || observed[0].action != "open" || !observed[0].directory {
		t.Fatalf("expected normal dir to remain open, got %+v", observed)
	}

	// 5. Symlink target must be rejected by openHostFile.
	link := filepath.Join(dir, "alias.pdf")
	if err := os.Symlink(benign, link); err != nil {
		t.Skip("symlink unavailable: " + err.Error())
	}
	observed = nil
	if err := openHostFile(link, "open"); err == nil {
		t.Fatal("openHostFile accepted symlink")
	}
	if len(observed) != 0 {
		t.Fatalf("openHostFile executed command on symlink: %+v", observed)
	}

	// 6. TOCTOU swap between openDownloadedFile and openVerifiedHostFile must be rejected.
	target := filepath.Join(dir, "download.pdf")
	if err := os.WriteFile(target, []byte("original"), 0600); err != nil {
		t.Fatal(err)
	}
	file, err := openDownloadedFile(target)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if err := os.Remove(target); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(benign, target); err != nil {
		t.Fatal(err)
	}
	observed = nil
	if err := openVerifiedHostFile(file, target, "open"); err == nil {
		t.Fatal("openVerifiedHostFile failed to detect symlink TOCTOU swap")
	}
	if len(observed) != 0 {
		t.Fatalf("openVerifiedHostFile executed command after symlink swap: %+v", observed)
	}
}

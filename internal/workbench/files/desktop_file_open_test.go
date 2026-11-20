package files

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestNativeDesktopProjectPathsUseCurrentGuestMount(t *testing.T) {
	for _, system := range []string{"macos", "windows"} {
		t.Run(system, func(t *testing.T) {
			rt := newFakeRuntime(t)
			projects := &fakeProjectResolver{
				winProjects: map[string]struct{ ID, Path, Grant string }{},
			}
			project := t.TempDir()
			file := filepath.Join(project, "中文 #+%.md")
			if err := os.WriteFile(file, []byte("project document"), 0600); err != nil {
				t.Fatal(err)
			}
			var guest string
			active := true
			if system == "macos" {
				rt.macProfile = &guestos.MacOSProfile{User: "devuser"}
				guest = projects.MacOSProjectPath("devuser", project)
			} else {
				rt.winProfile = &guestos.WindowsProfile{}
				guest = "C:/Users/Guest/Projects/0123456789abcdef"
				projects.winProjects[project] = struct{ ID, Path, Grant string }{
					ID:    "0123456789abcdef",
					Path:  guest,
					Grant: "test",
				}
			}
			svc := New(Deps{Runtime: rt, Projects: projects})
			got, err := svc.resolveDesktopProjectFile(guest+"/"+filepath.Base(file), []string{project})
			want, _ := filepath.EvalSymlinks(file)
			if err != nil || got != want {
				t.Fatalf("guest mount did not resolve to host original: %q %v", got, err)
			}
			for _, invalid := range []string{guest + "-other/" + filepath.Base(file), guest + "/../outside", guest + "/missing", "relative", "file://" + guest} {
				if _, err := svc.resolveDesktopProjectFile(invalid, []string{project}); err == nil {
					t.Fatalf("accepted invalid guest path %q", invalid)
				}
			}
			if system == "windows" {
				_ = active
				delete(projects.winProjects, project)
				if _, err := svc.resolveDesktopProjectFile(guest+"/"+filepath.Base(file), []string{project}); err == nil {
					t.Fatal("revoked Windows share still granted file access")
				}
			}
		})
	}
}

func TestDesktopFilePathsStayInProjectGrants(t *testing.T) {
	project := t.TempDir()
	file := filepath.Join(project, "中文 Word #+%.docx")
	if err := os.WriteFile(file, []byte("document"), 0600); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{file, project} {
		got, err := resolveProjectFilePath(core.GuestPath(p), []string{project}, nil)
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
		if got, err := resolveProjectFilePath(p, []string{project}, nil); err == nil {
			t.Fatalf("ungranted path accepted: %q -> %q", p, got)
		}
	}
	link := filepath.Join(project, "outside-link")
	if err := os.Symlink(filepath.Dir(outside), link); err != nil {
		t.Skip("symlink unavailable: " + err.Error())
	}
	if _, err := resolveProjectFilePath(core.GuestPath(filepath.Join(link, "secret.txt")), []string{project}, nil); err == nil {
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
		{"windows", "reveal", false, []string{"explorer.exe", "/select," + p}},
		{"linux", "open", false, []string{"gio", "open", p}},
	} {
		got := hostFileCommand(tc.platform, p, tc.action, tc.directory).Args
		if !reflect.DeepEqual(got, tc.want) {
			t.Fatalf("%s %s: %#v", tc.platform, tc.action, got)
		}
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
		http.Error(w, "只能打开 Cage 项目目录中的文件和文件夹", http.StatusBadRequest)
	}))
	defer server.Close()
	origin = server.URL
	client := &core.ControllerClient{Origin: server.URL, Client: server.Client()}
	client.Client.Transport = testConnectionTransport{base: http.DefaultTransport, id: "connection-one"}
	err := desktopOpenCall(client, map[string]string{"id": testBrowserFileID, "stage": "claim"}, nil)
	if err == nil || err.Error() != "只能打开 Cage 项目目录中的文件和文件夹" {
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
	resolved, err := resolveProjectFilePath(core.GuestPath(file), []string{project}, nil)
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

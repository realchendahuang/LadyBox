package env

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/google/uuid"

	"github.com/sylvinus/agent-vm/internal/guestos"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func diagnosticEvents(t *testing.T, profile string) string {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(profile, "logs", "events.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestMacOSInstallRecoveryIdentityFailuresAreDistinctAndRecorded(t *testing.T) {
	h := newTestHarness(t)
	id := uuid.New()
	if err := guestos.SaveInstallation(h.svc.profile, guestos.Installation{Version: 1, System: guestos.MacOS, ID: id}); err != nil {
		t.Fatal(err)
	}

	credentials := h.req(http.MethodPost, "/api/macos/install-recovery", h.svc.origin, `{"action":"prepare"}`, true, true)
	if credentials.Code != http.StatusConflict || !strings.Contains(credentials.Body.String(), "暂时无法读取原客机凭据") {
		t.Fatalf("missing credentials refusal: %d %s", credentials.Code, credentials.Body.String())
	}
	if err := core.WritePrivate(filepath.Join(h.svc.profile, "mac-guest-credentials.json"), macGuestCredentialsRecord{
		Version: 1,
		Guests:  map[string]macGuestCredential{id.String(): {Username: "shihao", Password: "Fixture-Password-123456"}},
	}); err != nil {
		t.Fatal(err)
	}

	undisked := h.req(http.MethodPost, "/api/macos/install-recovery", h.svc.origin, `{"action":"prepare"}`, true, true)
	if undisked.Code != http.StatusConflict || !strings.Contains(undisked.Body.String(), "磁盘或机器标识尚未就绪") {
		t.Fatalf("missing disk refusal: %d %s", undisked.Code, undisked.Body.String())
	}

	machine := filepath.Join(h.svc.profile, "state", "lima", "mac")
	if err := os.MkdirAll(machine, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(machine, "disk"), []byte("published"), 0600); err != nil {
		t.Fatal(err)
	}

	unidentified := h.req(http.MethodPost, "/api/macos/install-recovery", h.svc.origin, `{"action":"prepare"}`, true, true)
	if unidentified.Code != http.StatusConflict || !strings.Contains(unidentified.Body.String(), "暂时无法核对原客机磁盘身份") {
		t.Fatalf("missing machine identity refusal: %d %s", unidentified.Code, unidentified.Body.String())
	}

	if err := os.WriteFile(filepath.Join(machine, "vz-identifier"), []byte("failed-install-machine"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(h.svc.profile, "macos-install-recovery.json"), []byte("not json"), 0600); err != nil {
		t.Fatal(err)
	}
	corrupt := h.req(http.MethodGet, "/api/macos/install-recovery", h.svc.origin, "", true, true)
	if corrupt.Code != http.StatusConflict || !strings.Contains(corrupt.Body.String(), "身份校验未通过") {
		t.Fatalf("corrupt recovery record refusal: %d %s", corrupt.Code, corrupt.Body.String())
	}

	events := diagnosticEvents(t, h.svc.profile)
	for _, want := range []string{
		"准备恢复入口被拒绝：原客机凭据不完整",
		"准备恢复入口被拒绝：原客机磁盘或机器标识尚未就绪",
		"核对原客机磁盘身份失败",
		"恢复入口身份校验未通过",
	} {
		if !strings.Contains(events, want) {
			t.Fatalf("diagnostics missing %q in %s", want, events)
		}
	}
	for _, refusal := range []*httptest.ResponseRecorder{credentials, undisked, unidentified, corrupt} {
		if strings.Contains(refusal.Body.String(), "shihao") || strings.Contains(refusal.Body.String(), "failed-install-machine") {
			t.Fatalf("refusal leaked guest identity: %s", refusal.Body.String())
		}
	}
}

func TestResumePendingMacOSInstallDistinguishesRecoveryRecordFailures(t *testing.T) {
	h := newTestHarness(t)
	id := uuid.New()
	if err := guestos.SaveInstallation(h.svc.profile, guestos.Installation{Version: 1, System: guestos.MacOS, ID: id}); err != nil {
		t.Fatal(err)
	}

	unprepared := httptest.NewRecorder()
	c1, _ := gin.CreateTestContext(unprepared)
	c1.Request = httptest.NewRequest(http.MethodPost, h.svc.origin+"/api/start", nil)
	h.svc.resumePendingMacOSInstall(c1, id)
	if unprepared.Code != http.StatusConflict || !strings.Contains(unprepared.Body.String(), "请先准备与原客机身份匹配的恢复入口") {
		t.Fatalf("missing recovery entry refusal: %d %s", unprepared.Code, unprepared.Body.String())
	}

	if err := os.WriteFile(filepath.Join(h.svc.profile, "macos-install-recovery.json"), []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	corrupt := httptest.NewRecorder()
	c2, _ := gin.CreateTestContext(corrupt)
	c2.Request = httptest.NewRequest(http.MethodPost, h.svc.origin+"/api/start", nil)
	h.svc.resumePendingMacOSInstall(c2, id)
	if corrupt.Code != http.StatusConflict || !strings.Contains(corrupt.Body.String(), "暂时无法确认安装恢复入口") {
		t.Fatalf("corrupt recovery record refusal: %d %s", corrupt.Code, corrupt.Body.String())
	}
	events := diagnosticEvents(t, h.svc.profile)
	if !strings.Contains(events, "继续原安装被拒绝，恢复入口身份校验未通过") {
		t.Fatalf("diagnostics missing resume refusal cause: %s", events)
	}
}

func TestPendingMacOSWithoutDiskReturnsToInstallerAdmission(t *testing.T) {
	for _, started := range []bool{false, true} {
		t.Run(fmt.Sprint(started), func(t *testing.T) {
			h := newTestHarness(t)
			install := guestos.Installation{Version: 1, System: guestos.MacOS, ID: uuid.New()}
			if err := guestos.SaveInstallation(h.svc.profile, install); err != nil {
				t.Fatal(err)
			}
			if started {
				if err := os.MkdirAll(filepath.Join(h.svc.profile, "state", "lima", "mac"), 0700); err != nil {
					t.Fatal(err)
				}
			}
			w := h.req(http.MethodPost, "/api/start", h.svc.origin, `{}`, true, true)
			if started {
				if w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "请先准备与原客机身份匹配的恢复入口") || h.svc.jobs.snapshot().Running {
					t.Fatalf("wrong started pending installation admission: %d %s", w.Code, w.Body.String())
				}
			} else if w.Code != http.StatusConflict || h.svc.jobs.snapshot().Running {
				t.Fatalf("wrong unstarted pending installation admission: %d %s", w.Code, w.Body.String())
			}
			pending, err := guestos.LoadInstallation(h.svc.profile)
			if err != nil || pending == nil || *pending != install {
				t.Fatal("original installation identity changed", err)
			}
		})
	}
}

func TestGuestInstallFailureMessagePointsToDetailsAndDiagnostics(t *testing.T) {
	cause := errors.New("installer exited 3")
	mac := guestInstallFailureMessage(guestos.MacOS, cause)
	if !errors.Is(mac, cause) {
		t.Fatal("install failure lost its cause")
	}
	for _, want := range []string{"操作详情", "日志与诊断", "继续安装"} {
		if !strings.Contains(mac.Error(), want) {
			t.Fatalf("macOS install failure missing %q: %s", want, mac.Error())
		}
	}
	if !strings.Contains(mac.Error(), "才需要打开恢复画面完成授权") {
		t.Fatalf("macOS install failure must scope authorization to the recovery prompt: %s", mac.Error())
	}
	other := guestInstallFailureMessage(guestos.Windows11, cause).Error()
	for _, want := range []string{"操作详情", "日志与诊断"} {
		if !strings.Contains(other, want) {
			t.Fatalf("install failure missing %q: %s", want, other)
		}
	}
	if strings.Contains(other, "授权") || strings.Contains(other, "恢复画面") {
		t.Fatalf("non-macOS install failure claimed GUI authorization: %s", other)
	}
	if strings.Contains(other, "请在恢复界面继续安装") {
		t.Fatalf("install failure told every case to use the recovery screen: %s", other)
	}
}

func TestMacOSInstallRecoveryRouteAllowsOnlyUnstartedReselect(t *testing.T) {
	if !core.MacOSInstallRecoveryRoute(http.MethodDelete, "/api/environment/guest-systems") {
		t.Fatal("recovery mode must allow re-selecting an unstarted guest system")
	}
	for _, give := range []struct{ method, path string }{
		{http.MethodDelete, "/api/environment/guest-systems/activate"},
		{http.MethodPut, "/api/environment/guest-systems"},
		{http.MethodPost, "/api/environment"},
	} {
		if core.MacOSInstallRecoveryRoute(give.method, give.path) {
			t.Fatalf("recovery mode must refuse %s %s", give.method, give.path)
		}
	}
}

func TestPendingMacOSInstallQuarantinesWorkbench(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the recovery record's profile directory sync is denied on Windows")
	}
	h := newTestHarness(t)
	id := uuid.New()
	if err := guestos.SaveInstallation(h.svc.profile, guestos.Installation{Version: 1, System: guestos.MacOS, ID: id}); err != nil {
		t.Fatal(err)
	}

	guarded := gin.New()
	guarded.Use(
		core.HostCheck(h.svc.origin),
		core.OriginCheck(h.svc.origin),
		core.SessionAuth(h.auth.CookieName(), h.auth.SessionToken()),
		core.PlatformGuard(core.PlatformGuardConfig{
			HasTrustedView:   h.auth.HasTrustedView,
			HasRemoteWinView: h.auth.HasRemoteWindowsView,
			HasPendingMacOS: func() (bool, error) {
				pending, err := guestos.LoadInstallation(h.svc.profile)
				return pending != nil && pending.System == guestos.MacOS, err
			},
		}),
	)
	for _, stub := range []string{"/api/terminals", "/api/browser/tabs", "/api/projects/open", "/api/safety/check", "/api/macos/maintenance", "/api/macos/first-setup"} {
		guarded.GET(stub, func(c *gin.Context) { c.Status(http.StatusOK) })
	}
	h.reg.Mount(guarded)

	for _, path := range []string{"/api/terminals", "/api/browser/tabs", "/api/projects/open", "/api/safety/check", "/api/macos/maintenance", "/api/macos/first-setup"} {
		r := httptest.NewRequest(http.MethodGet, h.svc.origin+path, nil)
		r.AddCookie(&http.Cookie{Name: h.auth.CookieName(), Value: h.auth.SessionToken()})
		w := httptest.NewRecorder()
		guarded.ServeHTTP(w, r)
		if w.Code != http.StatusConflict {
			t.Errorf("pending Mac exposed %s: %d", path, w.Code)
		}
	}
	prepare := h.req(http.MethodPost, "/api/macos/install-recovery", h.svc.origin, `{"action":"prepare"}`, true, true)
	if prepare.Code != http.StatusConflict {
		t.Fatalf("missing guest identity was guessed: %d %s", prepare.Code, prepare.Body.String())
	}

	machine := filepath.Join(h.svc.profile, "state", "lima", "mac")
	if err := os.MkdirAll(machine, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(machine, "vz-identifier"), []byte("failed-install-machine"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(machine, "disk"), []byte("published"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := guestos.CreateMacOSInstallRecovery(h.svc.profile, "cageuser", id); err != nil {
		t.Fatal(err)
	}
	get := h.req(http.MethodGet, "/api/macos/install-recovery", h.svc.origin, "", true, true)
	if get.Code != http.StatusOK || !strings.Contains(get.Body.String(), `"available":true`) {
		t.Fatalf("pending failure did not expose recovery entry: %d %s", get.Code, get.Body.String())
	}
}

func TestRecoveryReselectRefusesStartedInstallations(t *testing.T) {
	if runtime.GOOS != "darwin" || runtime.GOARCH != "arm64" {
		t.Skip("the pending macOS reselect view requires its darwin/arm64 host")
	}
	exeDir := t.TempDir()
	seedMacOSKitForTest(t, exeDir)
	h := newTestHarness(t, func(d *Deps) {
		d.Exe = filepath.Join(exeDir, "workbench")
	})
	started := uuid.New()
	if err := guestos.SaveInstallation(h.svc.profile, guestos.Installation{Version: 1, System: guestos.MacOS, ID: started}); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(h.svc.profile, "state", "lima", "mac"), 0700); err != nil {
		t.Fatal(err)
	}
	body := `{"id":"` + started.String() + `"}`
	refused := h.req(http.MethodDelete, "/api/environment/guest-systems", h.svc.origin, body, true, true)
	if refused.Code != http.StatusConflict || !strings.Contains(refused.Body.String(), "请继续原安装") {
		t.Fatalf("started installation reselect refusal: %d %s", refused.Code, refused.Body.String())
	}
	pending, err := guestos.LoadInstallation(h.svc.profile)
	if err != nil || pending == nil || pending.ID != started {
		t.Fatalf("started installation must keep its pending record: %v %v", pending, err)
	}
}

func TestRecoveryReselectClearsUnstartedInstallations(t *testing.T) {
	if runtime.GOOS != "darwin" || runtime.GOARCH != "arm64" {
		t.Skip("the pending macOS reselect view requires its darwin/arm64 host")
	}
	exeDir := t.TempDir()
	seedMacOSKitForTest(t, exeDir)
	h := newTestHarness(t, func(d *Deps) {
		d.Exe = filepath.Join(exeDir, "workbench")
	})
	unstarted := uuid.New()
	if err := guestos.SaveInstallation(h.svc.profile, guestos.Installation{Version: 1, System: guestos.MacOS, ID: unstarted}); err != nil {
		t.Fatal(err)
	}
	body := `{"id":"` + unstarted.String() + `"}`
	cleared := h.req(http.MethodDelete, "/api/environment/guest-systems", h.svc.origin, body, true, true)
	if cleared.Code != http.StatusOK || !strings.Contains(cleared.Body.String(), `"cleared":true`) {
		t.Fatalf("unstarted installation reselect: %d %s", cleared.Code, cleared.Body.String())
	}
	pending, err := guestos.LoadInstallation(h.svc.profile)
	if err != nil || pending != nil {
		t.Fatalf("unstarted installation must be cleared: %v %v", pending, err)
	}
}

package workbench

import (
	"errors"
	"strings"
	"testing"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestSettingsJobRetainsSaveWhenNetworkCheckFails(t *testing.T) {
	s := testServer(t)
	saved := core.SavedProfile{Config: cage.DefaultConfig(), Preferences: s.envSvc.GetPreferences()}
	saved.Config.ExitPolicy = cage.ExitPolicy{Mode: "dynamic", Scope: "country", CountryCode: "US"}
	_, err := s.envSvc.SubmitJob("settings", func() error {
		if err := s.envSvc.Apply(saved, false); err != nil {
			return err
		}
		return core.NetworkCheckError{Err: errors.New("检测通道 HTTP 503")}
	})
	if err != nil {
		t.Fatal(err)
	}
	job := awaitJobIdle(t, s)
	cfg, err := cage.Load(s.configPath)
	if err != nil || cfg.ExitPolicy != saved.Config.ExitPolicy || !job.SettingsSaved || job.Message != "设置已保存，环境已启动，联网检查未通过" || !strings.Contains(job.Error, "503") {
		t.Fatalf("persisted settings and later network error: cfg=%v job=%+v err=%v", cfg.ExitPolicy, job, err)
	}
}

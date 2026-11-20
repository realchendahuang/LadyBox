package safety

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

type persistedNetworkIntent struct {
	Paused bool `json:"paused"`
}

func networkIntentPath(profile string) string {
	return filepath.Join(profile, "network-intent.json")
}

// SaveNetworkIntent persists whether outbound networking is intentionally paused.
func (s *Service) SaveNetworkIntent(paused bool) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.saveNetworkIntentLocked(paused)
}

func (s *Service) saveNetworkIntentLocked(paused bool) error {
	if err := core.WritePrivate(networkIntentPath(s.profile()), persistedNetworkIntent{Paused: paused}); err != nil {
		s.networkIntentError = "网络开关意图无法保存到本地，外网保持关闭"
		return err
	}
	s.networkIntentError = ""
	return nil
}

// ResumeNetworkIntentAt clears a paused network intent only if pauseVersion still equals generation.
func (s *Service) ResumeNetworkIntentAt(generation uint64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.pauseVersion != generation {
		return nil
	}
	s.networkPaused = false
	return s.saveNetworkIntentLocked(false)
}

// RestoreNetworkIntent reloads paused network intent from disk on workbench startup.
func (s *Service) RestoreNetworkIntent() error {
	data, err := os.ReadFile(networkIntentPath(s.profile()))
	if err != nil {
		if os.IsNotExist(err) {
			s.mu.Lock()
			s.networkPaused = false
			s.networkIntentError = ""
			s.mu.Unlock()
			return nil
		}
		s.mu.Lock()
		s.networkPaused = true
		s.networkIntentError = "无法读取已保存的网络开关状态，外网保持关闭"
		s.mu.Unlock()
		s.publishSafety()
		return err
	}
	var intent persistedNetworkIntent
	if err := json.Unmarshal(data, &intent); err != nil {
		s.mu.Lock()
		s.networkPaused = true
		s.networkIntentError = "已保存的网络开关状态无效，外网保持关闭"
		s.mu.Unlock()
		s.publishSafety()
		return errors.New("网络开关状态格式无效")
	}
	s.mu.Lock()
	s.networkPaused = intent.Paused
	s.networkIntentError = ""
	s.mu.Unlock()
	s.publishSafety()
	return nil
}

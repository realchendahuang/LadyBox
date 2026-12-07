package guestd

import (
	"os"
	"strings"
)

// workbenchEnvPath points to LadyBox's managed guest environment file written by
// guest-env.sh. Overridable in unit tests.
var workbenchEnvPath = "/etc/workbench/environment"

func parseWorkbenchEnv(raw []byte) map[string]string {
	out := make(map[string]string)
	for _, line := range strings.Split(string(raw), "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		if strings.HasPrefix(trimmed, "export ") {
			trimmed = strings.TrimSpace(strings.TrimPrefix(trimmed, "export "))
		}
		k, v, ok := strings.Cut(trimmed, "=")
		if !ok {
			continue
		}
		k = strings.TrimSpace(k)
		v = strings.TrimSpace(v)
		if len(v) >= 2 && ((v[0] == '\'' && v[len(v)-1] == '\'') || (v[0] == '"' && v[len(v)-1] == '"')) {
			v = v[1 : len(v)-1]
		}
		if k != "" {
			out[k] = v
		}
	}
	return out
}

func readWorkbenchEnv() map[string]string {
	if workbenchEnvPath == "" {
		return nil
	}
	raw, err := os.ReadFile(workbenchEnvPath)
	if err != nil {
		return nil
	}
	return parseWorkbenchEnv(raw)
}

func guestEnvOrProcess(wb map[string]string, key string) string {
	if v := strings.TrimSpace(wb[key]); v != "" {
		return v
	}
	return os.Getenv(key)
}

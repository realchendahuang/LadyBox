package workbench

import (
	"embed"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

//go:embed web/*
var assets embed.FS

//go:embed safety_probe.py
var safetyProbePy string

//go:embed mobile_cli_supervisor.py
var mobileCLISupervisorPy string

//go:embed mobile_cli_identity.py
var mobileCLIIdentityPy string

//go:embed guest-session.py
var guestSessionPy string

//go:embed cli_channel.py
var cliChannelPy string

//go:embed cli_channel.resume.md
var cliChannelResumeMD string

//go:embed claude_account_resume.md
var claudeAccountResumeMD string

//go:embed cache_maintenance.py
var cacheMaintenancePy string

func embeddedAssets() core.EmbeddedAssets {
	return core.EmbeddedAssets{
		SafetyProbePy:         safetyProbePy,
		MobileCLISupervisorPy: mobileCLISupervisorPy,
		MobileCLIIdentityPy:   mobileCLIIdentityPy,
		GuestSessionPy:        guestSessionPy,
		CLIChannelPy:          cliChannelPy,
		CLIChannelResumeMD:    cliChannelResumeMD,
		ClaudeAccountResumeMD: claudeAccountResumeMD,
		CacheMaintenancePy:    cacheMaintenancePy,
	}
}

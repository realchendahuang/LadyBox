package workbench

import (
	"embed"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

//go:embed web/*
var assets embed.FS

//go:embed safety_probe.py
var safetyProbePy string

//go:embed macos_safety_probe.cjs
var macosSafetyProbeCJS string

//go:embed macos_diagnostics.py
var macosDiagnosticsPy string

//go:embed linux-desktop-visibility.py
var linuxDesktopVisibilityPy string

//go:embed macos_resources.py
var macosResourcesPy string

//go:embed macos_extension_probe.pl
var macosExtensionProbePL string

//go:embed mobile_cli_supervisor.py
var mobileCLISupervisorPy string

//go:embed mobile_cli_identity.py
var mobileCLIIdentityPy string

//go:embed native_component_probe.py
var nativeComponentProbePy string

//go:embed guest-session.py
var guestSessionPy string

//go:embed macos-locale.sh
var macosLocaleSH string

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
		SafetyProbePy:            safetyProbePy,
		MacOSSafetyProbeCJS:      macosSafetyProbeCJS,
		MacOSDiagnosticsPy:       macosDiagnosticsPy,
		LinuxDesktopVisibilityPy: linuxDesktopVisibilityPy,
		MacOSResourcesPy:         macosResourcesPy,
		MacOSExtensionProbePL:    macosExtensionProbePL,
		MobileCLISupervisorPy:    mobileCLISupervisorPy,
		MobileCLIIdentityPy:      mobileCLIIdentityPy,
		NativeComponentProbePy:   nativeComponentProbePy,
		GuestSessionPy:           guestSessionPy,
		MacOSLocaleSH:            macosLocaleSH,
		CLIChannelPy:             cliChannelPy,
		CLIChannelResumeMD:       cliChannelResumeMD,
		ClaudeAccountResumeMD:    claudeAccountResumeMD,
		CacheMaintenancePy:       cacheMaintenancePy,
	}
}

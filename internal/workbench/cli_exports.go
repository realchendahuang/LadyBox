package workbench

import (
	"github.com/sylvinus/agent-vm/internal/workbench/clipboard"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/env"
	"github.com/sylvinus/agent-vm/internal/workbench/files"
	"github.com/sylvinus/agent-vm/internal/workbench/remote"
)

// Domain DTO type aliases preserved for external callers and cross-domain integration tests.
type (
	Job                = core.Job
	SetupProgress      = core.SetupProgress
	Preferences        = core.Preferences
	Settings           = core.Settings
	Location           = core.Location
	SavedProfile       = core.SavedProfile
	ControlFile        = core.ControlFile
	ControllerIdentity = core.ControllerIdentity
	SavedDownload      = core.SavedDownload

	DesktopOptions = remote.DesktopOptions
	DesktopResult  = remote.DesktopResult
)

var (
	Desktop              = remote.Desktop
	DesktopEntry         = remote.DesktopEntry
	DesktopHelperConfig  = remote.DesktopHelperConfig
	PrepareDesktopUpdate = remote.PrepareDesktopUpdate
	PrepareUpdate        = remote.PrepareUpdate

	StartGuestServices             = env.StartGuestServices
	RunMaintenanceScript           = env.RunMaintenanceScript
	RunEnvironmentCommand          = env.RunEnvironmentCommand
	ExportDiagnostics              = env.ExportDiagnostics
	ExportDiagnosticsForConnection = env.ExportDiagnosticsForConnection

	DesktopFileForConnection     = files.DesktopFileForConnection
	UploadHostFilesForConnection = files.UploadHostFilesForConnection
	BrowserFileForConnection     = files.BrowserFileForConnection
	ClipboardFilesForConnection  = clipboard.ClipboardFilesForConnection
)

package workbench

import (
	"github.com/sylvinus/agent-vm/internal/workbench/agent"
	"github.com/sylvinus/agent-vm/internal/workbench/clipboard"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
	"github.com/sylvinus/agent-vm/internal/workbench/env"
	"github.com/sylvinus/agent-vm/internal/workbench/files"
	"github.com/sylvinus/agent-vm/internal/workbench/projects"
	"github.com/sylvinus/agent-vm/internal/workbench/remote"
	"github.com/sylvinus/agent-vm/internal/workbench/safety"
)

// Protocol version constants and domain DTO type aliases preserved for external callers
// (cmd/cage, cmd/cage-client, internal/agentcli, and cross-domain integration tests).
const AgentProtocol = agent.AgentProtocol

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
	Favorite           = core.Favorite
	FavoriteFolder     = core.FavoriteFolder
	Favorites          = core.Favorites
	FavoriteChange     = core.FavoriteChange

	AgentError     = agent.AgentError
	AgentOperation = agent.AgentOperation
	AgentTarget    = agent.AgentTarget
	AgentResponse  = agent.AgentResponse

	DesktopOptions = remote.DesktopOptions
	DesktopResult  = remote.DesktopResult
	RemoteEntry    = remote.RemoteEntry

	ClientProjectShare = projects.ClientProjectShare
)

var (
	AgentOperations     = agent.AgentOperations
	AgentStartService   = agent.AgentStartService
	AgentCall           = agent.AgentCall
	AgentCallTarget     = agent.AgentCallTarget
	AgentJob            = agent.AgentJob
	AgentRequest = agent.AgentRequest
	AgentSocket  = agent.AgentSocket

	Desktop              = remote.Desktop
	DesktopEntry        = remote.DesktopEntry
	DesktopHelperConfig = remote.DesktopHelperConfig
	PrepareDesktopUpdate = remote.PrepareDesktopUpdate
	PrepareUpdate       = remote.PrepareUpdate
	ServerEntry         = remote.ServerEntry

	ServeWindowsPacketNetwork = safety.ServeWindowsPacketNetwork

	StartGuestServices             = env.StartGuestServices
	RunMaintenanceScript           = env.RunMaintenanceScript
	RunEnvironmentCommand          = env.RunEnvironmentCommand
	ExportDiagnostics              = env.ExportDiagnostics
	ExportDiagnosticsForConnection = env.ExportDiagnosticsForConnection
	ExportAgentDiagnostics         = env.ExportAgentDiagnostics

	ShareNativeCloudProject      = projects.ShareNativeCloudProject
	DesktopFileForConnection     = files.DesktopFileForConnection
	UploadHostFilesForConnection = files.UploadHostFilesForConnection
	BrowserFileForConnection     = files.BrowserFileForConnection
	ClipboardFilesForConnection  = clipboard.ClipboardFilesForConnection
)

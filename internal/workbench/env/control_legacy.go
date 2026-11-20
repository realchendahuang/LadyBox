package env

import "github.com/sylvinus/agent-vm/internal/workbench/core"

// LegacyProcessIdentity identifies a verified pre-handoff controller process.
type LegacyProcessIdentity = core.LegacyProcessIdentity

// IdentifyLegacyController verifies a legacy macOS controller PID/socket before handoff.
func IdentifyLegacyController(profile string, record core.ControlFile) (LegacyProcessIdentity, error) {
	return core.IdentifyLegacyController(profile, record)
}

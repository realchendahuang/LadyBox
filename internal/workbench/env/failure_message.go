package env

import "github.com/sylvinus/agent-vm/internal/workbench/core"

const failureHelp = core.FailureHelp

// FailureOutput retains trailing child output for actionable failure matching.
type FailureOutput = core.FailureOutput

// ExecutionFailure classifies known process/install output failures into user errors.
func ExecutionFailure(action string, err error, output string) error {
	return core.ExecutionFailure(action, err, output)
}

// ServiceHTTPFailure maps internal guest HTTP status failures into user errors.
func ServiceHTTPFailure(action string, status int) error {
	return core.ServiceHTTPFailure(action, status)
}

// FileServiceFailure classifies guest file service HTTP errors into user messages.
func FileServiceFailure(status int, data []byte) error {
	return core.FileServiceFailure(status, data)
}

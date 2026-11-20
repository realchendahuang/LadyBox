package core

import (
	"log/slog"

	"github.com/sylvinus/agent-vm/internal/diagnostics"
)

// NewDomainLogger returns a redacted slog.Logger writing into store with the
// given domain source tag. When store is nil, diagnostics.Default() is used.
func NewDomainLogger(store *diagnostics.Store, source string) *slog.Logger {
	h := diagnostics.NewSlogHandler(store, nil)
	if source != "" {
		h = h.WithSource(source)
	}
	return slog.New(h)
}

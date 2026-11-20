package main

import (
	"context"
	"log/slog"

	"github.com/sylvinus/agent-vm/internal/keepawake"
)

func keepHostAwake(parent context.Context, logger *slog.Logger) func() {
	if logger == nil {
		logger = slog.Default()
	}
	ctx, cancel := context.WithCancel(parent)
	done := make(chan struct{})
	go func() {
		defer close(done)
		keepawake.Run(ctx, func(state keepawake.State) {
			if state.Error != "" {
				logger.Warn("Host keep-awake unavailable", "error", state.Error)
			}
		})
	}()
	return func() { cancel(); <-done }
}

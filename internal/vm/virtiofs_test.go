package vm

import (
	"context"
	"testing"
)

func TestSupportsVirtioFS(t *testing.T) {
	if !SupportsVirtioFS(context.Background(), true) {
		t.Fatal("expected VirtioFS supported on macOS (writable)")
	}
	if !SupportsVirtioFS(context.Background(), false) {
		t.Fatal("expected VirtioFS supported on macOS (readonly)")
	}
}

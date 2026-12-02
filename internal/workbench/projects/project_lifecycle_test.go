package projects

import "testing"

func TestProjectShareCloseIsIdempotent(t *testing.T) {
	done := make(chan struct{})
	share := &projectShare{virtiofs: true, done: done}
	share.close()
	select {
	case <-done:
	default:
		t.Fatal("close did not mark share done")
	}
	// Repeated close/stop calls must not panic.
	share.close()
	share.stop()

	// Closing a share with nil done channel must be safe.
	(&projectShare{}).close()
}

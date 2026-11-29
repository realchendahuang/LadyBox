package env

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/gin-gonic/gin"
)

func TestStopPreemptsJobWithoutLosingStopResult(t *testing.T) {
	h := newTestHarness(t)
	started := make(chan struct{})
	release := make(chan struct{})
	defer close(release)

	_, err := h.svc.SubmitJob("start", func() error {
		close(started)
		ctx := h.svc.OperationContext()
		<-ctx.Done()
		return ctx.Err()
	})
	if err != nil {
		t.Fatalf("SubmitJob start: %v", err)
	}
	awaitJobSignal(t, started)

	afterCalled := false
	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	c.Request = httptest.NewRequest(http.MethodPost, "/api/stop", nil)

	h.svc.RequestStop(c, true, func() error {
		afterCalled = true
		return nil
	})
	if w.Code != http.StatusOK {
		t.Fatalf("RequestStop status = %d: %s", w.Code, w.Body.String())
	}

	snap := awaitJobIdle(t, &h.svc.jobs)
	if snap.Kind != "logout" || snap.Error != "" {
		t.Fatalf("stop job state = %+v", snap)
	}
	if !afterCalled {
		t.Fatal("stop afterSuccess hook was lost during preemption")
	}
}

func TestStopJobFailsPreservingStopError(t *testing.T) {
	h := newTestHarness(t)
	want := errors.New("stop after hook failed")
	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	c.Request = httptest.NewRequest(http.MethodPost, "/api/stop", nil)

	h.svc.RequestStop(c, true, func() error { return want })
	snap := awaitJobIdle(t, &h.svc.jobs)
	if snap.Kind != "logout" || snap.Error == "" {
		t.Fatalf("expected failed stop snapshot, got %+v", snap)
	}
}

func TestLogoutPreemptsSlowStartJobDeterministically(t *testing.T) {
	h := newTestHarness(t)
	started := make(chan struct{})
	release := make(chan struct{})

	_, err := h.svc.SubmitJob("start", func() error {
		close(started)
		// Deliberately keep the operation lock & Running=true even after cancel
		// until RequestStop has submitted the logout job.
		<-release
		return h.svc.OperationContext().Err()
	})
	if err != nil {
		t.Fatalf("SubmitJob start: %v", err)
	}
	awaitJobSignal(t, started)

	afterCalled := false
	w := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(w)
	c.Request = httptest.NewRequest(http.MethodPost, "/api/logout", nil)

	h.svc.RequestStop(c, true, func() error {
		afterCalled = true
		return nil
	})
	close(release)
	if w.Code != http.StatusOK {
		t.Fatalf("RequestStop logout status = %d: %s", w.Code, w.Body.String())
	}

	snap := awaitJobIdle(t, &h.svc.jobs)
	if snap.Kind != "logout" || snap.Error != "" {
		t.Fatalf("logout job state = %+v", snap)
	}
	if !afterCalled {
		t.Fatal("logout afterSuccess hook was not called")
	}
}

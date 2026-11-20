package env

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
)

func TestAcceptedJobOutlivesSubmittingHTTPRequest(t *testing.T) {
	h := newTestHarness(t)
	requestContext := make(chan context.Context, 1)
	jobContext := make(chan context.Context, 1)
	release := make(chan struct{})
	var once sync.Once
	finish := func() { once.Do(func() { close(release) }) }
	t.Cleanup(func() { finish(); h.svc.jobs.close() })

	r := gin.New()
	r.POST("/", func(c *gin.Context) {
		requestContext <- c.Request.Context()
		h.svc.Launch(c, "settings", func() error {
			ctx := h.svc.OperationContext()
			jobContext <- ctx
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-release:
				return nil
			}
		})
	})
	server := httptest.NewServer(r)
	defer server.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, server.URL, nil)
	if err != nil {
		t.Fatal(err)
	}
	response, err := server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, response.Body)
	_ = response.Body.Close()
	if response.StatusCode != http.StatusOK {
		t.Fatalf("job submission failed: %d", response.StatusCode)
	}
	cancel()
	awaitContext := func(contexts <-chan context.Context) context.Context {
		t.Helper()
		select {
		case value := <-contexts:
			return value
		case <-time.After(3 * time.Second):
			t.Fatal("request or accepted job did not start")
			return nil
		}
	}
	acceptedRequest := awaitContext(requestContext)
	awaitJobSignal(t, acceptedRequest.Done())
	acceptedJob := awaitContext(jobContext)
	if err := acceptedJob.Err(); err != nil {
		t.Fatalf("request completion cancelled accepted job: %v", err)
	}
	if !h.svc.jobs.snapshot().Running {
		t.Fatal("accepted job ended with request")
	}
	finish()
	state := awaitJobIdle(t, &h.svc.jobs)
	if state.Error != "" || state.Message != "已完成" {
		t.Fatalf("independent job failed: %+v", state)
	}
}

package appupdate

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/version"
)

func TestUpdateSourceRetryInstructions(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	for _, tc := range []struct {
		name    string
		status  int
		headers http.Header
		wait    time.Duration
	}{
		{"seconds", 429, http.Header{"Retry-After": {"3600"}}, time.Hour},
		{"date", 429, http.Header{"Retry-After": {now.Add(2 * time.Hour).Format(http.TimeFormat)}}, 2 * time.Hour},
		{"primary", 403, http.Header{"X-Ratelimit-Remaining": {"0"}, "X-Ratelimit-Reset": {strconv.FormatInt(now.Add(time.Hour).Unix(), 10)}}, time.Hour},
		{"both", 429, http.Header{"Retry-After": {"60"}, "X-Ratelimit-Remaining": {"0"}, "X-Ratelimit-Reset": {strconv.FormatInt(now.Add(time.Hour).Unix(), 10)}}, time.Hour},
		{"malformed", 429, http.Header{"Retry-After": {"9999999999999999999999"}}, 5 * time.Minute},
		{"past", 429, http.Header{"Retry-After": {now.Add(-time.Hour).Format(http.TimeFormat)}}, 5 * time.Minute},
		{"forbidden", 403, nil, 0},
		{"remaining", 403, http.Header{"X-Ratelimit-Remaining": {"10"}, "X-Ratelimit-Reset": {strconv.FormatInt(now.Add(time.Hour).Unix(), 10)}}, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client := &http.Client{Transport: roundTrip(func(r *http.Request) (*http.Response, error) {
				return &http.Response{StatusCode: tc.status, Header: tc.headers, Body: io.NopCloser(strings.NewReader("private response must stay out of errors")), Request: r}, nil
			})}
			_, err := findRelease(context.Background(), client, "0.1.0")
			if err == nil || strings.Contains(err.Error(), "private response") {
				t.Fatalf("unsafe error: %v", err)
			}
			var delayed interface{ RetryAt() time.Time }
			if tc.wait == 0 {
				if errors.As(err, &delayed) || !strings.Contains(err.Error(), "403") {
					t.Fatalf("ordinary forbidden misclassified: %v", err)
				}
				return
			}
			if !errors.As(err, &delayed) {
				t.Fatalf("retry deadline lost: %v", err)
			}
			if delta := delayed.RetryAt().Sub(now.Add(tc.wait)); delta < -time.Second || delta > 5*time.Second {
				t.Fatalf("wrong retry deadline: %s", delayed.RetryAt())
			}
			state := State{}
			state.fail(fmt.Errorf("wrapped: %w", err))
			data, _ := json.Marshal(state)
			var wire map[string]any
			_ = json.Unmarshal(data, &wire)
			if wire["retryAt"] != delayed.RetryAt().UTC().Format(time.RFC3339) {
				t.Fatalf("native protocol lost deadline: %s", data)
			}
			state.fail(errors.New("unrelated failure"))
			data, _ = json.Marshal(state)
			if !strings.Contains(string(data), `"retryAt":""`) {
				t.Fatalf("stale deadline retained by merging native bridge: %s", data)
			}
		})
	}
}

func TestNotFoundReleaseAppliesSixHourRetryCooldown(t *testing.T) {
	now := time.Now().UTC().Truncate(time.Second)
	client := &http.Client{Transport: roundTrip(func(r *http.Request) (*http.Response, error) {
		return &http.Response{
			StatusCode: http.StatusNotFound,
			Body:       io.NopCloser(strings.NewReader(`{"message":"Not Found"}`)),
			Request:    r,
		}, nil
	})}
	_, err := findRelease(context.Background(), client, "0.1.0")
	if err == nil || !strings.Contains(err.Error(), "HTTP 404") {
		t.Fatalf("expected HTTP 404 error, got %v", err)
	}
	var delayed interface{ RetryAt() time.Time }
	if !errors.As(err, &delayed) {
		t.Fatalf("expected 404 error to carry 6h RetryAt cooldown, got %T (%v)", err, err)
	}
	if delta := delayed.RetryAt().Sub(now.Add(notFoundRetryCooldown)); delta < -2*time.Second || delta > 10*time.Second {
		t.Fatalf("unexpected 404 RetryAt=%s (want ~%s)", delayed.RetryAt(), now.Add(notFoundRetryCooldown))
	}
	state := State{}
	state.fail(err)
	if state.RetryAt != delayed.RetryAt().UTC().Format(time.RFC3339) {
		t.Fatalf("expected State.RetryAt=%q, got %q", delayed.RetryAt().UTC().Format(time.RFC3339), state.RetryAt)
	}
}

func TestManualChecksAreNotLockedOutByFourOhFourCooldown(t *testing.T) {
	notFoundClient := &http.Client{Transport: roundTrip(func(r *http.Request) (*http.Response, error) {
		return &http.Response{
			StatusCode: http.StatusNotFound,
			Body:       io.NopCloser(strings.NewReader(`{"message":"Not Found"}`)),
			Request:    r,
		}, nil
	})}

	// 1. Explicit manual release check must NOT carry a 6h RetryAt cooldown on HTTP 404.
	_, err := findRelease(withCheckMode(context.Background(), checkModeManual), notFoundClient, "0.1.0")
	if err == nil || !strings.Contains(err.Error(), "HTTP 404") {
		t.Fatalf("expected HTTP 404 error, got %v", err)
	}
	var delayed interface{ RetryAt() time.Time }
	if errors.As(err, &delayed) {
		t.Fatalf("manual check HTTP 404 must not attach cooldown RetryAt=%s", delayed.RetryAt())
	}
	state := State{}
	state.fail(err)
	if state.RetryAt != "" {
		t.Fatalf("manual check HTTP 404 set State.RetryAt=%q, want empty", state.RetryAt)
	}

	// 2. Manual About page check (checkAbout) must NOT lock the user out for 6h on HTTP 404.
	about := checkAbout(context.Background(), notFoundClient, version.Build{Version: "0.1.0"})
	if about.Source.Status != "failed" || about.Release.Status != "failed" {
		t.Fatalf("expected failed about check on 404, got %+v", about)
	}
	if about.Source.RetryAt != "" || about.Release.RetryAt != "" {
		t.Fatalf("manual about check on 404 must not set RetryAt, got source=%q release=%q", about.Source.RetryAt, about.Release.RetryAt)
	}

	// 3. Explicit rate-limit responses (429) STILL set RetryAt even for manual checks.
	rateLimitedClient := &http.Client{Transport: roundTrip(func(r *http.Request) (*http.Response, error) {
		return &http.Response{
			StatusCode: http.StatusTooManyRequests,
			Header:     http.Header{"Retry-After": {"120"}},
			Body:       io.NopCloser(strings.NewReader(`{"message":"rate limit"}`)),
			Request:    r,
		}, nil
	})}
	_, rlErr := findRelease(withCheckMode(context.Background(), checkModeManual), rateLimitedClient, "0.1.0")
	if !errors.As(rlErr, &delayed) {
		t.Fatalf("manual check HTTP 429 must retain RetryAt rate limit, got %v", rlErr)
	}

	// 4. parseRunArgs distinguishes automatic poll vs manual check/download.
	for _, tc := range []struct {
		args   []string
		op     string
		manual bool
		ok     bool
	}{
		{[]string{"check"}, "check", false, true},
		{[]string{"check", "--manual"}, "check", true, true},
		{[]string{"download"}, "download", true, true},
		{[]string{"download", "--manual"}, "download", true, true},
		{[]string{"check", "--bogus"}, "", false, false},
		{nil, "", false, false},
	} {
		op, manual, ok := parseRunArgs(tc.args)
		if op != tc.op || manual != tc.manual || ok != tc.ok {
			t.Fatalf("parseRunArgs(%v) = (%q, %v, %v), want (%q, %v, %v)", tc.args, op, manual, ok, tc.op, tc.manual, tc.ok)
		}
	}
}

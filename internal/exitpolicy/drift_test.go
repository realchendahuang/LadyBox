package exitpolicy

import (
	"context"
	"io"
	"net"
	"net/http"
	"strings"
	"testing"
)

func TestExitPolicyTimezoneASNAndAdministrativeSuffixNormalization(t *testing.T) {
	base := Location{
		IP:          "8.8.8.8",
		CountryCode: "US",
		Region:      "California",
		City:        "Los Angeles",
		Timezone:    "America/Los_Angeles",
		ASN:         "AS15169",
	}
	policy := Policy{
		Mode:        "dynamic",
		Scope:       "city",
		CountryCode: "US",
		Region:      "California",
		City:        "Los Angeles",
		Timezone:    "America/Los_Angeles",
		ASN:         "15169",
	}.Normalized()

	if policy.ASN != "AS15169" {
		t.Fatalf("ASN normalization = %q, want AS15169", policy.ASN)
	}
	if err := policy.Validate(); err != nil {
		t.Fatalf("valid policy rejected: %v", err)
	}

	// Matching administrative suffix variants ("California State", "Los Angeles City") must pass.
	withSuffix := base
	withSuffix.IP = "8.8.4.4"
	withSuffix.Region = "California State"
	withSuffix.City = "Los Angeles City"
	if got, msg := policy.Evaluate("8.8.4.4", &withSuffix); got != Passed {
		t.Fatalf("administrative suffix rejected: %s (%s)", got, msg)
	}

	// Timezone drift (e.g. country-scoped US node rotating from LA to NY) must fail when Timezone is bound.
	countryBound := Policy{Mode: "dynamic", Scope: "country", CountryCode: "US", Timezone: "America/Los_Angeles"}
	ny := Location{IP: "1.1.1.1", CountryCode: "US", Region: "New York", City: "New York", Timezone: "America/New_York", ASN: "AS15169"}
	if got, msg := countryBound.Evaluate("1.1.1.1", &ny); got != Failed || !strings.Contains(msg, "时区") {
		t.Fatalf("timezone drift accepted: %s (%s)", got, msg)
	}

	// ASN drift (e.g. residential ISP suddenly rotating to datacenter ASN) must fail when ASN is bound.
	asnChanged := base
	asnChanged.IP = "1.1.1.1"
	asnChanged.ASN = "AS13335"
	if got, msg := policy.Evaluate("1.1.1.1", &asnChanged); got != Failed || !strings.Contains(msg, "ASN") {
		t.Fatalf("ASN drift accepted: %s (%s)", got, msg)
	}

	// Missing ASN when ASN is bound must return Unknown (never silently pass).
	asnMissing := base
	asnMissing.ASN = ""
	if got, _ := policy.Evaluate("8.8.8.8", &asnMissing); got != Unknown {
		t.Fatalf("missing ASN accepted as %s, want Unknown", got)
	}
}

func TestLocationParsesASNFormats(t *testing.T) {
	for _, tc := range []struct {
		name string
		body string
		want string
	}{
		{"connection-numeric", `{"success":true,"ip":"8.8.8.8","country":"United States","country_code":"US","timezone":{"id":"America/Los_Angeles"},"connection":{"asn":15169}}`, "AS15169"},
		{"top-level-string-with-org", `{"success":true,"ip":"8.8.8.8","country":"United States","country_code":"US","timezone":"America/Los_Angeles","asn":"AS13335 Cloudflare, Inc."}`, "AS13335"},
		{"top-level-numeric", `{"success":true,"ip":"8.8.8.8","country":"United States","country_code":"US","timezone":"America/Los_Angeles","asn":20940}`, "AS20940"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client := &http.Client{Transport: locationTransport(func(r *http.Request) (*http.Response, error) {
				return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(tc.body))}, nil
			})}
			loc, err := Lookup(context.Background(), client, net.ParseIP("8.8.8.8"))
			if err != nil || loc.ASN != tc.want {
				t.Fatalf("Lookup ASN = (%q, %v), want %q", loc.ASN, err, tc.want)
			}
		})
	}
}

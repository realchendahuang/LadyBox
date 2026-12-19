package exitpolicy

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
)

func TestLookupIPIntelNativeResidentialAndCache(t *testing.T) {
	ClearIPIntelCache()
	var iqHits atomic.Int32
	var rdapHits atomic.Int32
	var iqUA atomic.Value
	var rdapUA atomic.Value

	iqSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		iqHits.Add(1)
		iqUA.Store(r.Header.Get("User-Agent"))
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"ip": "203.0.113.10",
			"isp": {"asn": "AS7922", "org": "Comcast Cable Communications", "isp": "Comcast"},
			"location": {"country_code": "US"},
			"risk": {"is_mobile": false, "is_vpn": false, "is_tor": false, "is_proxy": false, "is_datacenter": false, "risk_score": 8}
		}`))
	}))
	defer iqSrv.Close()

	rdapSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rdapHits.Add(1)
		rdapUA.Store(r.Header.Get("User-Agent"))
		w.Header().Set("Content-Type", "application/rdap+json")
		_, _ = w.Write([]byte(`{"country": "US", "handle": "NET-203-0-113-0-1"}`))
	}))
	defer rdapSrv.Close()

	oldIQ, oldRDAP, oldLocal := ipQueryBaseURL, rdapBaseURL, allowLocalRDAPForTest
	ipQueryBaseURL = iqSrv.URL + "/"
	rdapBaseURL = rdapSrv.URL + "/"
	allowLocalRDAPForTest = true
	defer func() {
		ipQueryBaseURL, rdapBaseURL, allowLocalRDAPForTest = oldIQ, oldRDAP, oldLocal
		ClearIPIntelCache()
	}()

	intel := LookupIPIntelCached(context.Background(), iqSrv.Client(), "203.0.113.10", "US", "")
	if intel.Source != "ipquery+rdap" {
		t.Fatalf("expected source ipquery+rdap, got %q", intel.Source)
	}
	if ua, _ := iqUA.Load().(string); strings.Contains(strings.ToLower(ua), "ladybox") {
		t.Fatalf("ipquery leaked branded User-Agent: %q", ua)
	}
	if ua, _ := rdapUA.Load().(string); strings.Contains(strings.ToLower(ua), "ladybox") {
		t.Fatalf("rdap leaked branded User-Agent: %q", ua)
	}
	if intel.NativeIP == nil || !*intel.NativeIP {
		t.Fatalf("expected NativeIP=true for US==US, got %+v", intel.NativeIP)
	}
	if intel.RiskScore == nil || *intel.RiskScore != 8 {
		t.Fatalf("expected risk_score=8, got %+v", intel.RiskScore)
	}
	class, _ := ClassifyExitClass(intel, "")
	if class != "residential" {
		t.Fatalf("expected residential class, got %q", class)
	}

	// Second call should hit cache without hitting HTTP servers again
	_ = LookupIPIntelCached(context.Background(), iqSrv.Client(), "203.0.113.10", "US", "")
	if iqHits.Load() != 1 || rdapHits.Load() != 1 {
		t.Fatalf("expected 1 cached hit each, got iq=%d rdap=%d", iqHits.Load(), rdapHits.Load())
	}
}

func TestLookupIPIntelBroadcastAndHighRisk(t *testing.T) {
	ClearIPIntelCache()
	iqSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"ip": "198.51.100.77",
			"isp": {"asn": "AS9009", "org": "M247 Europe SRL"},
			"location": {"country_code": "US"},
			"risk": {"is_mobile": false, "is_vpn": true, "is_tor": false, "is_proxy": true, "is_datacenter": true, "risk_score": 82}
		}`))
	}))
	defer iqSrv.Close()

	rdapSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/rdap+json")
		_, _ = w.Write([]byte(`{"country": "RO"}`))
	}))
	defer rdapSrv.Close()

	oldIQ, oldRDAP, oldLocal := ipQueryBaseURL, rdapBaseURL, allowLocalRDAPForTest
	ipQueryBaseURL = iqSrv.URL + "/"
	rdapBaseURL = rdapSrv.URL + "/"
	allowLocalRDAPForTest = true
	defer func() {
		ipQueryBaseURL, rdapBaseURL, allowLocalRDAPForTest = oldIQ, oldRDAP, oldLocal
		ClearIPIntelCache()
	}()

	intel := LookupIPIntel(context.Background(), iqSrv.Client(), "198.51.100.77", "US", "")
	if intel.NativeIP == nil || *intel.NativeIP {
		t.Fatalf("expected broadcast IP (NativeIP=false) for RIR=RO vs Geo=US, got %+v", intel.NativeIP)
	}
	if intel.RIRCountry != "RO" {
		t.Fatalf("expected RIRCountry=RO, got %q", intel.RIRCountry)
	}
	class, _ := ClassifyExitClass(intel, "")
	if class != "high_risk" {
		t.Fatalf("expected high_risk for proxy/risk_score=82, got %q", class)
	}
}

func TestLookupIPIntelLocalFallback(t *testing.T) {
	intel := LookupIPIntel(context.Background(), nil, "198.51.100.20", "JP", "AS14061 DigitalOcean")
	if intel.Source != "local_fallback" {
		t.Fatalf("expected local_fallback, got %q", intel.Source)
	}
	if !intel.IsDatacenter {
		t.Fatalf("expected DigitalOcean to be marked datacenter in local fallback")
	}
	class, provider := ClassifyExitClass(intel, "AS14061 DigitalOcean")
	if class != "hosting" || provider == "" {
		t.Fatalf("expected hosting/DigitalOcean, got class=%q provider=%q", class, provider)
	}
}

func TestRDAPRedirectRejectsLoopbackAndPlainHTTPInProduction(t *testing.T) {
	allowLocalRDAPForTest = false
	for _, raw := range []string{
		"http://127.0.0.1:8080/ip/1.1.1.1",
		"https://127.0.0.1/ip/1.1.1.1",
		"http://localhost:17890/proxies",
		"https://localhost/ip/1.1.1.1",
		"http://rdap.arin.net/registry/ip/1.1.1.1",
		"https://evil.example.com/ip/1.1.1.1",
	} {
		u, err := url.Parse(raw)
		if err != nil {
			t.Fatalf("parse %q: %v", raw, err)
		}
		if isAllowedRDAPURL(u) {
			t.Fatalf("expected RDAP redirect target %q to be rejected", raw)
		}
	}
	for _, raw := range []string{
		"https://rdap.org/ip/1.1.1.1",
		"https://rdap.arin.net/registry/ip/1.1.1.1",
		"https://rdap.db.ripe.net/ip/1.1.1.1",
		"https://rdap.apnic.net/ip/1.1.1.1",
	} {
		u, err := url.Parse(raw)
		if err != nil {
			t.Fatalf("parse %q: %v", raw, err)
		}
		if !isAllowedRDAPURL(u) {
			t.Fatalf("expected authoritative HTTPS RDAP target %q to be allowed", raw)
		}
	}
}

func TestClassifyExitClassDoesNotPromoteEmptyASNToResidential(t *testing.T) {
	lowScore := 5
	native := true
	emptyASN := IPIntel{
		IP:        "203.0.113.55",
		Source:    "ipquery+rdap",
		RiskScore: &lowScore,
		NativeIP:  &native,
	}
	if class, _ := ClassifyExitClass(emptyASN, ""); class != "unknown" {
		t.Fatalf("empty ASN with low ipquery score misclassified as %q, want unknown", class)
	}
	// With a known non-hosting ASN, low risk native ipquery may classify as residential.
	knownASN := emptyASN
	knownASN.ASN = "AS64512 Example Regional ISP"
	if class, _ := ClassifyExitClass(knownASN, ""); class != "residential" {
		t.Fatalf("known non-hosting ASN with low risk classified as %q, want residential", class)
	}
}

func TestEvaluateReputationUnifiedPolicy(t *testing.T) {
	intPtr := func(v int) *int { return &v }
	cases := []struct {
		name         string
		intel        IPIntel
		fallbackASN  string
		blockHosting bool
		want         State
	}{
		{
			name:         "tor unconditionally failed even when blockHosting is false",
			intel:        IPIntel{IsTor: true, Source: "ipquery"},
			blockHosting: false,
			want:         Failed,
		},
		{
			name:         "tor failed when blockHosting is true",
			intel:        IPIntel{IsTor: true, Source: "ipquery"},
			blockHosting: true,
			want:         Failed,
		},
		{
			name:         "high risk score blocked when blockHosting is true",
			intel:        IPIntel{ASN: "AS7922 Comcast", RiskScore: intPtr(65), Source: "ipquery"},
			blockHosting: true,
			want:         Failed,
		},
		{
			name:         "proxy blocked when blockHosting is true",
			intel:        IPIntel{ASN: "AS7922 Comcast", IsProxy: true, Source: "ipquery"},
			blockHosting: true,
			want:         Failed,
		},
		{
			name:         "datacenter blocked when blockHosting is true",
			intel:        IPIntel{ASN: "AS64512 Custom", IsDatacenter: true, Source: "ipquery"},
			blockHosting: true,
			want:         Failed,
		},
		{
			name:         "hosting ASN blocked when blockHosting is true",
			intel:        IPIntel{Source: "local_fallback"},
			fallbackASN:  "AS14061 DigitalOcean",
			blockHosting: true,
			want:         Failed,
		},
		{
			name:         "vpn blocked when blockHosting is true",
			intel:        IPIntel{ASN: "AS64512 Example", IsVPN: true, RiskScore: intPtr(10), Source: "ipquery"},
			blockHosting: true,
			want:         Failed,
		},
		{
			name:         "vpn and hosting allowed when blockHosting is false",
			intel:        IPIntel{ASN: "AS14061 DigitalOcean", IsDatacenter: true, IsVPN: true, RiskScore: intPtr(70), Source: "ipquery"},
			blockHosting: false,
			want:         Passed,
		},
		{
			name:         "clean residential passes when blockHosting is true",
			intel:        IPIntel{ASN: "AS7922 Comcast", RiskScore: intPtr(8), Source: "ipquery+rdap"},
			blockHosting: true,
			want:         Passed,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, msg := EvaluateReputation(tc.intel, tc.fallbackASN, tc.blockHosting)
			if got != tc.want || msg == "" {
				t.Fatalf("EvaluateReputation() = (%q, %q), want %q with non-empty reason", got, msg, tc.want)
			}
		})
	}
}

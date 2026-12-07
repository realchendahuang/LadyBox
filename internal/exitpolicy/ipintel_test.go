package exitpolicy

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync/atomic"
	"testing"
)

func TestLookupIPIntelNativeResidentialAndCache(t *testing.T) {
	ClearIPIntelCache()
	var iqHits atomic.Int32
	var rdapHits atomic.Int32

	iqSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		iqHits.Add(1)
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

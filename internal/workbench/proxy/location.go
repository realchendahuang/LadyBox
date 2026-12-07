package proxy

import (
	"context"
	"errors"
	"net"
	"net/http"
	"time"

	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/exitpolicy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

// ExitLocation converts a core.Location into a cage.ExitLocation policy evaluation value.
func ExitLocation(l core.Location) cage.ExitLocation {
	return cage.ExitLocation{
		IP:          l.IP,
		CountryCode: l.CountryCode,
		Region:      l.Region,
		City:        l.City,
		Timezone:    l.Timezone,
		ASN:         l.ASN,
	}
}

func lookupLocationWith(ctx context.Context, address net.IP, fn func(context.Context, net.IP) (exitpolicy.Location, error)) (core.Location, error) {
	loc, err := fn(ctx, address)
	if err != nil {
		return core.Location{}, err
	}
	locale, browser := LanguageSuggestion(loc.CountryCode)
	return core.Location{
		IP:                       loc.IP,
		Country:                  loc.Country,
		CountryCode:              loc.CountryCode,
		Region:                   loc.Region,
		RegionCode:               loc.RegionCode,
		City:                     loc.City,
		Timezone:                 loc.Timezone,
		ASN:                      loc.ASNDisplay(),
		CheckedAt:                loc.CheckedAt,
		SuggestedLocale:          locale,
		SuggestedBrowserLanguage: browser,
	}, nil
}

// LookupLocation queries the ordered geolocation providers using client for address.
func LookupLocation(ctx context.Context, client *http.Client, address net.IP) (core.Location, error) {
	return lookupLocationWith(ctx, address, func(ctx context.Context, addr net.IP) (exitpolicy.Location, error) {
		return exitpolicy.Lookup(ctx, client, addr)
	})
}

// ProbeLocation uses the same fail-closed transport as the VM. No host resolver,
// environment proxy, or direct fallback participates, including redirects.
func ProbeLocation(ctx context.Context, c cage.Config) (core.Location, error) {
	ip, err := cage.ProbeExitIP(ctx, c)
	if err != nil {
		return core.Location{}, err
	}
	if state, message := exitpolicy.CheckExitCountry(ip, nil); state == cage.CheckFailed {
		return core.Location{IP: ip, CheckedAt: time.Now()}, errors.New(message)
	}
	loc, err := ProbeLocationForIP(ctx, c, ip)
	if err != nil {
		return core.Location{IP: ip, CheckedAt: time.Now()}, err
	}
	observed := ExitLocation(loc)
	if state, message := exitpolicy.CheckExitCountry(ip, &observed); state != cage.CheckPassed {
		return loc, errors.New(message)
	}
	return loc, nil
}

// ProbeEnvironmentLocation probes exit location while preserving mandatory country evidence.
func ProbeEnvironmentLocation(ctx context.Context, c cage.Config, _ core.Preferences) (core.Location, error) {
	return ProbeLocation(ctx, c)
}

// ProbeLocationForIP resolves geolocation for an already-measured exit IP through c's proxy egress.
func ProbeLocationForIP(ctx context.Context, c cage.Config, ip string) (core.Location, error) {
	address := net.ParseIP(ip)
	if address == nil {
		return core.Location{}, errors.New("出口地址无效")
	}
	e, err := cage.NewEgress(c)
	if err != nil {
		return core.Location{}, err
	}
	transport := &http.Transport{Proxy: nil, DialContext: e.DialContext, ForceAttemptHTTP2: true}
	defer transport.CloseIdleConnections()
	client := &http.Client{
		Transport: transport,
		Timeout:   8 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return errors.New("redirect refused")
		},
	}
	scopeKey := c.ProxyURL + "|" + c.ProxyRevision
	loc, err := lookupLocationWith(ctx, address, func(ctx context.Context, addr net.IP) (exitpolicy.Location, error) {
		return exitpolicy.LookupCached(ctx, scopeKey, client, addr)
	})
	if err != nil {
		return loc, err
	}
	intel := exitpolicy.LookupIPIntelCached(ctx, client, ip, loc.CountryCode, loc.ASN)
	loc.RIRCountry = intel.RIRCountry
	loc.NativeIP = intel.NativeIP
	loc.RiskScore = intel.RiskScore
	loc.IsDatacenter = intel.IsDatacenter
	loc.IsProxy = intel.IsProxy
	loc.IsVPN = intel.IsVPN
	loc.IsMobile = intel.IsMobile
	loc.IntelSource = intel.Source
	if loc.ASN == "" && intel.ASN != "" {
		loc.ASN = intel.ASN
	}
	return loc, nil
}

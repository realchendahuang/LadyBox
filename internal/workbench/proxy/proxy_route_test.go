package proxy

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

func TestProxyRouteAPIIsAtomicAndSurvivesRefresh(t *testing.T) {
	h := newProxyHarness(t)
	p, _ := managedproxy.Load(h.profile)
	entry := p.Selected
	if err := p.Import("home", "https://example.com/home?token=private-token", []byte(`proxies: [{name: home, type: http, server: 127.0.0.1, port: 1080, password: private-password}]`), "home", 0, ""); err != nil {
		t.Fatal(err)
	}
	exit := p.Sources[1].Nodes[0].ID
	if err := p.Save(h.profile); err != nil {
		t.Fatal(err)
	}
	oldValidate, oldStart, oldFetch := validateProxyCore, startProxyCore, fetchProxySource
	t.Cleanup(func() { validateProxyCore, startProxyCore, fetchProxySource = oldValidate, oldStart, oldFetch })
	validateProxyCore = func(_ context.Context, profile string, p managedproxy.Store) error {
		_, err := p.Runtime(profile)
		return err
	}
	failStart := false
	startProxyCore = func(context.Context, string, managedproxy.Store) error {
		if failStart {
			return errors.New("test core startup failed")
		}
		return nil
	}
	body, _ := json.Marshal(ProxyInput{NodeIDs: []string{entry, exit}})
	if w := h.request("POST", "/api/proxy/route", h.origin, string(body), false); w.Code != http.StatusUnauthorized {
		t.Fatal("unauthenticated chain accepted", w.Code)
	}
	if w := h.request("POST", "/api/proxy/route", h.origin, string(body), true); w.Code != http.StatusOK {
		t.Fatal(w.Code, w.Body.String())
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		job := h.jobs.Snapshot()
		if !job.Running {
			if job.Error != "" {
				t.Fatal(job.Error)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("chain apply did not finish")
		}
		time.Sleep(10 * time.Millisecond)
	}
	applied, _ := managedproxy.Load(h.profile)
	if !reflect.DeepEqual(applied.Chain, []string{entry, exit}) || applied.Selected != exit || applied.Revision == p.Revision {
		t.Fatal("chain not applied atomically", applied.Chain)
	}
	w := h.request("GET", "/api/proxy", h.origin, "", true)
	var view struct {
		Route []string `json:"route"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &view); err != nil || !reflect.DeepEqual(view.Route, applied.Chain) {
		t.Fatal("chain status missing", err, w.Body.String())
	}
	for _, secret := range []string{"private-token", "private-password", p.Auth} {
		if strings.Contains(w.Body.String(), secret) {
			t.Fatal("chain status leaked credentials")
		}
	}
	cfgBefore, _ := core.LoadConfig(h.configPath)
	failStart = true
	if err := h.svc.changeProxy("route", ProxyInput{NodeIDs: []string{exit}}, nil); err == nil {
		t.Fatal("startup failure accepted")
	}
	after, _ := managedproxy.Load(h.profile)
	cfgAfter, _ := core.LoadConfig(h.configPath)
	if !reflect.DeepEqual(after, applied) || !reflect.DeepEqual(cfgAfter, cfgBefore) {
		t.Fatal("failed chain application replaced last saved route")
	}
	failStart = false
	if err := h.svc.changeProxy("route", ProxyInput{NodeIDs: []string{entry, entry}}, nil); err == nil {
		t.Fatal("repeated node accepted")
	}
	if err := h.svc.changeProxy("delete", ProxyInput{ID: "source"}, nil); err == nil {
		t.Fatal("active transit source removed")
	}
	fetchProxySource = func(context.Context, *http.Client, string) ([]byte, string, error) {
		return []byte(`proxies: [{name: home, type: http, server: 127.0.0.1, port: 2080, password: updated}]`), "", nil
	}
	if err := h.svc.changeProxy("refresh", ProxyInput{ID: "home", HostDownload: true}, nil); err != nil {
		t.Fatal(err)
	}
	refreshed, _ := managedproxy.Load(h.profile)
	if !reflect.DeepEqual(refreshed.Chain, applied.Chain) || refreshed.Sources[1].Nodes[0].Config["password"] != "updated" {
		t.Fatal("subscription refresh lost the chain")
	}
	fetchProxySource = func(context.Context, *http.Client, string) ([]byte, string, error) {
		return []byte(`proxies: [{name: replacement, type: http, server: 127.0.0.1, port: 3080}]`), "", nil
	}
	if err := h.svc.changeProxy("refresh", ProxyInput{ID: "home", HostDownload: true}, nil); err == nil {
		t.Fatal("missing exit silently replaced")
	}
	retained, _ := managedproxy.Load(h.profile)
	if !reflect.DeepEqual(retained.Chain, applied.Chain) || retained.Sources[1].Nodes[0].ID != exit {
		t.Fatal("missing node refresh discarded the working chain")
	}
	if err := h.svc.changeProxy("route", ProxyInput{NodeIDs: []string{exit}}, nil); err != nil {
		t.Fatal(err)
	}
	if err := h.svc.changeProxy("delete", ProxyInput{ID: "home"}, nil); err != nil {
		t.Fatal("single-node source could not be deleted", err)
	}
	deleted, _ := managedproxy.Load(h.profile)
	if deleted.Selected != "" || len(deleted.Chain) != 0 {
		t.Fatal("deleted single-node source retained an active route")
	}
}

// 回归 #275：链 [A,B] 后 select A 曾把链改写成 [A,A] 而报“代理链不能重复使用同一个节点”。
func TestProxySelectReplacesExistingChain(t *testing.T) {
	h := newProxyHarness(t)
	p, _ := managedproxy.Load(h.profile)
	a := p.Selected
	if err := p.Import("home", "", []byte(`proxies: [{name: home, type: http, server: 127.0.0.1, port: 1080}]`), "home", 0, ""); err != nil {
		t.Fatal(err)
	}
	b := p.Sources[1].Nodes[0].ID
	if err := p.Save(h.profile); err != nil {
		t.Fatal(err)
	}
	oldValidate, oldStart := validateProxyCore, startProxyCore
	t.Cleanup(func() { validateProxyCore, startProxyCore = oldValidate, oldStart })
	validateProxyCore = func(_ context.Context, profile string, p managedproxy.Store) error {
		_, err := p.Runtime(profile)
		return err
	}
	failStart := false
	startProxyCore = func(context.Context, string, managedproxy.Store) error {
		if failStart {
			return errors.New("test core startup failed")
		}
		return nil
	}
	if err := h.svc.changeProxy("route", ProxyInput{NodeIDs: []string{a, b}}, nil); err != nil {
		t.Fatal(err)
	}
	chained, _ := managedproxy.Load(h.profile)
	if !reflect.DeepEqual(chained.Chain, []string{a, b}) {
		t.Fatal("chain not configured", chained.Chain)
	}

	// 失败时状态保持原链。
	failStart = true
	if err := h.svc.changeProxy("select", ProxyInput{NodeID: a}, nil); err == nil {
		t.Fatal("startup failure accepted")
	}
	if after, _ := managedproxy.Load(h.profile); !reflect.DeepEqual(after, chained) {
		t.Fatal("failed select changed the saved route")
	}
	if err := h.svc.changeProxy("select", ProxyInput{NodeID: "missing"}, nil); err == nil {
		t.Fatal("unknown node accepted")
	}
	if after, _ := managedproxy.Load(h.profile); !reflect.DeepEqual(after, chained) {
		t.Fatal("rejected select changed the saved route")
	}
	failStart = false

	// 链成员（入口 A 与出口 B）都能被选为单节点出口。
	for _, id := range []string{a, b} {
		if err := h.svc.changeProxy("route", ProxyInput{NodeIDs: []string{a, b}}, nil); err != nil {
			t.Fatal(err)
		}
		if err := h.svc.changeProxy("select", ProxyInput{NodeID: id}, nil); err != nil {
			t.Fatalf("select %s: %v", id, err)
		}
		got, _ := managedproxy.Load(h.profile)
		route, err := got.Route()
		if err != nil || got.Selected != id || len(got.Chain) != 0 || !reflect.DeepEqual(route, []string{id}) {
			t.Fatal("select did not leave a single-node route", got.Chain, route, err)
		}
	}
	// 无链时的普通 select 与随后的 route 仍然可用。
	if err := h.svc.changeProxy("select", ProxyInput{NodeID: b}, nil); err != nil {
		t.Fatal(err)
	}
	if err := h.svc.changeProxy("route", ProxyInput{NodeIDs: []string{a}}, nil); err != nil {
		t.Fatal(err)
	}
}

package accounts

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"al.essio.dev/pkg/shellescape"
	"github.com/sylvinus/agent-vm/internal/cage"
	"github.com/sylvinus/agent-vm/internal/managedproxy"
	"github.com/sylvinus/agent-vm/internal/vzengine"
)

type guestAccountNetnsEntry struct {
	IP      string `json:"ip"`
	Gateway string `json:"gateway"`
}

func (s *Service) hasActiveConcurrentExit(accountID, targetNodeID string) bool {
	if s == nil || accountID == "" || targetNodeID == "" {
		return false
	}
	s.concurrentExitsMu.Lock()
	defer s.concurrentExitsMu.Unlock()
	return s.concurrentExits != nil && s.concurrentExits[accountID] == targetNodeID
}

// SyncConcurrentAccountExits allocates per-account dedicated Mihomo listeners
// (17900-17999) and deterministic guest netns IPs (192.168.105.100+) for every
// enabled account with a BoundExitNode, hot-loads the source-IP routing table
// into vz-hostagent over ha.sock (zero VM restart), and syncs
// /etc/workbench/account-netns.json inside the running guest.
func (s *Service) SyncConcurrentAccountExits(ctx context.Context) ([]cage.AccountRouteSpec, error) {
	if s == nil {
		return nil, nil
	}
	profileDir := s.profileDir()
	if strings.TrimSpace(profileDir) == "" {
		return nil, nil
	}
	store, err := managedproxy.Load(profileDir)
	if err != nil {
		return nil, err
	}
	list, err := s.loadClaudeAccounts()
	if err != nil {
		return nil, err
	}
	sort.Slice(list.Accounts, func(i, j int) bool {
		return list.Accounts[i].ID < list.Accounts[j].ID
	})

	routes := make([]cage.AccountRouteSpec, 0)
	guestNetns := make(map[string]guestAccountNetnsEntry)
	activeMap := make(map[string]string)
	desiredListenerIDs := make(map[string]bool)
	beforeListeners, _ := json.Marshal(store.Listeners)
	slot := 0

	for _, acct := range list.Accounts {
		bound := strings.TrimSpace(acct.BoundExitNode)
		if !acct.Enabled || acct.Archived || acct.Banned || bound == "" {
			continue
		}
		node, ok := store.FindByIDOrName(bound)
		if !ok {
			continue
		}
		listenerID := "acct-" + acct.ID
		if len(listenerID) > 48 {
			listenerID = listenerID[:48]
		}
		label := acct.Label
		if label == "" {
			label = acct.Email
		}
		dl, err := store.EnsureDedicatedListener(listenerID, label, node.ID, 0)
		if err != nil {
			continue
		}
		desiredListenerIDs[listenerID] = true
		guestIP, err := vzengine.AccountGuestIP(slot)
		if err != nil {
			break
		}
		slot++
		routes = append(routes, cage.AccountRouteSpec{
			AccountID: acct.ID,
			GuestIP:   guestIP.String(),
			ProxyURL:  dl.Endpoint(),
		})
		guestNetns[acct.guestID()] = guestAccountNetnsEntry{
			IP:      guestIP.String(),
			Gateway: vzengine.DefaultGatewayIP,
		}
		activeMap[acct.ID] = node.ID
	}

	// Prune stale per-account dedicated listeners whose account was unbound/disabled/removed.
	if len(store.Listeners) > 0 {
		kept := store.Listeners[:0]
		for _, l := range store.Listeners {
			if strings.HasPrefix(l.ID, "acct-") && !desiredListenerIDs[l.ID] {
				continue
			}
			kept = append(kept, l)
		}
		store.Listeners = kept
	}

	afterListeners, _ := json.Marshal(store.Listeners)
	if string(beforeListeners) != string(afterListeners) {
		if err := store.Save(profileDir); err != nil {
			return nil, fmt.Errorf("save dedicated listeners: %w", err)
		}
		// Best-effort hot reload of running Mihomo core so newly bound 17900+ listeners
		// open immediately; if Mihomo is not running yet, next Start picks them up.
		_ = managedproxy.ReloadListeners(ctx, profileDir, store)
	}

	// Push live per-account source-IP egress routes into vz-hostagent via ha.sock.
	if s.deps.Guest != nil {
		if instDir := strings.TrimSpace(s.deps.Guest.InstanceDir()); instDir != "" {
			haSock := filepath.Join(instDir, vzengine.HostAgentSock)
			if _, statErr := os.Stat(haSock); statErr == nil {
				if err := vzengine.SyncAccountRoutes(ctx, haSock, routes); err != nil {
					return nil, err
				}
			}
		}
		// Sync root-owned /etc/workbench/account-netns.json inside the running guest.
		if raw, err := json.MarshalIndent(guestNetns, "", "  "); err == nil {
			script := fmt.Sprintf(
				"sudo install -d -m 0755 /etc/workbench && printf '%%s\\n' %s | sudo tee /etc/workbench/account-netns.json >/dev/null && sudo chmod 0644 /etc/workbench/account-netns.json",
				shellescape.Quote(string(raw)),
			)
			_, _ = s.deps.Guest.GuestQuick(ctx, script)
		}
	}

	s.concurrentExitsMu.Lock()
	s.concurrentExits = activeMap
	s.concurrentExitsMu.Unlock()
	return routes, nil
}

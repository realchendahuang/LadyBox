import {
  buildCleanChromeUserAgent,
  buildUserAgentMetadata,
  expandAcceptLanguages,
  resolveAccountPolicyFromRuntime,
} from "./policy.mjs";

/**
 * Manages CDP Emulation overrides (timezone, locale, User-Agent + Client Hints)
 * on isolated WebContents, covering OOPIFs and Workers via Target.setAutoAttach
 * WITHOUT calling Runtime.enable on normal browsing pages (anti-Turnstile rule).
 */
export class EmulationController {
  constructor({ chromeVersion }) {
    this.chromeVersion = chromeVersion || process.versions.chrome || "134.0.0.0";
    this.userAgent = buildCleanChromeUserAgent("", this.chromeVersion);
    this.userAgentMetadata = buildUserAgentMetadata(this.chromeVersion);
    this.tracked = new Map(); // webContentsId -> { wc, policy, attachedSessions: Set<string>, reattachTimer }
  }

  _buildEmulationPayloads(policy) {
    const timezone = typeof policy?.timezone === "string" ? policy.timezone.trim() : "";
    const language = (typeof policy?.language === "string" && policy.language.trim()) || "en-US";
    const acceptLanguage = expandAcceptLanguages(policy?.accept_languages || language);
    return {
      timezone,
      locale: language.replace(/-/g, "_"),
      uaParams: {
        userAgent: this.userAgent,
        acceptLanguage,
        platform: "MacIntel",
        userAgentMetadata: this.userAgentMetadata,
      },
    };
  }

  async _applyToTarget(wc, policy, sessionId, entry = null) {
    if (!wc || wc.isDestroyed() || !wc.debugger.isAttached() || entry?.detached) return;
    const { timezone, locale, uaParams } = this._buildEmulationPayloads(policy);
    const send = (method, params) => {
      if (entry?.detached || wc.isDestroyed() || !wc.debugger.isAttached()) {
        return Promise.resolve();
      }
      const p = sessionId
        ? wc.debugger.sendCommand(method, params, sessionId)
        : wc.debugger.sendCommand(method, params);
      return Promise.race([
        p.catch(() => {}),
        new Promise((resolve) => {
          const t = setTimeout(resolve, 2500);
          t.unref?.();
        }),
      ]);
    };

    const ops = [send("Emulation.setUserAgentOverride", uaParams)];
    if (timezone) {
      ops.push(send("Emulation.setTimezoneOverride", { timezoneId: timezone }));
    }
    if (locale) {
      ops.push(send("Emulation.setLocaleOverride", { locale }));
    }
    await Promise.all(ops);
  }

  _unbindEntryListeners(entry) {
    if (!entry || !entry.listeners) return;
    const { wc, listeners } = entry;
    try {
      wc.debugger?.off?.("message", listeners.onMessage);
      wc.debugger?.off?.("detach", listeners.onDetach);
      wc.off?.("devtools-closed", listeners.onDevToolsClosed);
      wc.off?.("destroyed", listeners.onDestroyed);
    } catch {}
    entry.listeners = null;
    entry.listenersBound = false;
  }

  _policySignature(policy) {
    const tz = typeof policy?.timezone === "string" ? policy.timezone.trim() : "";
    const lang = (typeof policy?.language === "string" && policy.language.trim()) || "en-US";
    const acceptLang = expandAcceptLanguages(policy?.accept_languages || lang);
    return `${tz}|${lang}|${acceptLang}`;
  }

  async attach(wc, policy, { suspended = false, accountId = "" } = {}) {
    if (!wc || wc.isDestroyed()) return;
    const id = wc.id;
    const resolvedAccountId =
      (typeof accountId === "string" && accountId.trim()) ||
      (typeof policy?.account_id === "string" && policy.account_id.trim()) ||
      "";
    const effectivePolicy = resolvedAccountId
      ? resolveAccountPolicyFromRuntime(policy, resolvedAccountId)
      : policy;
    let entry = this.tracked.get(id);
    if (!entry) {
      entry = {
        wc,
        accountId: resolvedAccountId,
        policy: effectivePolicy,
        attachedSessions: new Set(),
        reattachTimer: null,
        listenersBound: false,
        listeners: null,
        authSuspended: Boolean(suspended),
        detached: false,
      };
      this.tracked.set(id, entry);
    } else {
      entry.detached = false;
      if (resolvedAccountId) {
        entry.accountId = resolvedAccountId;
      }
      entry.policy = effectivePolicy;
      if (suspended) {
        entry.authSuspended = true;
      }
    }

    if (!entry.listenersBound) {
      entry.listenersBound = true;
      const onMessage = (_event, method, params) => {
        if (entry.detached) return;
        if (method === "Target.attachedToTarget" && params?.sessionId) {
          const sid = params.sessionId;
          if (entry.authSuspended || entry.detached) return;
          entry.attachedSessions.add(sid);
          void (async () => {
            try {
              if (entry.authSuspended || entry.detached) return;
              await this._applyToTarget(wc, entry.policy, sid, entry);
              if (params.waitingForDebugger && !entry.authSuspended && !entry.detached) {
                // Resume worker/OOPIF immediately without calling Runtime.enable.
                await wc.debugger
                  .sendCommand("Runtime.runIfWaitingForDebugger", {}, sid)
                  .catch(() => {});
              }
            } catch {
              // Target may have closed during setup.
            }
          })();
        } else if (method === "Target.detachedFromTarget" && params?.sessionId) {
          entry.attachedSessions.delete(params.sessionId);
        }
      };

      const onDetach = (_event, reason) => {
        entry.attachedSessions.clear();
        if (entry.detached || wc.isDestroyed() || reason === "target closed" || entry.authSuspended) return;
        // If DevTools detached the debugger, wait for devtools-closed to reattach cleanly.
        if (wc.isDevToolsOpened()) return;
        clearTimeout(entry.reattachTimer);
        entry.reattachTimer = setTimeout(() => {
          if (!entry.detached && !wc.isDestroyed() && !wc.isDevToolsOpened() && !entry.authSuspended) {
            void this._ensureAttachedAndApplied(entry);
          }
        }, 120);
      };

      const onDevToolsClosed = () => {
        if (entry.detached || wc.isDestroyed() || entry.authSuspended) return;
        clearTimeout(entry.reattachTimer);
        entry.reattachTimer = setTimeout(() => {
          if (!entry.detached && !wc.isDestroyed() && !wc.isDevToolsOpened() && !entry.authSuspended) {
            void this._ensureAttachedAndApplied(entry);
          }
        }, 80);
      };

      const onDestroyed = () => {
        entry.detached = true;
        clearTimeout(entry.reattachTimer);
        entry.attachedSessions.clear();
        this._unbindEntryListeners(entry);
        this.tracked.delete(id);
      };

      entry.listeners = { onMessage, onDetach, onDevToolsClosed, onDestroyed };
      wc.debugger.on("message", onMessage);
      wc.debugger.on("detach", onDetach);
      wc.on("devtools-closed", onDevToolsClosed);
      wc.once("destroyed", onDestroyed);
    }

    if (entry.authSuspended) {
      this._detachOnly(entry);
      return;
    }

    await this._ensureAttachedAndApplied(entry);
  }

  _detachOnly(entry) {
    if (!entry) return;
    clearTimeout(entry.reattachTimer);
    entry.attachedSessions.clear();
    try {
      if (!entry.wc.isDestroyed() && entry.wc.debugger.isAttached()) {
        entry.wc.debugger.detach();
      }
    } catch {}
  }

  suspendForAuth(wc) {
    if (!wc) return;
    const entry = this.tracked.get(wc.id);
    if (!entry || entry.detached) return;
    if (entry.authSuspended && !wc.debugger.isAttached()) return;
    entry.authSuspended = true;
    this._detachOnly(entry);
  }

  async resumeFromAuth(wc) {
    if (!wc || wc.isDestroyed()) return;
    const entry = this.tracked.get(wc.id);
    if (!entry || entry.detached || !entry.authSuspended) return;
    entry.authSuspended = false;
    await this._ensureAttachedAndApplied(entry);
  }

  async _ensureAttachedAndApplied(entry) {
    if (!entry || entry.detached) return;
    const { wc } = entry;
    if (!wc || wc.isDestroyed() || wc.isDevToolsOpened() || entry.authSuspended) return;
    try {
      if (!wc.debugger.isAttached()) {
        wc.debugger.attach("1.3");
      }
      if (entry.detached) return;
      await this._applyToTarget(wc, entry.policy, undefined, entry);
      if (entry.detached || entry.authSuspended || wc.isDestroyed() || !wc.debugger.isAttached()) return;
      await Promise.race([
        wc.debugger
          .sendCommand("Target.setAutoAttach", {
            autoAttach: true,
            waitForDebuggerOnStart: true,
            flatten: true,
          })
          .catch(() => {}),
        new Promise((resolve) => {
          const t = setTimeout(resolve, 2500);
          t.unref?.();
        }),
      ]);
    } catch {
      // Debugger attachment may fail transiently if DevTools just opened or target is closing.
    }
  }

  async updatePolicy(policyOrResolver) {
    const tasks = [];
    for (const entry of this.tracked.values()) {
      if (entry.detached) continue;
      const nextPolicy =
        typeof policyOrResolver === "function"
          ? policyOrResolver(entry.accountId, entry.policy)
          : entry.accountId
            ? resolveAccountPolicyFromRuntime(policyOrResolver, entry.accountId)
            : policyOrResolver;
      const prevSig = this._policySignature(entry.policy);
      const nextSig = this._policySignature(nextPolicy);
      entry.policy = nextPolicy;
      if (entry.wc.isDestroyed() || entry.authSuspended) continue;
      if (prevSig === nextSig && entry.wc.debugger.isAttached()) continue;
      tasks.push(
        (async () => {
          if (entry.detached) return;
          if (!entry.wc.debugger.isAttached() && !entry.wc.isDevToolsOpened()) {
            await this._ensureAttachedAndApplied(entry);
            return;
          }
          await this._applyToTarget(entry.wc, nextPolicy, undefined, entry);
          for (const sid of entry.attachedSessions) {
            if (entry.detached) break;
            await this._applyToTarget(entry.wc, nextPolicy, sid, entry);
          }
        })(),
      );
    }
    await Promise.allSettled(tasks);
  }

  detach(wc) {
    if (!wc) return;
    const entry = this.tracked.get(wc.id);
    if (entry) {
      entry.detached = true;
      clearTimeout(entry.reattachTimer);
      entry.attachedSessions.clear();
      this._unbindEntryListeners(entry);
      this.tracked.delete(wc.id);
    }
    try {
      if (!wc.isDestroyed() && wc.debugger.isAttached()) {
        wc.debugger.detach();
      }
    } catch {}
  }
}

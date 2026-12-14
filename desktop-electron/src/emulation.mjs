import {
  buildCleanChromeUserAgent,
  buildUserAgentMetadata,
  expandAcceptLanguages,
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

  async _applyToTarget(wc, policy, sessionId) {
    if (!wc || wc.isDestroyed() || !wc.debugger.isAttached()) return;
    const { timezone, locale, uaParams } = this._buildEmulationPayloads(policy);
    const send = (method, params) => {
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

  async attach(wc, policy, { suspended = false } = {}) {
    if (!wc || wc.isDestroyed()) return;
    const id = wc.id;
    let entry = this.tracked.get(id);
    if (!entry) {
      entry = {
        wc,
        policy,
        attachedSessions: new Set(),
        reattachTimer: null,
        listenersBound: false,
        authSuspended: Boolean(suspended),
      };
      this.tracked.set(id, entry);
    } else {
      entry.policy = policy;
      if (suspended) {
        entry.authSuspended = true;
      }
    }

    if (!entry.listenersBound) {
      entry.listenersBound = true;
      wc.debugger.on("message", (_event, method, params) => {
        if (method === "Target.attachedToTarget" && params?.sessionId) {
          const sid = params.sessionId;
          if (entry.authSuspended) return;
          entry.attachedSessions.add(sid);
          void (async () => {
            try {
              if (entry.authSuspended) return;
              await this._applyToTarget(wc, entry.policy, sid);
              if (params.waitingForDebugger && !entry.authSuspended) {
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
      });

      wc.debugger.on("detach", (_event, reason) => {
        entry.attachedSessions.clear();
        if (wc.isDestroyed() || reason === "target closed" || entry.authSuspended) return;
        // If DevTools detached the debugger, wait for devtools-closed to reattach cleanly.
        if (wc.isDevToolsOpened()) return;
        clearTimeout(entry.reattachTimer);
        entry.reattachTimer = setTimeout(() => {
          if (!wc.isDestroyed() && !wc.isDevToolsOpened() && !entry.authSuspended) {
            void this._ensureAttachedAndApplied(entry);
          }
        }, 120);
      });

      wc.on("devtools-closed", () => {
        if (wc.isDestroyed() || entry.authSuspended) return;
        clearTimeout(entry.reattachTimer);
        entry.reattachTimer = setTimeout(() => {
          if (!wc.isDestroyed() && !wc.isDevToolsOpened() && !entry.authSuspended) {
            void this._ensureAttachedAndApplied(entry);
          }
        }, 80);
      });

      wc.once("destroyed", () => {
        clearTimeout(entry.reattachTimer);
        entry.attachedSessions.clear();
        this.tracked.delete(id);
      });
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
    if (!entry) return;
    if (entry.authSuspended && !wc.debugger.isAttached()) return;
    entry.authSuspended = true;
    this._detachOnly(entry);
  }

  async resumeFromAuth(wc) {
    if (!wc || wc.isDestroyed()) return;
    const entry = this.tracked.get(wc.id);
    if (!entry || !entry.authSuspended) return;
    entry.authSuspended = false;
    await this._ensureAttachedAndApplied(entry);
  }

  async _ensureAttachedAndApplied(entry) {
    const { wc } = entry;
    if (!wc || wc.isDestroyed() || wc.isDevToolsOpened() || entry.authSuspended) return;
    try {
      if (!wc.debugger.isAttached()) {
        wc.debugger.attach("1.3");
      }
      await this._applyToTarget(wc, entry.policy, undefined);
      if (entry.authSuspended || wc.isDestroyed() || !wc.debugger.isAttached()) return;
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

  async updatePolicy(policy) {
    const tasks = [];
    for (const entry of this.tracked.values()) {
      entry.policy = policy;
      if (entry.wc.isDestroyed() || entry.authSuspended) continue;
      tasks.push(
        (async () => {
          if (!entry.wc.debugger.isAttached() && !entry.wc.isDevToolsOpened()) {
            await this._ensureAttachedAndApplied(entry);
            return;
          }
          await this._applyToTarget(entry.wc, policy, undefined);
          for (const sid of entry.attachedSessions) {
            await this._applyToTarget(entry.wc, policy, sid);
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
      clearTimeout(entry.reattachTimer);
      entry.attachedSessions.clear();
      this.tracked.delete(wc.id);
    }
    try {
      if (!wc.isDestroyed() && wc.debugger.isAttached()) {
        wc.debugger.detach();
      }
    } catch {}
  }
}

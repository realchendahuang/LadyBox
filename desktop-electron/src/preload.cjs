"use strict";

const { contextBridge, ipcRenderer, webUtils } = require("electron");

const stateListeners = new Set();

ipcRenderer.on("ladybox:browser:stateChange", (_event, evt) => {
  for (const cb of [...stateListeners]) {
    try {
      cb(evt);
    } catch {}
  }
});

// Sync titlebar / translucency attributes onto <html> immediately on DOM availability.
const applyInitialAttrs = () => {
  if (!document.documentElement) return;
  if (!document.documentElement.dataset.macosTitlebar) {
    document.documentElement.dataset.macosTitlebar = "inline";
  }
  if (typeof document.documentElement.dataset.translucent === "undefined") {
    document.documentElement.dataset.translucent = "true";
  }
};

if (document.documentElement) {
  applyInitialAttrs();
} else {
  document.addEventListener("DOMContentLoaded", applyInitialAttrs, { once: true });
}

// Handle double-click on custom inline titlebar matching macOS system preference.
document.addEventListener(
  "dblclick",
  (event) => {
    if (event.button !== 0 || event.defaultPrevented) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    if (
      target.closest(
        'button,a,input,textarea,select,option,label,summary,[role="button"],[role="tab"],[role="menuitem"],[role="switch"],[role="combobox"],[role="listbox"],[role="slider"],[contenteditable="true"],.browser-tabs,.macos-titlebar-no-drag,[data-macos-no-drag],.modal-scrim,.box-control-popover,[role="dialog"]',
      )
    ) {
      return;
    }
    if (target.closest(".workbench-topbar, .initialization-brand, .macos-titlebar-drag") || event.clientY <= 38) {
      ipcRenderer.send("cage:titlebar", { gesture: "doubleClick" });
    }
  },
  false,
);

// Frozen contract (#11): `window.ladyboxBrowser` IPC surface for NativeBrowserView.
const ladyboxBrowser = Object.freeze({
  available: true,
  setBounds(rect) {
    return ipcRenderer.invoke("ladybox:browser:setBounds", rect);
  },
  setVisible(visible) {
    return ipcRenderer.invoke("ladybox:browser:setVisible", Boolean(visible));
  },
  setMasked(masked, opts) {
    return ipcRenderer.invoke("ladybox:browser:setMasked", Boolean(masked), opts || {});
  },
  captureSnapshot() {
    return ipcRenderer.invoke("ladybox:browser:captureSnapshot");
  },
  focus() {
    return ipcRenderer.invoke("ladybox:browser:focus");
  },
  blur() {
    return ipcRenderer.invoke("ladybox:browser:blur");
  },
  setZoom(factor) {
    return ipcRenderer.invoke("ladybox:browser:setZoom", Number(factor));
  },
  getZoom() {
    return ipcRenderer.invoke("ladybox:browser:getZoom");
  },
  openDevTools(mode) {
    return ipcRenderer.invoke("ladybox:browser:openDevTools", mode);
  },
  findInPage(text, opts) {
    return ipcRenderer.invoke("ladybox:browser:findInPage", String(text || ""), opts || {});
  },
  stopFindInPage() {
    return ipcRenderer.invoke("ladybox:browser:stopFindInPage");
  },
  openInIsolatedChrome(url) {
    return ipcRenderer.invoke("ladybox:browser:openInIsolatedChrome", typeof url === "string" ? url : "");
  },
  getIsolatedChromeStatus() {
    return ipcRenderer.invoke("ladybox:browser:isolatedChromeStatus");
  },
  onStateChange(cb) {
    if (typeof cb !== "function") return () => {};
    stateListeners.add(cb);
    return () => {
      stateListeners.delete(cb);
    };
  },
});

// 100% compatible shim for legacy WKWebView `window.webkit.messageHandlers.*` callers.
const webkitBridge = Object.freeze({
  messageHandlers: Object.freeze({
    cage: Object.freeze({
      postMessage(payload) {
        return ipcRenderer.invoke("cage:native", payload);
      },
    }),
    cageTitlebar: Object.freeze({
      postMessage(payload) {
        ipcRenderer.send("cage:titlebar", payload);
      },
    }),
    cageConnection: Object.freeze({
      postMessage(payload) {
        ipcRenderer.send("cage:connection", payload);
      },
    }),
  }),
});

contextBridge.exposeInMainWorld("ladyboxBrowser", ladyboxBrowser);
contextBridge.exposeInMainWorld("ladyboxFilePath", (file) => {
  try {
    return webUtils && typeof webUtils.getPathForFile === "function"
      ? String(webUtils.getPathForFile(file) || "")
      : "";
  } catch {
    return "";
  }
});
contextBridge.exposeInMainWorld("webkit", webkitBridge);
contextBridge.exposeInMainWorld("cageNativeVibrancy", true);
contextBridge.exposeInMainWorld("cageNativeDownloadAvailable", true);
// Per frozen contract #11: intentionally do NOT set `window.cageNativeIMEAvailable`.

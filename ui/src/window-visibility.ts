import { useSyncExternalStore } from "react";

declare global {
  interface Window {
    cageWindowVisible?: boolean;
  }
}

const visible = (): boolean =>
  document.visibilityState !== "hidden" && window.cageWindowVisible !== false;

function subscribe(notify: () => void): () => void {
  document.addEventListener("visibilitychange", notify);
  window.addEventListener("cage-window-visibility", notify);
  return () => {
    document.removeEventListener("visibilitychange", notify);
    window.removeEventListener("cage-window-visibility", notify);
  };
}

export function useWindowVisibility(): boolean {
  return useSyncExternalStore(subscribe, visible);
}

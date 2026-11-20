export interface ProxySetupState {
  active?: boolean;
  selected?: string;
}

// Starting always requires a node applied by the Lady Box proxy manager.
export function needsProxySetup(
  _settings?: unknown,
  _status?: unknown,
  proxy?: ProxySetupState | null,
): boolean {
  return !(proxy?.active && proxy?.selected);
}

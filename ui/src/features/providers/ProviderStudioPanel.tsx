import { useEffect, useRef } from "react";
import type { ConfirmDialogOptions, ConfirmDialogResult } from "../../stores";
import { ProviderStudioSection } from "./ProviderStudioSection";
import { type UseClaudeProvidersResult, useClaudeProviders } from "./useClaudeProviders";

export interface ProviderStudioPanelProps {
  store?: UseClaudeProvidersResult;
  setupProxy?: boolean;
  vmRunning?: boolean;
  environmentBusy?: boolean;
  officialAccountCount?: number | null;
  onStartEnvironment?: () => void | Promise<void>;
  onConfigureProxy?: () => void;
  onOpenAccounts?: () => void;
  onConfirm: (options: ConfirmDialogOptions) => Promise<ConfirmDialogResult | boolean>;
  onNotify?: (message: string) => void;
  onCloseSettings?: () => void;
}

/** Lazy-loadable Settings panel wrapper wiring `useClaudeProviders` to `ProviderStudioSection`. */
export function ProviderStudioPanel({
  store,
  setupProxy,
  vmRunning,
  environmentBusy,
  officialAccountCount,
  onStartEnvironment,
  onConfigureProxy,
  onOpenAccounts,
  onConfirm,
  onNotify,
  onCloseSettings,
}: ProviderStudioPanelProps) {
  const internalStore = useClaudeProviders(!store);
  const activeStore = store ?? internalStore;
  const externalRefresh = store?.refresh;
  const didMountRefreshRef = useRef(false);

  useEffect(() => {
    if (didMountRefreshRef.current || !externalRefresh) return;
    didMountRefreshRef.current = true;
    void externalRefresh();
  }, [externalRefresh]);

  return (
    <ProviderStudioSection
      state={activeStore.state}
      loading={activeStore.loading}
      refreshing={activeStore.refreshing}
      loadError={activeStore.error}
      activationWarning={activeStore.activationWarning}
      setupProxy={setupProxy}
      vmRunning={vmRunning}
      environmentBusy={environmentBusy}
      officialAccountCount={officialAccountCount}
      onStartEnvironment={onStartEnvironment}
      onConfigureProxy={onConfigureProxy}
      onOpenAccounts={onOpenAccounts}
      onRefresh={activeStore.refresh}
      onCreate={activeStore.createProvider}
      onUpdate={activeStore.updateProvider}
      onDelete={activeStore.deleteProvider}
      onActivate={activeStore.activateProviderWithResult ?? activeStore.activateProvider}
      onDeactivate={activeStore.deactivateProvider}
      onTestSaved={activeStore.testSavedProvider}
      onTestDraft={activeStore.testDraftProvider}
      onConfirm={onConfirm}
      onNotify={onNotify}
      onCloseSettings={onCloseSettings}
    />
  );
}

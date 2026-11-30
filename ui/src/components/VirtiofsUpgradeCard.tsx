import { Zap } from "lucide-react";

export function isTemporaryProjectMount(
  folders: readonly string[],
  projectMountModes?: Readonly<Record<string, string>>,
  virtiofsUpgradeAvailable?: boolean,
): boolean {
  if (!virtiofsUpgradeAvailable || !projectMountModes) return false;
  return folders.some((folder) => projectMountModes[folder] === "sshfs");
}

export function formatProjectMountTitle(baseTitle: string): string {
  return baseTitle;
}

export interface VirtiofsUpgradeCardProps {
  busy?: boolean;
  onRestart?: () => Promise<void> | void;
}

/**
 * Restrained sidebar action offering one-click restart to upgrade newly added
 * temporary SSHFS mounts into native VirtioFS passthrough.
 */
export function VirtiofsUpgradeCard({ busy = false, onRestart }: VirtiofsUpgradeCardProps) {
  return (
    <section
      className="sidebar-virtiofs-upgrade mt-2.5 mx-0.5 px-2.5 py-2 rounded-lg border border-ds-card-border bg-paper/80 dark:bg-chrome/65"
      aria-label="原生高速直通"
    >
      <button
        type="button"
        className="claude-spring-press w-full min-w-0 min-h-control-sm h-7 px-2.5 rounded-md border border-ds-card-border bg-ds-card dark:bg-chrome text-strong text-xs font-medium inline-flex items-center justify-center gap-1.5 cursor-[var(--control-cursor,pointer)] transition-colors duration-[80ms] hover:enabled:bg-hover hover:enabled:border-[var(--claude-border-strong)] disabled:opacity-45 disabled:cursor-default"
        disabled={busy}
        onClick={() => void onRestart?.()}
      >
        <Zap size={12} strokeWidth={1.75} className="text-accent shrink-0" aria-hidden="true" />
        <span>重启提速</span>
      </button>
    </section>
  );
}

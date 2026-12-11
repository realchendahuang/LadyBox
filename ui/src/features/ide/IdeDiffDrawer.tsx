import {
  ChevronDown,
  ChevronRight,
  GitBranch,
  LoaderCircle,
  RefreshCw,
  RotateCcw,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import { ToneGlassBar, ToneProgressiveBlur } from "../../components/tone";
import { MOTION_EASE, m } from "../../motion";
import { BTN_ICON, BTN_SM_BASE } from "../../panel-ui";
import type { IdeDiffFile, IdeDiffResponse } from "./useIdeWorkspace";

export interface IdeDiffDrawerProps {
  diff: IdeDiffResponse | null | undefined;
  loading?: boolean;
  error?: string;
  revertingPath?: string;
  onRefresh: () => void;
  onRevertFile: (path: string) => unknown;
  onClose: () => void;
}

function statusBadgeLabel(status: string): { code: string; toneClass: string } {
  const normalized = status.trim().toUpperCase();
  if (normalized.startsWith("A") || normalized === "??" || normalized === "UNTRACKED") {
    return {
      code: normalized === "??" ? "U" : "A",
      toneClass:
        "text-[var(--tone-success-ink)] bg-[var(--tone-success-soft)] border-[var(--tone-success-border)]",
    };
  }
  if (normalized.startsWith("D")) {
    return {
      code: "D",
      toneClass:
        "text-[var(--tone-danger-ink)] bg-[var(--tone-danger-soft)] border-[var(--tone-danger-border)]",
    };
  }
  if (normalized.startsWith("R")) {
    return {
      code: "R",
      toneClass:
        "text-[var(--tone-accent-ink)] bg-[var(--tone-bg-subtle)] border-[var(--tone-border)]",
    };
  }
  return {
    code: "M",
    toneClass: "text-ink bg-[var(--tone-bg-subtle)] border-[var(--tone-border)]",
  };
}

function renderDiffLines(rawDiff: string | undefined) {
  if (!rawDiff?.trim()) {
    return <div className="px-3 py-2 text-xs text-muted">无行级差异预览</div>;
  }
  const lines = rawDiff.replace(/\r\n/g, "\n").split("\n");
  return (
    <pre className="tone-code-surface m-0 overflow-x-auto py-1.5 font-mono text-[11px] leading-[1.55]">
      {lines.map((line, index) => {
        if (
          line.startsWith("diff --git") ||
          line.startsWith("index ") ||
          line.startsWith("---") ||
          line.startsWith("+++")
        ) {
          return null;
        }
        let rowClass = "text-ink";
        if (line.startsWith("@@")) {
          rowClass = "bg-[var(--tone-bg-subtle)] text-muted";
        } else if (line.startsWith("+")) {
          rowClass = "bg-[var(--tone-success-soft)] text-[var(--tone-success-ink)]";
        } else if (line.startsWith("-")) {
          rowClass = "bg-[var(--tone-danger-soft)] text-[var(--tone-danger-ink)]";
        }
        const lineKey = `${index}:${line.slice(0, 24)}`;
        return (
          <div key={lineKey} className={`px-3 whitespace-pre ${rowClass}`}>
            {line || " "}
          </div>
        );
      })}
    </pre>
  );
}

export function IdeDiffDrawer({
  diff,
  loading = false,
  error = "",
  revertingPath = "",
  onRefresh,
  onRevertFile,
  onClose,
}: IdeDiffDrawerProps) {
  const [collapsedFiles, setCollapsedFiles] = useState<Record<string, boolean>>({});
  const [confirmPath, setConfirmPath] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        if (event.defaultPrevented || document.querySelector('[role="dialog"], .settings-page')) {
          return;
        }
        if (confirmPath) {
          event.preventDefault();
          setConfirmPath(null);
          return;
        }
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [confirmPath, onClose]);

  const files: readonly IdeDiffFile[] = diff?.files ?? [];

  return (
    <m.aside
      initial={{ opacity: 0, width: 0 }}
      animate={{ opacity: 1, width: 400 }}
      exit={{ opacity: 0, width: 0 }}
      transition={{ duration: 0.16, ease: MOTION_EASE }}
      aria-label="Git 改动抽屉"
      className="ide-diff-drawer flex min-h-0 max-w-[54%] flex-none flex-col overflow-hidden border border-l border-[var(--tone-border)] bg-[var(--tone-bg-surface)]"
    >
      <ToneGlassBar
        as="div"
        edge="bottom"
        className="flex h-workbench-header min-h-workbench-header flex-none items-center justify-between gap-2 px-3 select-none"
      >
        <div className="flex min-w-0 items-center gap-2">
          <GitBranch
            size={13}
            strokeWidth={1.5}
            className="shrink-0 text-muted"
            aria-hidden="true"
          />
          <span className="max-w-[130px] truncate font-mono text-xs font-medium text-strong">
            {diff?.branch || "HEAD"}
          </span>
          {diff && diff.dirty_count > 0 && (
            <span className="tone-tabular inline-flex shrink-0 items-center gap-1.5 font-sans text-xs tabular-nums">
              <span className="text-muted">{diff.dirty_count} 文件</span>
              <span className="text-[var(--tone-success-ink)]">+{diff.insertions}</span>
              <span className="text-[var(--tone-danger-ink)]">-{diff.deletions}</span>
            </span>
          )}
        </div>
        <div className="flex flex-none items-center gap-1">
          <button
            type="button"
            className={`${BTN_ICON} h-6 min-h-6 w-6 text-muted`}
            onClick={onRefresh}
            disabled={loading}
            aria-label="刷新 Git 改动"
            title="刷新改动"
          >
            <RefreshCw
              size={12.5}
              strokeWidth={1.5}
              className={loading ? "spin" : ""}
              aria-hidden="true"
            />
          </button>
          <button
            type="button"
            className={`${BTN_ICON} h-6 min-h-6 w-6 text-muted`}
            onClick={onClose}
            aria-label="关闭 Git 改动"
            title="关闭"
          >
            <X size={13} strokeWidth={1.5} aria-hidden="true" />
          </button>
        </div>
      </ToneGlassBar>

      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-transparent">
        <div className="tone-scrollbar min-h-0 flex-1 space-y-2 overflow-y-auto p-2.5">
          {error && (
            <div
              role="alert"
              className="flex items-start justify-between gap-2.5 rounded-lg border border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] px-3 py-2.5 text-xs text-[var(--tone-danger-ink)]"
            >
              <span className="min-w-0 flex-1 leading-relaxed break-words">{error}</span>
              <button
                type="button"
                className={`${BTN_SM_BASE} shrink-0`}
                disabled={loading}
                onClick={onRefresh}
              >
                重试
              </button>
            </div>
          )}
          {!diff && loading ? (
            <div
              className="flex items-center justify-center gap-2 py-10 text-xs text-muted"
              role="status"
            >
              <LoaderCircle size={14} strokeWidth={1.5} className="spin" aria-hidden="true" />
              <span>正在读取改动…</span>
            </div>
          ) : !diff && error ? null : diff?.is_git_repo === false ? (
            <div className="py-10 text-center text-xs text-muted">当前项目不是 Git 仓库</div>
          ) : files.length === 0 ? (
            <div className="py-10 text-center text-xs text-muted">工作区无未提交改动</div>
          ) : (
            files.map((file, idx) => {
              const defaultCollapsed = idx >= 3;
              const isCollapsed = collapsedFiles[file.path] ?? defaultCollapsed;
              const badge = statusBadgeLabel(file.status);
              const isConfirming = confirmPath === file.path;
              const isReverting = revertingPath === file.path;

              return (
                <section
                  key={file.path}
                  aria-label={`改动文件 ${file.path}`}
                  className="overflow-hidden rounded-lg border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]"
                >
                  <div className="flex items-center justify-between gap-2 border-b border-[var(--tone-glass-nested-border)] bg-[var(--tone-glass-nested-bg)] px-2.5 py-2">
                    <button
                      type="button"
                      onClick={() =>
                        setCollapsedFiles((prev) => ({
                          ...prev,
                          [file.path]: !isCollapsed,
                        }))
                      }
                      aria-expanded={!isCollapsed}
                      className="flex min-w-0 flex-1 cursor-[var(--control-cursor,pointer)] items-center gap-1.5 border-0 bg-transparent p-0 text-left"
                      title={file.path}
                    >
                      {isCollapsed ? (
                        <ChevronRight
                          size={13}
                          strokeWidth={1.5}
                          className="shrink-0 text-muted"
                          aria-hidden="true"
                        />
                      ) : (
                        <ChevronDown
                          size={13}
                          strokeWidth={1.5}
                          className="shrink-0 text-muted"
                          aria-hidden="true"
                        />
                      )}
                      <span
                        className={`inline-flex h-4 min-w-[18px] shrink-0 items-center justify-center rounded-xs border px-1 font-mono text-[10px] font-medium ${badge.toneClass}`}
                      >
                        {badge.code}
                      </span>
                      <span className="flex-1 truncate font-mono text-xs text-strong">
                        {file.path}
                      </span>
                      {!file.binary && (
                        <span className="tone-tabular inline-flex shrink-0 items-center gap-1 font-sans text-[11px] tabular-nums">
                          {file.insertions > 0 && (
                            <span className="text-[var(--tone-success-ink)]">
                              +{file.insertions}
                            </span>
                          )}
                          {file.deletions > 0 && (
                            <span className="text-[var(--tone-danger-ink)]">-{file.deletions}</span>
                          )}
                        </span>
                      )}
                    </button>

                    {isConfirming ? (
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          disabled={isReverting}
                          className="dh-press inline-flex h-6 cursor-[var(--control-cursor,pointer)] items-center gap-1 rounded-sm border-0 bg-[var(--tone-danger-solid,var(--tone-danger))] px-2 text-xs font-medium text-white transition-opacity duration-[var(--tone-dur-instant)] disabled:opacity-50"
                          onClick={() => {
                            setConfirmPath(null);
                            void onRevertFile(file.path);
                          }}
                        >
                          {isReverting && (
                            <LoaderCircle
                              size={11}
                              strokeWidth={1.5}
                              className="spin"
                              aria-hidden="true"
                            />
                          )}
                          <span>确认放弃</span>
                        </button>
                        <button
                          type="button"
                          className={`${BTN_SM_BASE} h-6 px-2 text-xs`}
                          onClick={() => setConfirmPath(null)}
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        disabled={Boolean(revertingPath)}
                        className={`${BTN_ICON} h-6 min-h-6 w-6 shrink-0 text-muted hover:text-[var(--tone-danger)]`}
                        aria-label={`放弃改动 ${file.path}`}
                        title="放弃此文件改动"
                        onClick={() => setConfirmPath(file.path)}
                      >
                        {isReverting ? (
                          <LoaderCircle
                            size={12}
                            strokeWidth={1.5}
                            className="spin"
                            aria-hidden="true"
                          />
                        ) : (
                          <RotateCcw size={12} strokeWidth={1.5} aria-hidden="true" />
                        )}
                      </button>
                    )}
                  </div>

                  {!isCollapsed && (
                    <div className="border-t border-[var(--tone-border)]">
                      {file.binary ? (
                        <div className="px-3 py-2 text-xs text-muted">二进制文件已修改</div>
                      ) : (
                        renderDiffLines(file.diff)
                      )}
                    </div>
                  )}
                </section>
              );
            })
          )}
        </div>
        <ToneProgressiveBlur edge="bottom" height={18} intensity="subtle" sticky />
      </div>
    </m.aside>
  );
}

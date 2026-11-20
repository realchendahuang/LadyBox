export interface ScreenSharingCheckItem {
  id: string;
  title: string;
  state: "passed" | "failed" | "unknown" | (string & {});
  evidence?: string;
  remedy?: string;
}

export interface ScreenSharingStatus {
  checks?: ScreenSharingCheckItem[];
  summary?: string;
}

export interface ScreenSharingChecksProps {
  checks?: ScreenSharingCheckItem[];
  summary?: string;
  status?: ScreenSharingStatus | null;
}

const labels: Record<string, string> = {
  passed: "已通过",
  failed: "未通过",
  unknown: "尚未完成",
};

export function ScreenSharingChecks({ checks = [], summary, status }: ScreenSharingChecksProps) {
  const items = checks.length ? checks : status?.checks || [];
  const text = summary || status?.summary;
  if (!text && items.length === 0) return null;

  return (
    <>
      {text && (
        <p role="status" className="text-sm text-ink my-1">
          {text}
        </p>
      )}
      {items.length > 0 && (
        <ol
          className="initialization-checks pl-[18px] text-sm list-decimal space-y-1.5 my-2 [&_p]:my-0.5 [&_p]:text-muted"
          aria-label="屏幕共享检查结果"
        >
          {items.map((check) => (
            <li key={check.id}>
              <strong className="text-strong font-semibold">
                {check.title} · {labels[check.state] || "尚未完成"}
              </strong>
              {check.evidence && <p>{check.evidence}</p>}
              {check.state !== "passed" && check.remedy && <p>{check.remedy}</p>}
            </li>
          ))}
        </ol>
      )}
    </>
  );
}

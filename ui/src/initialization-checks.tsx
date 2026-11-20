import { SafetyMessage } from "./safety-message";

export interface InitializationCheckItem {
  id?: string;
  title?: string;
  state?: string;
  evidence?: string;
  remedy?: string;
  [key: string]: unknown;
}

export interface InitializationChecksStatus {
  workspace?: string;
  ready?: boolean;
  network_error?: string;
  job?: {
    running?: boolean;
    message?: string;
    error?: string;
    recovery?: string;
    workspace?: string;
    log?: string;
    [key: string]: unknown;
  };
  safety?: {
    error?: string;
    report?: {
      checks?: InitializationCheckItem[];
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface InitializationDetailsProps {
  status?: InitializationChecksStatus | null;
}

const CHECK_STATE_LABELS: Record<string, string> = {
  passed: "已通过",
  failed: "未通过",
  unknown: "尚未完成",
};

export function InitializationDetails({ status }: InitializationDetailsProps) {
  const job = status?.job ?? {};
  const reasons = [
    ...new Set(
      [job.error, status?.safety?.error, status?.network_error].filter((reason): reason is string =>
        Boolean(reason),
      ),
    ),
  ];
  const checks = status?.safety?.report?.checks ?? [];

  return (
    <div className="modal-body">
      <p>
        {job.running ? "当前操作" : "最近一次操作"}：{job.message || "尚未开始"}
      </p>
      {reasons.map((reason) => (
        <p key={reason} role="alert">
          <SafetyMessage message={reason} />
        </p>
      ))}
      {checks.length > 0 && (
        <>
          <h3>最近一次检查结果</h3>
          <ol className="initialization-checks pl-[18px] text-sm [&>li]:my-1.5 [&>li]:mx-0 [&>li>p]:my-0.5 [&>li>p]:mx-0">
            {checks.map((check, index) => (
              <li key={check.id || index}>
                <strong>
                  {check.title} · {(check.state && CHECK_STATE_LABELS[check.state]) || "尚未完成"}
                </strong>
                <p>{check.evidence}</p>
                {check.state !== "passed" && check.remedy && <p>{check.remedy}</p>}
              </li>
            ))}
          </ol>
        </>
      )}
      <h3>操作记录</h3>
      <pre className="job-log font-mono text-[11px] leading-[1.55] text-ink bg-chrome border border-line rounded-sm px-3 py-2.5 mt-2.5 mx-0 mb-0 h-[54dvh] max-h-[520px] overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]">
        {job.log || "暂无日志"}
      </pre>
    </div>
  );
}

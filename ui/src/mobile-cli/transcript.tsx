import { Bell, Check, ChevronRight, CircleAlert, Terminal } from "lucide-react";
import { Marked, type Token as MarkedTokenType, type Tokens } from "marked";
import React, { createContext, memo, useContext, useMemo } from "react";
import { ProjectMedia, projectMediaKind, webURL } from "./transcript-media";
import type { MobileToolCall } from "./types";

export interface TranscriptContextValue {
  sessionID: string;
  openWeb: (url: string) => void;
}

export const TranscriptContext = createContext<TranscriptContextValue>({
  sessionID: "",
  openWeb: () => {},
});

interface ClaudeRecordToken {
  type: "claudeRecord";
  raw: string;
  tag: string;
  text: string;
}

type RenderToken = MarkedTokenType | ClaudeRecordToken;

function createKeyGenerator(): (base: string) => string {
  const counts = new Map<string, number>();
  return (base: string) => {
    const count = (counts.get(base) ?? 0) + 1;
    counts.set(base, count);
    return `${base}#${count}`;
  };
}

const statuses: Record<string, string> = {
  completed: "已完成",
  failed: "失败",
  killed: "已终止",
  stopped: "已停止",
  running: "运行中",
  pending: "等待中",
  called: "已调用",
};

const wrapperLabels: Record<string, string> = {
  "task-notification": "后台任务",
  "system-reminder": "系统提示",
  "local-command-stdout": "命令输出",
  "local-command-stderr": "命令错误",
  "command-name": "命令",
  "command-message": "命令消息",
  "command-args": "命令参数",
};

const wrapper =
  /^ {0,3}<(task-notification|system-reminder|local-command-std(?:out|err)|command-(?:name|message|args))>([\s\S]*?)<\/\1>/;

const markdown = new Marked({
  gfm: true,
  breaks: true,
  extensions: [
    {
      name: "claudeRecord",
      level: "block",
      start(src: string) {
        return src.search(
          /^ {0,3}<(?:task-notification|system-reminder|local-command-std(?:out|err)|command-(?:name|message|args))>/m,
        );
      },
      tokenizer(src: string) {
        const match = wrapper.exec(src);
        if (match?.[1] !== undefined && match[2] !== undefined) {
          return {
            type: "claudeRecord",
            raw: match[0],
            tag: match[1],
            text: match[2].trim(),
          };
        }
        return undefined;
      },
    },
  ],
});

function RecordBlock({ token }: { token: ClaudeRecordToken }) {
  if (token.tag !== "task-notification") {
    return (
      <details className="claude-record overflow-hidden rounded-md border border-ds-card-border bg-chrome text-[14px] text-ink [&[open]>summary>svg:last-child]:rotate-90">
        <summary className="flex min-h-[44px] cursor-pointer list-none items-center gap-[9px] px-3 py-2 leading-[1.45] [&::-webkit-details-marker]:hidden">
          <Terminal size={16} className="flex-none text-muted" />
          <span>{wrapperLabels[token.tag] || token.tag}</span>
          <ChevronRight
            size={15}
            className="ms-auto flex-none text-muted transition-transform duration-150"
          />
        </summary>
        <pre className="m-0 max-h-[40vh] overflow-auto whitespace-pre-wrap border-t border-ds-hairline px-3 py-[9px]">
          {token.text}
        </pre>
      </details>
    );
  }

  const field = (name: string) =>
    token.text.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1]?.trim();
  const status = field("status");
  const Icon = status === "completed" ? Check : status === "failed" ? CircleAlert : Bell;
  const known = new Set(["summary", "status"]);
  const nextKey = createKeyGenerator();
  const fields = [...token.text.matchAll(/<([\w-]+)>([\s\S]*?)<\/\1>/g)]
    .filter((match) => match[1] && !known.has(match[1]))
    .map((match) => ({
      name: match[1] ?? "",
      value: (match[2] ?? "").trim(),
      key: nextKey(match[1] ?? "field"),
    }));
  const names: Record<string, string> = {
    "task-id": "任务编号",
    "tool-use-id": "工具调用",
    "output-file": "输出文件",
    result: "结果",
    usage: "用量",
  };

  return (
    <details className="claude-record overflow-hidden rounded-md border border-ds-card-border bg-chrome text-[14px] text-ink [&[open]>summary>svg:last-child]:rotate-90">
      <summary className="flex min-h-[44px] cursor-pointer list-none items-center gap-[9px] px-3 py-2 leading-[1.45] [&::-webkit-details-marker]:hidden">
        <Icon
          className={`flex-none ${status === "failed" ? "text-danger" : "text-success"}`}
          size={17}
        />
        <span>
          <small className="block text-[12px] text-muted">
            后台任务
            {status ? ` · ${Object.hasOwn(statuses, status) ? statuses[status] : status}` : ""}
          </small>
          <strong className="block">{field("summary") || "任务通知"}</strong>
        </span>
        <ChevronRight
          size={15}
          className="ms-auto flex-none text-muted transition-transform duration-150"
        />
      </summary>
      {fields.length ? (
        <dl className="m-0 border-t border-ds-hairline px-3 py-[9px]">
          {fields.map(({ name, value, key }) => (
            <React.Fragment key={key}>
              <dt className="text-[12px] text-muted">
                {Object.hasOwn(names, name) ? names[name] : name}
              </dt>
              <dd className="mx-0 mt-0.5 mb-2 whitespace-pre-wrap font-mono text-[13px] leading-[1.5]">
                {value}
              </dd>
            </React.Fragment>
          ))}
        </dl>
      ) : (
        <pre className="m-0 max-h-[40vh] overflow-auto whitespace-pre-wrap border-t border-ds-hairline px-3 py-[9px]">
          {token.text}
        </pre>
      )}
    </details>
  );
}

function Reference({ token }: { token: Tokens.Link | Tokens.Image }) {
  const { sessionID, openWeb } = useContext(TranscriptContext);
  const href = token.href;
  const url = webURL(href);
  if (url) {
    return (
      <a
        href={url}
        className="text-focus underline underline-offset-[0.17em]"
        title={`用远程浏览器打开 ${new URL(url).hostname}`}
        onClick={(event) => {
          event.preventDefault();
          openWeb(url);
        }}
      >
        {token.type === "image" ? token.text || "查看图片" : <TokensView list={token.tokens} />}
      </a>
    );
  }
  if (projectMediaKind(href)) {
    return <ProjectMedia key={href} reference={href} label={token.text} sessionID={sessionID} />;
  }
  return <span title={href}>{token.text || href}</span>;
}

function CodeSpan({ token }: { token: Tokens.Codespan }) {
  const { sessionID } = useContext(TranscriptContext);
  if (
    projectMediaKind(token.text) &&
    (/^(?:[./]|[A-Za-z]:[\\/])/.test(token.text) || !/\s/.test(token.text))
  ) {
    return <ProjectMedia key={token.text} reference={token.text} sessionID={sessionID} />;
  }
  return (
    <code className="rounded-xs border border-ds-card-border bg-chrome px-[0.35em] py-[0.08em] font-mono text-[0.86em] leading-[1.45]">
      {token.text}
    </code>
  );
}

// Create React elements only. Transcript HTML (including partial tags during
// streaming) remains selectable text, with no access to the phone bridge.
function TokenView({ token: t }: { token: RenderToken }) {
  const childTokens =
    "tokens" in t && Array.isArray(t.tokens) ? (t.tokens as RenderToken[]) : undefined;
  const children = childTokens ? <TokensView list={childTokens} /> : null;

  switch (t.type) {
    case "space":
    case "def":
      return null;
    case "claudeRecord":
      return <RecordBlock token={t as ClaudeRecordToken} />;
    case "heading": {
      const depth = Math.max(2, Math.min(6, (t as Tokens.Heading).depth));
      const sizeClass = depth === 2 ? "text-[1.24em]" : depth === 3 ? "text-[1.1em]" : "text-[1em]";
      const headingClass = `mt-[1.1em] mb-[0.35em] font-[670] leading-[1.35] tracking-[-0.015em] ${sizeClass}`;
      if (depth === 2) return <h2 className={headingClass}>{children}</h2>;
      if (depth === 3) return <h3 className={headingClass}>{children}</h3>;
      if (depth === 4) return <h4 className={headingClass}>{children}</h4>;
      if (depth === 5) return <h5 className={headingClass}>{children}</h5>;
      return <h6 className={headingClass}>{children}</h6>;
    }
    case "paragraph":
      return <p>{children}</p>;
    case "br":
      return <br />;
    case "hr":
      return <hr className="border-0 border-t border-ds-hairline" />;
    case "strong":
      return <strong>{children}</strong>;
    case "em":
      return <em>{children}</em>;
    case "del":
      return <del>{children}</del>;
    case "blockquote":
      return (
        <blockquote className="rounded-r-xs border-s-[3px] border-focus bg-[color-mix(in_srgb,var(--ds-brand-soft)_55%,var(--paper))] py-1 ps-[0.9em] text-muted">
          {children}
        </blockquote>
      );
    case "list": {
      const listToken = t as Tokens.List;
      const listClass = listToken.ordered ? "list-decimal ps-[1.48em]" : "list-disc ps-[1.48em]";
      const nextKey = createKeyGenerator();
      const items = listToken.items.map((item) => (
        <li key={nextKey(item.raw.slice(0, 24))} className={item.task ? "list-none" : undefined}>
          <TokensView list={item.tokens} />
        </li>
      ));
      return listToken.ordered ? (
        <ol
          className={`${listClass} [&>li+li]:mt-[0.25em] [&_ul]:my-[0.2em] [&_ol]:my-[0.2em]`}
          start={listToken.start || undefined}
        >
          {items}
        </ol>
      ) : (
        <ul className={`${listClass} [&>li+li]:mt-[0.25em] [&_ul]:my-[0.2em] [&_ol]:my-[0.2em]`}>
          {items}
        </ul>
      );
    }
    case "checkbox": {
      const checkboxToken = t as Tokens.Checkbox;
      return (
        <input
          type="checkbox"
          className="mt-0 ms-[-1.35em] me-[0.4em] mb-0 accent-success"
          checked={checkboxToken.checked}
          disabled
          aria-label={checkboxToken.checked ? "已完成" : "未完成"}
        />
      );
    }
    case "codespan":
      return <CodeSpan token={t as Tokens.Codespan} />;
    case "code": {
      const codeToken = t as Tokens.Code;
      return (
        <div className="max-w-full overflow-hidden rounded-md border border-ds-card-border bg-chrome">
          {codeToken.lang && (
            <small className="block border-b border-ds-hairline bg-[color-mix(in_srgb,var(--chrome-dark)_45%,var(--chrome))] px-3 py-1.5 font-mono text-[12px] text-muted">
              {codeToken.lang.split(/\s+/)[0]}
            </small>
          )}
          <pre className="m-0 overflow-x-auto px-[14px] py-3 font-mono text-[13px] leading-[1.55]">
            <code>{codeToken.text}</code>
          </pre>
        </div>
      );
    }
    case "image":
    case "link":
      return <Reference token={t as Tokens.Link | Tokens.Image} />;
    case "table": {
      const tableToken = t as Tokens.Table;
      const nextHeaderKey = createKeyGenerator();
      const nextRowKey = createKeyGenerator();
      return (
        <div className="max-w-full overflow-auto rounded-md border border-ds-card-border">
          <table className="w-full border-collapse text-[0.88em]">
            <thead>
              <tr>
                {tableToken.header.map((c) => (
                  <th
                    key={nextHeaderKey(c.text)}
                    className="min-w-[5em] border border-ds-hairline bg-chrome px-[0.65em] py-[0.4em] text-start font-semibold text-strong"
                    style={{ textAlign: c.align ?? undefined }}
                  >
                    <TokensView list={c.tokens} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {tableToken.rows.map((row) => {
                const nextCellKey = createKeyGenerator();
                return (
                  <tr key={nextRowKey(row.map((cell) => cell.text).join("|"))}>
                    {row.map((c) => (
                      <td
                        key={nextCellKey(c.text)}
                        className="min-w-[5em] border border-ds-hairline px-[0.65em] py-[0.4em] text-start"
                        style={{ textAlign: c.align ?? undefined }}
                      >
                        <TokensView list={c.tokens} />
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      );
    }
    case "html":
      return <span className="whitespace-pre-wrap">{t.raw}</span>;
    default: {
      const textVal = "text" in t && typeof t.text === "string" ? t.text : undefined;
      return <>{children || textVal || t.raw}</>;
    }
  }
}

function TokensView({ list }: { list?: RenderToken[] }) {
  const nextKey = createKeyGenerator();
  return (
    <>
      {list?.map((t) => (
        <TokenView key={nextKey(`${t.type}:${t.raw.slice(0, 24)}`)} token={t} />
      ))}
    </>
  );
}

export const MessageBody = memo(function MessageBody({
  text,
  isUser = false,
}: {
  text: string;
  isUser?: boolean;
}) {
  const tokens = useMemo<RenderToken[]>(() => {
    try {
      return markdown.lexer(text) as RenderToken[];
    } catch {
      return [{ type: "html", raw: text, pre: false, text, block: false }];
    }
  }, [text]);

  return (
    <div
      className={
        isUser
          ? "message-body markdown min-w-0 max-w-full whitespace-normal rounded-[18px] border border-[color-mix(in_srgb,var(--focus)_14%,transparent)] bg-ds-brand-soft px-4 py-[10px] text-[15.5px] leading-[1.68] text-ink [&>*]:mt-0 [&>*]:mb-[0.7em] [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_li>*:last-child]:mb-0 [&:has(>.claude-record:first-child)]:border-0 [&:has(>.claude-record:first-child)]:bg-transparent [&:has(>.claude-record:first-child)]:p-0"
          : "message-body markdown min-w-0 whitespace-normal text-[15.5px] leading-[1.68] text-ink [&>*]:mt-0 [&>*]:mb-[0.7em] [&>*:first-child]:mt-0 [&>*:last-child]:mb-0 [&_li>*:last-child]:mb-0"
      }
    >
      <TokensView list={tokens} />
    </div>
  );
});

export function ToolActivity({ tools }: { tools?: MobileToolCall[] }) {
  if (!tools?.length) return null;
  const failures = tools.filter((t) => t.status === "failed").length;
  return (
    <details className="claude-record mb-[10px] overflow-hidden rounded-md border border-ds-card-border bg-chrome text-[14px] text-ink [&[open]>summary>svg:last-child]:rotate-90">
      <summary className="flex min-h-[44px] cursor-pointer list-none items-center gap-[9px] px-3 py-2 leading-[1.45] [&::-webkit-details-marker]:hidden">
        <Terminal size={16} className="flex-none text-muted" />
        <span>
          {tools.length} 次工具调用
          {failures > 0 && <small className="text-[12px] text-danger"> · {failures} 次失败</small>}
        </span>
        <ChevronRight
          size={15}
          className="ms-auto flex-none text-muted transition-transform duration-150"
        />
      </summary>
      <ul className="m-0 list-none border-t border-ds-hairline px-3 py-[9px]">
        {tools.map((tool, index) => (
          <li
            key={tool.id}
            className={
              index > 0 ? "mt-[7px] grid grid-cols-[1fr_auto]" : "grid grid-cols-[1fr_auto]"
            }
          >
            <strong>{tool.name}</strong>
            <small
              className={`text-[12px] ${tool.status === "failed" ? "text-danger" : "text-muted"}`}
            >
              {statuses[tool.status] || "已调用"}
            </small>
            {tool.detail && (
              <p className="col-span-full m-0 text-[13px] text-muted">{tool.detail}</p>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}

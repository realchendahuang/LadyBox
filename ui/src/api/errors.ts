export class WorkbenchUnreachable extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WorkbenchUnreachable";
  }
}

export class ApiError extends Error {
  readonly status: number;
  readonly recovery: string;
  readonly code: string;

  constructor(message: string, status: number, recovery = "", options?: ErrorOptions, code = "") {
    super(message, options);
    this.name = "ApiError";
    this.status = status;
    this.recovery = recovery;
    this.code = code;
  }
}

export function operationName(path = "", method = "GET"): string {
  const reading = method === "GET";
  if (path === "/client/about") {
    return reading ? "读取软件版本" : method === "PUT" ? "保存更新通道" : "检测应用更新";
  }
  if (path.startsWith("/environment/resources")) return reading ? "读取资源配置" : "应用资源配置";
  if (path === "/environment/initialization") return reading ? "读取初始化进度" : "保存初始化状态";
  if (path.startsWith("/environment/versions")) return "读取环境组件版本";
  if (path.startsWith("/environment/snapshots")) {
    if (reading) return "读取环境快照";
    if (method === "DELETE") return "删除环境快照";
    if (path.endsWith("/restore")) return "恢复环境快照";
    return "创建环境快照";
  }
  if (path.startsWith("/environment/storage")) {
    if (path.endsWith("/recover")) return "恢复环境存储";
    return reading ? "读取环境存储状态" : "调整环境存储";
  }
  if (path === "/environment/cache/inventory") return "盘点当前环境缓存";
  if (path === "/environment/cache/clean") return "清理所选缓存";
  if (path === "/environment/cache/restore") return "恢复缓存";
  if (path === "/environment/cache/purge") return "永久清理缓存";
  if (path.startsWith("/environment/")) return "更新环境";
  if (path.startsWith("/providers")) {
    if (reading) return "读取模型供应商";
    if (method === "DELETE") return "删除模型供应商";
    if (path.endsWith("/test")) return "测试模型供应商连接";
    if (path.endsWith("/activate")) return "启用模型供应商";
    if (path.endsWith("/deactivate")) return "切回官方 Claude 模式";
    return "保存模型供应商";
  }
  if (path.startsWith("/claude-accounts")) {
    return reading ? "读取 Claude 账号" : "管理 Claude 账号";
  }
  if (path.startsWith("/ide/")) {
    return reading ? "读取 Claude 工作区状态" : "操作 Claude 工作区";
  }
  if (path.startsWith("/cli/sessions")) {
    return reading ? "读取历史会话" : "管理历史会话";
  }
  if (path === "/restore" || path.startsWith("/restore/")) return "恢复隔离环境";
  if (path.startsWith("/appearance")) return reading ? "读取外观设置" : "保存外观设置";
  if (path.startsWith("/input/files") || path.startsWith("/browser/files")) return "传递文件";
  if (path.startsWith("/browser/secure-login")) {
    if (reading) return "读取安全登录舱状态";
    if (path.endsWith("/close")) return "关闭安全登录舱";
    if (path.endsWith("/resize")) return "调整安全登录舱画面";
    return "打开安全登录舱";
  }
  if (path.startsWith("/browser")) return "操作浏览器";
  if (path.startsWith("/proxy")) return reading ? "读取代理设置" : "应用代理设置";
  if (path.startsWith("/safety/armor")) {
    return reading ? "计算安全防护评分" : "应用安全防护加固";
  }
  if (path.startsWith("/safety")) return "检查联网条件";
  if (path.startsWith("/settings/probe")) return "验证代理出口";
  if (path.startsWith("/settings")) return reading ? "读取设置" : "保存设置";
  if (path.startsWith("/diagnostics/export")) return "导出诊断日志";
  if (path.startsWith("/diagnostics")) return "读取诊断日志";
  if (path.startsWith("/projects/remove")) return "移除项目";
  if (path.startsWith("/projects/save")) return "保存项目配置";
  if (path.startsWith("/projects/git-scan")) return "扫描项目 Git 安全风险";
  if (path.startsWith("/projects/git-override")) {
    return method === "DELETE" ? "清除隔离环境虚拟 Git 身份" : "写入隔离环境虚拟 Git 身份";
  }
  if (path.startsWith("/projects")) return "连接项目目录";
  if (path.startsWith("/terminals")) return "连接终端";
  if (path === "/start") return "启动环境";
  if (path === "/stop") return "停止环境";
  if (path === "/restart") return "重启环境";
  return "连接 LadyBox 工作台";
}

const HTTP_STATUS_REASONS: Record<number, string> = {
  400: "后台没有接受这次请求。请核对填写的内容；仍失败时在设置中导出诊断包。",
  401: "工作台登录会话已失效。请重新连接 LadyBox，再发起这次操作。",
  403: "后台拒绝了这次访问。请从 LadyBox 应用重新打开工作台。",
  404: "当前后台没有提供所需功能。请确认应用与后台已完成更新。",
  409: "环境状态已变化或另一个操作尚未结束。请刷新状态并等待当前操作完成。",
  413: "文件或请求内容超过允许大小。请缩小文件或分批处理。",
  429: "请求过于频繁。请等待片刻，避免连续点击。",
  500: "后台处理请求时出错。请在设置中导出诊断包，并附上刚才执行的操作。",
  502: "后台未能连接环境内的服务。请确认环境已启动，再检查环境组件状态。",
  503: "后台服务尚未就绪或正在重启。请等待连接恢复后再操作。",
  504: "等待后台响应超时。请检查环境负载，恢复连接后核对操作是否已生效。",
  507: "磁盘可用空间不足。请先在「设置 → 维护与诊断」清理缓存，或在「设置 → 资源与存储」释放空间后重试。",
};

function isReadableChineseText(text: string): boolean {
  const trimmed = text.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= 2000 &&
    /\p{Script=Han}/u.test(trimmed) &&
    !/<(?:html|body|script|!doctype)\b/i.test(trimmed)
  );
}

export function extractStructuredApiError(
  text: string,
  contentType = "",
): { message?: string; code?: string; recovery?: string } {
  if (!contentType.includes("application/json")) return {};
  try {
    const parsed = JSON.parse(text) as {
      error?: unknown;
      code?: unknown;
      recovery?: unknown;
    };
    if (!parsed || typeof parsed !== "object") return {};
    return {
      message: typeof parsed.error === "string" ? parsed.error : undefined,
      code: typeof parsed.code === "string" ? parsed.code : undefined,
      recovery: typeof parsed.recovery === "string" ? parsed.recovery : undefined,
    };
  } catch {
    return {};
  }
}

export function httpErrorMessage(
  path: string,
  status: number,
  text = "",
  contentType = "",
  method = "GET",
): string {
  // Proxy HTML pages, stack traces and untranslated runtime errors are not UI
  // explanations. Preserve short Chinese messages supplied by LadyBox itself.
  const message = text.trim();
  if (contentType.startsWith("text/plain") && isReadableChineseText(message)) {
    return message;
  }
  const structured = extractStructuredApiError(text, contentType);
  if (structured.message && isReadableChineseText(structured.message)) {
    return structured.message;
  }
  if (path === "/settings" && method === "POST" && status === 503) {
    return "暂时无法确认设置是否已保存（HTTP 503）。请在连接恢复后核对设置和操作详情，再决定是否重新保存。";
  }
  const action = operationName(path, method);
  const reason = HTTP_STATUS_REASONS[status] || "尚未取得可识别的原因。请在设置中导出诊断包。";
  return `${action}失败（HTTP ${status}）：${reason}`;
}

export function connectionErrorMessage(path: string, method = "GET"): string {
  return `${operationName(path, method)}失败：工作台与 LadyBox 后台的连接已中断。请点击重新连接；若刚才正在保存或上传，恢复后先核对结果再重试。`;
}

const NATIVE_ACTION_NAMES: Record<string, string> = {
  chooseFolder: "选择本机文件夹",
  chooseUploadFiles: "选择上传文件",
  uploadHostFiles: "上传本机文件",
  openHostPath: "打开本机文件",
  exportDiagnostics: "导出诊断包",
  appReference: "打开项目发布页面",
  appUpdate: "检查或安装应用更新",
  clipboardRead: "读取剪贴板",
  clipboardWrite: "写入剪贴板",
  refreshSession: "恢复工作台登录会话",
};

export function nativeFailureMessage(action: string, message = ""): string {
  if (
    /\p{Script=Han}/u.test(message) &&
    !["文件操作失败", "原生操作超时，请重试", "操作失败"].includes(message)
  ) {
    return message;
  }
  const actionLabel = NATIVE_ACTION_NAMES[action] || "执行本机操作";
  const reason = /timeout|超时/i.test(message)
    ? "等待本机组件响应超时"
    : "本机组件没有返回可识别的原因";
  return `${actionLabel}失败：${reason}。请重新连接 LadyBox；仍失败时在设置中导出诊断包。`;
}

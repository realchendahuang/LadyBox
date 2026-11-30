import { describe, expect, it } from "vitest";
import { connectionErrorMessage, httpErrorMessage, nativeFailureMessage } from "./error-message";

describe("error-message", () => {
  it("HTTP failures name the operation and avoid upstream HTML or opaque runtime output", () => {
    const cases: Array<[number, string]> = [
      [401, "登录会话"],
      [409, "操作"],
      [413, "大小"],
      [503, "尚未就绪"],
      [504, "超时"],
    ];
    for (const [status, reason] of cases) {
      const message = httpErrorMessage(
        "/environment/resources",
        status,
        "<html>token=private</html>",
        "text/html",
      );
      expect(message).toMatch(/资源配置/);
      expect(message).toContain(reason);
      expect(message).not.toContain("private");
    }

    const specific = "上传窗口已关闭，请重新点击网页上传按钮";
    expect(httpErrorMessage("/input/files", 409, specific, "text/plain; charset=utf-8")).toBe(
      specific,
    );
    expect(connectionErrorMessage("/input/files")).toMatch(/传递文件.*连接已中断.*核对结果/);
    expect(httpErrorMessage("/settings", 503, "", "", "POST")).toMatch(
      /无法确认设置是否已保存.*核对设置/,
    );
    expect(httpErrorMessage("/environment/snapshots", 507, "", "", "POST")).toMatch(
      /创建环境快照失败（HTTP 507）：.*磁盘可用空间不足/,
    );
    expect(httpErrorMessage("/environment/snapshots/s1", 500, "", "", "DELETE")).toContain(
      "删除环境快照失败",
    );
    expect(httpErrorMessage("/environment/storage", 500, "", "", "POST")).toContain(
      "调整环境存储失败",
    );
    expect(httpErrorMessage("/providers/p1/test", 502, "", "", "POST")).toContain(
      "测试模型供应商连接失败",
    );
    expect(httpErrorMessage("/claude-accounts", 500, "", "", "POST")).toContain(
      "管理 Claude 账号失败",
    );
    expect(httpErrorMessage("/ide/ticket", 502, "", "", "POST")).toContain(
      "操作 Claude 工作区失败",
    );
    expect(httpErrorMessage("/cli/sessions", 500, "", "", "GET")).toContain("读取历史会话失败");
    expect(httpErrorMessage("/restore", 500, "", "", "POST")).toContain("恢复隔离环境失败");
    expect(httpErrorMessage("/appearance", 500, "", "", "POST")).toContain("保存外观设置失败");
    expect(httpErrorMessage("/projects/remove", 500, "", "", "POST")).toContain("移除项目失败");
    expect(httpErrorMessage("/projects/save", 500, "", "", "POST")).toContain("保存项目配置失败");
    expect(httpErrorMessage("/projects/git-scan", 500, "", "", "POST")).toContain(
      "扫描项目 Git 安全风险失败",
    );
    expect(httpErrorMessage("/safety/armor/apply", 500, "", "", "POST")).toContain(
      "应用安全防护加固失败",
    );
  });

  it("native errors retain precise rules and explain opaque failures in context", () => {
    expect(nativeFailureMessage("exportDiagnostics", "Native operation timeout")).toMatch(
      /导出诊断包.*超时/,
    );
    const opaque = nativeFailureMessage("uploadHostFiles", "operation failed token=private");
    expect(opaque).toMatch(/上传本机文件失败.*可识别的原因/);
    expect(opaque).not.toContain("private");
    const rule = "请选择本机项目中的文件";
    expect(nativeFailureMessage("uploadHostFiles", rule)).toBe(rule);
  });
});

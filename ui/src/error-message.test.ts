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

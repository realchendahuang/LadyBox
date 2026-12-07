import Cocoa
import JavaScriptCore
import WebKit

@main
enum CageShellTests {
    static func expect(_ condition: @autoclosure () -> Bool, _ message: String) throws {
        if !condition() {
            throw CageUpdateError("TEST FAILED: " + message)
        }
    }

    static func runWakeScriptScenario(
        name: String,
        statusJSON: String,
        proxyJSON: String = #"{"active":false,"state":"unconfigured"}"#
    ) throws -> (wakeEvents: Int, calls: [String]) {
        guard let ctx = JSContext() else {
            throw CageUpdateError("Failed to create JSContext for \(name)")
        }
        var jsError: String?
        ctx.exceptionHandler = { _, exception in
            jsError = exception?.toString() ?? "unknown JS exception"
        }

        let harness = """
        var __wakeEvents = 0;
        var __calls = [];
        var __done = false;
        var __statusBody = \(statusJSON);
        var __proxyBody = \(proxyJSON);

        globalThis.Event = function Event(type) { this.type = type; };
        globalThis.window = {
          dispatchEvent(evt) {
            if (evt && evt.type === 'cage-system-wake') __wakeEvents += 1;
          }
        };
        globalThis.fetch = function fetch(url, opts) {
          const method = (opts && opts.method) ? opts.method : 'GET';
          __calls.push(method + ' ' + url);
          const makeRes = (obj) => Promise.resolve({
            ok: true,
            json: () => Promise.resolve(obj),
          });
          if (url === '/api/client/context') return makeRes({ connection_id: 'conn-test-1' });
          if (url === '/api/status') return makeRes(__statusBody);
          if (url === '/api/proxy') return makeRes(__proxyBody);
          if (url === '/api/safety/check') return makeRes({ running: true });
          return Promise.resolve({ ok: false, json: () => Promise.resolve({}) });
        };
        """
        ctx.evaluateScript(harness)
        if let jsError {
            throw CageUpdateError("Harness failed (\(name)): \(jsError)")
        }

        var expr = CageShellPolicy.systemWakeScript.trimmingCharacters(in: .whitespacesAndNewlines)
        if expr.hasSuffix(";") {
            expr.removeLast()
        }
        let wrapped = """
        Promise.resolve(\(expr)).finally(() => { __done = true; });
        """
        ctx.evaluateScript(wrapped)
        if let jsError {
            throw CageUpdateError("Wake script threw (\(name)): \(jsError)")
        }

        // Drain the microtask queue via RunLoop until the async IIFE settles.
        let deadline = Date().addingTimeInterval(2.0)
        while ctx.objectForKeyedSubscript("__done")?.toBool() != true && Date() < deadline {
            RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
        }
        try expect(ctx.objectForKeyedSubscript("__done")?.toBool() == true, "wake script settled (\(name))")
        if let jsError {
            throw CageUpdateError("Wake script rejected (\(name)): \(jsError)")
        }

        let wakeEvents = Int(ctx.objectForKeyedSubscript("__wakeEvents")?.toInt32() ?? 0)
        let calls = (ctx.objectForKeyedSubscript("__calls")?.toArray() as? [String]) ?? []
        return (wakeEvents, calls)
    }

    static func testExternalLinkRouting() throws {
        let wbPort = 41234
        let idePort = 41235

        // 1. Main frame URL validation
        try expect(CageShellPolicy.isControlledMainFrameURL(URL(string: "http://localhost:\(wbPort)/#token"), expectedPort: wbPort), "controlled main frame allowed")
        try expect(!CageShellPolicy.isControlledMainFrameURL(URL(string: "http://localhost:\(idePort)/"), expectedPort: wbPort), "wrong port main frame rejected")
        try expect(!CageShellPolicy.isControlledMainFrameURL(URL(string: "https://example.com/"), expectedPort: wbPort), "external main frame rejected")
        try expect(!CageShellPolicy.isControlledMainFrameURL(URL(string: "http://user:pass@localhost:\(wbPort)/"), expectedPort: wbPort), "credentials in main frame URL rejected")

        // 2. Controlled subframe source validation
        try expect(
            CageShellPolicy.isControlledSubframeSource(
                isMainFrame: false,
                originProtocol: "http",
                originHost: "localhost",
                originPort: idePort,
                requestURL: URL(string: "http://localhost:\(idePort)/?folder=/home/dev/Workspace"),
                expectedPort: wbPort,
                expectedIdePort: idePort
            ),
            "code-server IDE iframe allowed"
        )
        try expect(
            CageShellPolicy.isControlledSubframeSource(
                isMainFrame: false,
                originProtocol: "http",
                originHost: "localhost",
                originPort: wbPort,
                requestURL: URL(string: "http://localhost:\(wbPort)/subframe"),
                expectedPort: wbPort,
                expectedIdePort: idePort
            ),
            "controlled workbench subframe allowed"
        )
        try expect(
            CageShellPolicy.isControlledSubframeSource(
                isMainFrame: false,
                originProtocol: "",
                originHost: "",
                originPort: 0,
                requestURL: URL(string: "http://localhost:\(idePort)/out/vs/workbench/contrib/webview/browser/pre/index.html"),
                expectedPort: wbPort,
                expectedIdePort: idePort
            ),
            "sandboxed VS Code webview iframe with opaque origin allowed"
        )
        try expect(
            CageShellPolicy.isControlledSubframeSource(
                isMainFrame: false,
                originProtocol: "",
                originHost: "",
                originPort: 0,
                requestURL: URL(string: "about:blank"),
                expectedPort: wbPort,
                expectedIdePort: idePort
            ),
            "sandboxed nested about:blank webview frame allowed when IDE port is active"
        )
        try expect(
            CageShellPolicy.isControlledSubframeSource(
                isMainFrame: false,
                originProtocol: "",
                originHost: "",
                originPort: 0,
                requestURL: URL(string: "blob:http://localhost:\(idePort)/1234-5678"),
                expectedPort: wbPort,
                expectedIdePort: idePort
            ),
            "sandboxed blob IDE frame allowed"
        )
        try expect(
            !CageShellPolicy.isControlledSubframeSource(
                isMainFrame: true,
                originProtocol: "http",
                originHost: "localhost",
                originPort: wbPort,
                requestURL: URL(string: "http://localhost:\(wbPort)/"),
                expectedPort: wbPort,
                expectedIdePort: idePort
            ),
            "main frame itself must not be treated as controlled IDE subframe"
        )
        try expect(
            !CageShellPolicy.isControlledSubframeSource(
                isMainFrame: false,
                originProtocol: "https",
                originHost: "evil.example",
                originPort: 443,
                requestURL: URL(string: "https://evil.example/"),
                expectedPort: wbPort,
                expectedIdePort: idePort
            ),
            "untrusted third-party subframe rejected"
        )
        try expect(
            !CageShellPolicy.isControlledSubframeSource(
                isMainFrame: false,
                originProtocol: "http",
                originHost: "localhost",
                originPort: 9999,
                requestURL: URL(string: "http://localhost:9999/"),
                expectedPort: wbPort,
                expectedIdePort: idePort
            ),
            "unrelated localhost port subframe rejected"
        )
        try expect(
            !CageShellPolicy.isControlledSubframeSource(
                isMainFrame: false,
                originProtocol: "",
                originHost: "",
                originPort: 0,
                requestURL: URL(string: "about:blank"),
                expectedPort: wbPort,
                expectedIdePort: 0
            ),
            "opaque about:blank rejected when IDE port is inactive"
        )

        // 3. Target URL protocol & safety validation
        for allowed in [
            "https://docs.anthropic.com/en/docs/claude-code",
            "https://claude.ai/oauth/authorize?client_id=abc&state=xyz",
            "http://localhost:3000/preview?tab=1",
            "http://127.0.0.1:5173/",
            "http://example.com:8080/path",
        ] {
            try expect(
                CageShellPolicy.isRoutableExternalURL(URL(string: allowed), expectedPort: wbPort, expectedIdePort: idePort),
                "expected allowed URL: \(allowed)"
            )
        }
        for rejected in [
            "javascript:alert(1)",
            "JAVASCRIPT:alert(1)",
            "file:///etc/passwd",
            "data:text/html,<script>alert(1)</script>",
            "blob:http://localhost:\(idePort)/abc",
            "about:blank",
            "mailto:user@example.com",
            "vscode://file/tmp/test.ts",
            "http://localhost:\(wbPort)/api/status",
            "http://localhost:\(idePort)/?folder=/workspace",
            "https://",
        ] {
            try expect(
                !CageShellPolicy.isRoutableExternalURL(URL(string: rejected), expectedPort: wbPort, expectedIdePort: idePort),
                "expected rejected URL: \(rejected)"
            )
        }
        let oversized = "https://example.com/" + String(repeating: "a", count: CageShellPolicy.maxExternalURLLength + 1)
        try expect(
            !CageShellPolicy.isRoutableExternalURL(URL(string: oversized), expectedPort: wbPort, expectedIdePort: idePort),
            "oversized URL rejected"
        )

        // 4. Safe JSONSerialization event dispatch & anti-injection test in real JSContext
        let trickyURL = URL(string: "https://example.com/path?a=%27%22%3C/script%3E&b=1#frag")!
        guard let script = CageShellPolicy.externalURLDispatchScript(for: trickyURL) else {
            throw CageUpdateError("Failed to generate dispatch script")
        }
        guard let ctx = JSContext() else {
            throw CageUpdateError("Failed to create JSContext for dispatch test")
        }
        var dispatchError: String?
        ctx.exceptionHandler = { _, exc in dispatchError = exc?.toString() }
        ctx.evaluateScript("""
        var __pwned = false;
        var __eventName = '';
        var __receivedURL = '';
        globalThis.alert = () => { __pwned = true; };
        globalThis.CustomEvent = function CustomEvent(name, init) {
          this.type = name;
          this.detail = init ? init.detail : null;
        };
        globalThis.window = {
          dispatchEvent(evt) {
            __eventName = evt.type;
            __receivedURL = evt.detail && evt.detail.url;
          }
        };
        """)
        ctx.evaluateScript(script)
        try expect(dispatchError == nil, "dispatch script executed without JS exception")
        try expect(ctx.objectForKeyedSubscript("__pwned")?.toBool() == false, "no JS injection")
        try expect(ctx.objectForKeyedSubscript("__eventName")?.toString() == "cage-open-external-url", "event name matches contract")
        try expect(ctx.objectForKeyedSubscript("__receivedURL")?.toString() == trickyURL.absoluteString, "dispatched URL matches exactly")
    }

    static func testSystemWakeScript() throws {
        let futureUntil = ISO8601DateFormatter().string(from: Date().addingTimeInterval(600))
        let pastUntil = ISO8601DateFormatter().string(from: Date().addingTimeInterval(-600))

        // 1. Offline / Magpie mode (no proxy configured) -> must NOT call /api/safety/check
        do {
            let result = try runWakeScriptScenario(
                name: "offline-no-proxy",
                statusJSON: #"{"vm_running":true,"job":{"running":false},"network_error":"","safety":{"gate":{"mode":"closed","reason":"等待关键检查"}}}"#,
                proxyJSON: #"{"active":false,"state":"unconfigured"}"#
            )
            try expect(result.wakeEvents == 1, "offline dispatches cage-system-wake")
            try expect(!result.calls.contains("POST /api/safety/check"), "offline mode never calls /api/safety/check")
        }

        // 2. Explicit proxy_configured === false on status.safety -> skips both /api/proxy and /api/safety/check
        do {
            let result = try runWakeScriptScenario(
                name: "explicit-proxy-false",
                statusJSON: #"{"vm_running":true,"job":{"running":false},"safety":{"proxy_configured":false,"gate":{"mode":"closed"}}}"#
            )
            try expect(!result.calls.contains("GET /api/proxy"), "uses explicit proxy_configured without extra fetch")
            try expect(!result.calls.contains("POST /api/safety/check"), "explicit proxy_configured=false skips safety check")
        }

        // 3. Configured proxy with open non-expired gate and no errors -> skips /api/safety/check
        do {
            let result = try runWakeScriptScenario(
                name: "proxy-open-healthy",
                statusJSON: #"{"vm_running":true,"job":{"running":false},"network_error":"","safety":{"gate":{"mode":"open","until":"\#(futureUntil)"},"error":""}}"#,
                proxyJSON: #"{"active":true,"state":"ready"}"#
            )
            try expect(!result.calls.contains("POST /api/safety/check"), "healthy open gate does not recheck")
        }

        // 4. Configured proxy with closed gate -> triggers /api/safety/check
        do {
            let result = try runWakeScriptScenario(
                name: "proxy-closed-gate",
                statusJSON: #"{"vm_running":true,"job":{"running":false},"network_error":"","safety":{"gate":{"mode":"closed","reason":"租约过期"}}}"#,
                proxyJSON: #"{"active":true,"state":"paused"}"#
            )
            try expect(result.calls.contains("POST /api/safety/check"), "configured proxy with closed gate triggers recheck")
        }

        // 5. Configured proxy with expired open gate -> triggers /api/safety/check
        do {
            let result = try runWakeScriptScenario(
                name: "proxy-expired-lease",
                statusJSON: #"{"vm_running":true,"job":{"running":false},"network_error":"","safety":{"gate":{"mode":"open","until":"\#(pastUntil)"}}}"#,
                proxyJSON: #"{"active":true,"state":"paused"}"#
            )
            try expect(result.calls.contains("POST /api/safety/check"), "expired gate lease after sleep triggers recheck")
        }

        // 6. Configured proxy with safety.error -> triggers /api/safety/check
        do {
            let result = try runWakeScriptScenario(
                name: "proxy-safety-error",
                statusJSON: #"{"vm_running":true,"job":{"running":false},"network_error":"","safety":{"proxy_configured":true,"gate":{"mode":"open","until":"\#(futureUntil)"},"error":"出口校验异常"}}"#
            )
            try expect(result.calls.contains("POST /api/safety/check"), "non-empty safety.error triggers recheck")
        }

        // 7. Configured proxy but manually paused -> skips /api/safety/check
        do {
            let result = try runWakeScriptScenario(
                name: "proxy-manually-paused",
                statusJSON: #"{"vm_running":true,"job":{"running":false},"network_error":"","safety":{"gate":{"mode":"closed","reason":"已手动暂停外网；离线终端和文件仍可使用"}}}"#,
                proxyJSON: #"{"active":true,"state":"paused"}"#
            )
            try expect(!result.calls.contains("POST /api/safety/check"), "manually paused network skips recheck")
        }

        // 8. Checking or job running -> skips /api/safety/check
        do {
            let result = try runWakeScriptScenario(
                name: "proxy-already-checking",
                statusJSON: #"{"vm_running":true,"job":{"running":false},"network_error":"","safety":{"gate":{"mode":"checking","until":"\#(futureUntil)"}}}"#,
                proxyJSON: #"{"active":true,"state":"checking"}"#
            )
            try expect(!result.calls.contains("POST /api/safety/check"), "already checking gate skips duplicate recheck")
        }
    }

    static func testUpdateFailureDiagnostics() throws {
        var filter = CageShellPolicy.UpdateFailureDiagnosticFilter(dedupeWindow: 1800)
        let t0 = Date(timeIntervalSince1970: 1_700_000_000)

        // Known 404 / unpublished repository messages must never record error diagnostics.
        for expected404 in [
            "更新源找不到请求的版本或安装包（HTTP 404）。请稍后检查更新；需要手动安装时，请核对 LadyBox 发布页面中的 macOS 安装包。",
            "当前构建提交未被源码仓库收录，无法核对提交关系",
            "Release feed returned status 404 Not Found",
            "当前通道尚未发布安装包",
        ] {
            try expect(CageShellPolicy.isExpectedUnpublishedUpdateError(expected404), "classified as expected 404/unpublished: \(expected404)")
            try expect(!filter.shouldRecord(phase: "failed", message: expected404, now: t0), "404/unpublished error suppressed")
        }

        // Genuine failure is recorded once, deduplicated across double callback and periodic retries.
        let genuineError = "更新应用的 Apple 签名无效或发布者不匹配"
        try expect(!CageShellPolicy.isExpectedUnpublishedUpdateError(genuineError), "genuine signature error not classified as 404")
        try expect(filter.shouldRecord(phase: "failed", message: genuineError, now: t0), "first genuine failure recorded")
        try expect(!filter.shouldRecord(phase: "failed", message: genuineError, now: t0.addingTimeInterval(1)), "immediate duplicate callback suppressed")
        try expect(!filter.shouldRecord(phase: "checking", message: "正在检查更新", now: t0.addingTimeInterval(300)), "checking phase does not record")
        try expect(!filter.shouldRecord(phase: "failed", message: genuineError, now: t0.addingTimeInterval(301)), "5-minute retry same error suppressed")

        // Distinct failure message is recorded immediately.
        let otherError = "更新源返回 HTTP 500，请稍后重试"
        try expect(filter.shouldRecord(phase: "failed", message: otherError, now: t0.addingTimeInterval(302)), "distinct error recorded")

        // After dedupe window expires, same error can be recorded again.
        try expect(filter.shouldRecord(phase: "failed", message: otherError, now: t0.addingTimeInterval(2200)), "error after cooldown recorded")

        // Recovery resets deduplication state.
        try expect(!filter.shouldRecord(phase: "current", message: "已是最新版本", now: t0.addingTimeInterval(2210)), "current phase resets state")
        try expect(filter.shouldRecord(phase: "failed", message: otherError, now: t0.addingTimeInterval(2220)), "failure after recovery recorded")
    }

    static func testDownloadPolicies() throws {
        let wbPort = 41234
        let idePort = 41235
        let mainURL = URL(string: "http://localhost:\(wbPort)/")!

        // 1. Main frame blob: download ("保存 PNG" status card) -> .download
        try expect(
            CageShellPolicy.shouldDownloadNavigationAction(
                url: URL(string: "blob:http://localhost:\(wbPort)/1111-2222"),
                shouldPerformDownload: true,
                sourceIsMainFrame: true,
                sourceOriginProtocol: "http",
                sourceOriginHost: "localhost",
                sourceOriginPort: wbPort,
                sourceRequestURL: mainURL,
                mainFrameURL: mainURL,
                expectedPort: wbPort,
                expectedIdePort: idePort
            ),
            "main frame blob download allowed"
        )

        // 2. code-server IDE subframe blob: download -> .download
        try expect(
            CageShellPolicy.shouldDownloadNavigationAction(
                url: URL(string: "blob:http://localhost:\(idePort)/aaaa-bbbb"),
                shouldPerformDownload: true,
                sourceIsMainFrame: false,
                sourceOriginProtocol: "http",
                sourceOriginHost: "localhost",
                sourceOriginPort: idePort,
                sourceRequestURL: URL(string: "http://localhost:\(idePort)/?folder=/workspace"),
                mainFrameURL: mainURL,
                expectedPort: wbPort,
                expectedIdePort: idePort
            ),
            "code-server iframe blob download allowed"
        )

        // 3. Sandboxed VS Code webview data: download -> .download
        try expect(
            CageShellPolicy.shouldDownloadNavigationAction(
                url: URL(string: "data:image/png;base64,iVBORw0KGgo="),
                shouldPerformDownload: true,
                sourceIsMainFrame: false,
                sourceOriginProtocol: "",
                sourceOriginHost: "",
                sourceOriginPort: 0,
                sourceRequestURL: URL(string: "about:blank"),
                mainFrameURL: mainURL,
                expectedPort: wbPort,
                expectedIdePort: idePort
            ),
            "sandboxed IDE webview data download allowed"
        )

        // 4. Non-download navigation or untrusted download URLs rejected
        try expect(
            !CageShellPolicy.shouldDownloadNavigationAction(
                url: URL(string: "blob:http://localhost:\(wbPort)/1111-2222"),
                shouldPerformDownload: false,
                sourceIsMainFrame: true,
                sourceOriginProtocol: "http",
                sourceOriginHost: "localhost",
                sourceOriginPort: wbPort,
                sourceRequestURL: mainURL,
                mainFrameURL: mainURL,
                expectedPort: wbPort,
                expectedIdePort: idePort
            ),
            "blob without shouldPerformDownload must not trigger download"
        )
        for blocked in [
            "https://evil.example/payload.dmg",
            "file:///etc/passwd",
            "blob:https://evil.example/uuid",
            "http://localhost:9999/secret.zip",
        ] {
            try expect(
                !CageShellPolicy.shouldDownloadNavigationAction(
                    url: URL(string: blocked),
                    shouldPerformDownload: true,
                    sourceIsMainFrame: true,
                    sourceOriginProtocol: "http",
                    sourceOriginHost: "localhost",
                    sourceOriginPort: wbPort,
                    sourceRequestURL: mainURL,
                    mainFrameURL: mainURL,
                    expectedPort: wbPort,
                    expectedIdePort: idePort
                ),
                "untrusted download URL rejected: \(blocked)"
            )
        }

        // 5. Navigation response Content-Disposition: attachment & non-displayable MIME
        try expect(
            CageShellPolicy.shouldDownloadNavigationResponse(
                url: URL(string: "http://localhost:\(idePort)/vscode-remote-resource?path=/workspace/app.ts"),
                contentDisposition: "attachment; filename=\"app.ts\"",
                canShowMIMEType: true,
                expectedPort: wbPort,
                expectedIdePort: idePort
            ),
            "code-server attachment response triggers download"
        )
        try expect(
            CageShellPolicy.shouldDownloadNavigationResponse(
                url: URL(string: "http://localhost:\(idePort)/file.bin"),
                contentDisposition: nil,
                canShowMIMEType: false,
                expectedPort: wbPort,
                expectedIdePort: idePort
            ),
            "non-displayable controlled response triggers download"
        )
        try expect(
            !CageShellPolicy.shouldDownloadNavigationResponse(
                url: URL(string: "http://localhost:\(idePort)/index.html"),
                contentDisposition: "inline",
                canShowMIMEType: true,
                expectedPort: wbPort,
                expectedIdePort: idePort
            ),
            "inline displayable response stays navigation"
        )
        try expect(
            !CageShellPolicy.shouldDownloadNavigationResponse(
                url: URL(string: "https://evil.example/a.bin"),
                contentDisposition: "attachment",
                canShowMIMEType: false,
                expectedPort: wbPort,
                expectedIdePort: idePort
            ),
            "external response never triggers download"
        )

        // 6. Redirect containment & filename sanitization
        try expect(CageShellPolicy.isAllowedDownloadRedirectURL(URL(string: "http://localhost:\(idePort)/next"), expectedPort: wbPort, expectedIdePort: idePort), "controlled IDE redirect allowed")
        try expect(!CageShellPolicy.isAllowedDownloadRedirectURL(URL(string: "https://evil.example/next"), expectedPort: wbPort, expectedIdePort: idePort), "external download redirect blocked")
        try expect(CageShellPolicy.sanitizedDownloadFilename("../../etc/passwd", mimeType: nil) == "passwd", "path traversal stripped from download filename")
        try expect(CageShellPolicy.sanitizedDownloadFilename("..hidden.png", mimeType: "image/png") == "hidden.png", "leading dots stripped from download filename")
        try expect(CageShellPolicy.sanitizedDownloadFilename("   ", mimeType: "image/png") == "download.png", "blank PNG filename falls back cleanly")
        try expect(CageShellPolicy.sanitizedDownloadFilename(nil, mimeType: nil) == "download", "nil filename falls back cleanly")
    }

    static func testControlledFrameSourceForOpenAndPrompt() throws {
        let wbPort = 41234
        let idePort = 41235
        try expect(
            CageShellPolicy.isControlledFrameSource(
                isMainFrame: true,
                originProtocol: "http",
                originHost: "localhost",
                originPort: wbPort,
                requestURL: URL(string: "http://localhost:\(wbPort)/"),
                expectedPort: wbPort,
                expectedIdePort: idePort
            ),
            "main frame open/prompt allowed"
        )
        try expect(
            CageShellPolicy.isControlledFrameSource(
                isMainFrame: false,
                originProtocol: "http",
                originHost: "localhost",
                originPort: idePort,
                requestURL: URL(string: "http://localhost:\(idePort)/?folder=/workspace"),
                expectedPort: wbPort,
                expectedIdePort: idePort
            ),
            "code-server IDE iframe open/prompt allowed"
        )
        try expect(
            !CageShellPolicy.isControlledFrameSource(
                isMainFrame: false,
                originProtocol: "https",
                originHost: "untrusted.example",
                originPort: 443,
                requestURL: URL(string: "https://untrusted.example/"),
                expectedPort: wbPort,
                expectedIdePort: idePort
            ),
            "untrusted iframe open/prompt rejected"
        )

        // Host NSOpenPanel is restricted strictly to the trusted workbench main frame.
        try expect(
            CageShellPolicy.isAllowedOpenPanelSource(
                isMainFrame: true,
                originProtocol: "http",
                originHost: "localhost",
                originPort: wbPort,
                expectedPort: wbPort
            ),
            "trusted workbench main frame allowed to open host file panel"
        )
        try expect(
            !CageShellPolicy.isAllowedOpenPanelSource(
                isMainFrame: false,
                originProtocol: "http",
                originHost: "localhost",
                originPort: idePort,
                expectedPort: wbPort
            ),
            "guest cross-origin IDE iframe rejected from opening host NSOpenPanel"
        )
        try expect(
            !CageShellPolicy.isAllowedOpenPanelSource(
                isMainFrame: false,
                originProtocol: "http",
                originHost: "localhost",
                originPort: wbPort,
                expectedPort: wbPort
            ),
            "same-origin subframe rejected from opening host NSOpenPanel"
        )
        try expect(
            !CageShellPolicy.isAllowedOpenPanelSource(
                isMainFrame: true,
                originProtocol: "http",
                originHost: "localhost",
                originPort: idePort,
                expectedPort: wbPort
            ),
            "mismatched port main frame rejected from opening host NSOpenPanel"
        )
        try expect(
            !CageShellPolicy.isAllowedOpenPanelSource(
                isMainFrame: true,
                originProtocol: "https",
                originHost: "localhost",
                originPort: wbPort,
                expectedPort: wbPort
            ),
            "non-http protocol rejected from opening host NSOpenPanel"
        )
        try expect(
            !CageShellPolicy.isAllowedOpenPanelSource(
                isMainFrame: true,
                originProtocol: "http",
                originHost: "localhost",
                originPort: wbPort,
                expectedPort: 0
            ),
            "unbound expectedPort rejected from opening host NSOpenPanel"
        )
    }

    static func testManualUpdateSheetModels() throws {
        let now = Date(timeIntervalSince1970: 1_700_000_000)

        // 1. Offline / proxy waiting phase must display network/proxy explanation, never fall into default idle
        let waiting = CageShellPolicy.manualUpdateSheetModel(
            state: [
                "phase": "waiting",
                "currentVersion": "0.10.0",
                "message": "主机网络无法连接更新源，LadyBox 代理也不可用：尚未配置代理",
            ],
            hasPreparedUpdate: false,
            now: now
        )
        try expect(waiting.title == "等待网络连接", "waiting phase title")
        try expect(waiting.detail.contains("代理"), "waiting phase preserves proxy explanation")
        try expect(waiting.primaryAction == .check && waiting.primaryTitle == "重新检查", "waiting phase offers re-check")

        let waitingFallback = CageShellPolicy.manualUpdateSheetModel(
            state: ["phase": "waiting", "currentVersion": "0.10.0", "message": ""],
            hasPreparedUpdate: false,
            now: now
        )
        try expect(waitingFallback.title == "等待网络连接" && waitingFallback.detail.contains("代理"), "waiting phase fallback mentions proxy")

        // 2. Failed with prepared update must retry via install (preventing check deadlock)
        let failedPrepared = CageShellPolicy.manualUpdateSheetModel(
            state: ["phase": "failed", "currentVersion": "0.10.0", "message": "未获得安装权限，原应用已保留"],
            hasPreparedUpdate: true,
            now: now
        )
        try expect(failedPrepared.title == "安装更新失败", "failed prepared title")
        try expect(failedPrepared.primaryAction == .install && failedPrepared.primaryTitle == "重试安装", "failed prepared retries install instead of deadlocked check")

        // 3. Failed without prepared update retries check
        let failedUnprepared = CageShellPolicy.manualUpdateSheetModel(
            state: ["phase": "failed", "currentVersion": "0.10.0", "message": "连接超时"],
            hasPreparedUpdate: false,
            now: now
        )
        try expect(failedUnprepared.title == "检查更新失败", "failed unprepared title")
        try expect(failedUnprepared.primaryAction == .check && failedUnprepared.primaryTitle == "重试", "failed unprepared retries check")

        // 4. Cooling down failure shows dismiss only
        let retryAt = ISO8601DateFormatter().string(from: now.addingTimeInterval(600))
        let cooling = CageShellPolicy.manualUpdateSheetModel(
            state: ["phase": "failed", "currentVersion": "0.10.0", "message": "受限", "retryAt": retryAt],
            hasPreparedUpdate: true,
            now: now
        )
        try expect(cooling.title == "暂时无法检查更新" && cooling.primaryAction == .dismiss, "cooldown blocks immediate retry")
    }

    static func testZoomAndReconnectNonce() throws {
        try expect(CageShellPolicy.nextPageZoom(current: 1.0, deltaSteps: 1) == 1.1, "zoom in step")
        try expect(CageShellPolicy.nextPageZoom(current: 1.0, deltaSteps: -1) == 0.9, "zoom out step")
        try expect(CageShellPolicy.nextPageZoom(current: 1.95, deltaSteps: 1) == 2.0, "zoom in upper clamp")
        try expect(CageShellPolicy.nextPageZoom(current: 0.55, deltaSteps: -1) == 0.5, "zoom out lower clamp")

        let base = URL(string: "http://localhost:41234/?launch=abc#secret-ticket")!
        let first = CageShellPolicy.navigationURLWithNonce(base, nonce: "1111222233334444")
        let second = CageShellPolicy.navigationURLWithNonce(first, nonce: "aaaa-bbbb-cccc-dddd")
        try expect(first.fragment == "secret-ticket", "nonce preserves launch ticket fragment")
        try expect(first.absoluteString.contains("launch=abc"), "nonce preserves launch query")
        try expect(first.absoluteString.contains("_lb_nonce=111122223333"), "nonce added to URL")
        try expect(second.absoluteString != first.absoluteString, "subsequent reconnect produces unique URL to avoid fragment no-op")
        try expect(second.absoluteString.components(separatedBy: "_lb_nonce=").count == 2, "nonce replaces prior nonce without duplication")
    }

    static func testTitlebarDragAndUndoRedoForwarding() throws {
        // 1. Validate bootstrapUserScript drag exclusion for .modal-scrim and [data-macos-no-drag]
        guard let ctx = JSContext() else {
            throw CageUpdateError("Failed to create JSContext for titlebar drag test")
        }
        var jsError: String?
        ctx.exceptionHandler = { _, exc in jsError = exc?.toString() }
        ctx.evaluateScript("""
        var __gestures = [];
        var __docListeners = {};
        var __winListeners = {};
        globalThis.Element = function Element(selectors) {
          this._selectors = selectors || [];
        };
        globalThis.Element.prototype.closest = function(sel) {
          const parts = sel.split(',').map(s => s.trim());
          return this._selectors.some(s => parts.includes(s)) ? this : null;
        };
        globalThis.document = {
          documentElement: { dataset: {} },
          addEventListener(type, fn) {
            (__docListeners[type] = __docListeners[type] || []).push(fn);
          }
        };
        globalThis.window = {
          webkit: { messageHandlers: { cageTitlebar: { postMessage(m) { __gestures.push(m.gesture); } } } },
          addEventListener(type, fn) {
            (__winListeners[type] = __winListeners[type] || []).push(fn);
          },
          removeEventListener(type, fn) {
            __winListeners[type] = (__winListeners[type] || []).filter(f => f !== fn);
          }
        };
        function simulateDrag(selectors, clientY) {
          __gestures = [];
          let prevented = false;
          const down = {
            button: 0, ctrlKey: false, metaKey: false, altKey: false, defaultPrevented: false,
            detail: 1, screenX: 100, screenY: 20, clientY: clientY,
            target: new Element(selectors),
            preventDefault() { prevented = true; }
          };
          for (const fn of (__docListeners.mousedown || [])) fn(down);
          for (const fn of (__winListeners.mousemove || []).slice()) fn({ screenX: 112, screenY: 20 });
          for (const fn of (__winListeners.mouseup || []).slice()) fn({});
          return { prevented, gestures: __gestures.slice() };
        }
        """)
        ctx.evaluateScript(CageShellPolicy.makeBootstrapUserScript(initialTranslucent: true))
        try expect(jsError == nil, "bootstrapUserScript executed cleanly: \(jsError ?? "")")
        try expect(ctx.evaluateScript("window.cageNativeIMEAvailable")?.toBool() == true, "cageNativeIMEAvailable set")
        try expect(ctx.evaluateScript("window.cageNativeDownloadAvailable")?.toBool() == true, "cageNativeDownloadAvailable set")
        try expect(ctx.evaluateScript("document.documentElement.dataset.translucent")?.toString() == "true", "initial translucent dataset seeded")

        // Clicking top of .modal-scrim or [data-macos-no-drag] at clientY=10 must NOT start window drag
        try expect(ctx.evaluateScript("simulateDrag(['.modal-scrim'], 10).gestures.length")?.toInt32() == 0, ".modal-scrim excluded from titlebar drag")
        try expect(ctx.evaluateScript("simulateDrag(['[data-macos-no-drag]'], 10).gestures.length")?.toInt32() == 0, "[data-macos-no-drag] excluded from titlebar drag")
        try expect(ctx.evaluateScript("simulateDrag(['.macos-titlebar-no-drag'], 10).gestures.length")?.toInt32() == 0, ".macos-titlebar-no-drag excluded from titlebar drag")
        try expect(ctx.evaluateScript("simulateDrag(['button'], 10).gestures.length")?.toInt32() == 0, "button excluded from titlebar drag")
        try expect(ctx.evaluateScript("simulateDrag(['.workbench-topbar'], 20).gestures[0]")?.toString() == "drag", ".workbench-topbar triggers drag")

        // 2. Validate CageWebView forwarded undo/redo event tracking, mouse-event safety,
        // direct performKeyEquivalent interception, and CageKeyEquivalentMenu bounce handling
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 300), styleMask: [.titled], backing: .buffered, defer: false)
        let webView = CageWebView(frame: window.contentView!.bounds, configuration: WKWebViewConfiguration())
        window.contentView!.addSubview(webView)
        window.makeFirstResponder(webView)
        try expect(webView.isHoldingFirstResponder, "CageWebView recognizes itself as first responder")

        var nativeUndoRedoCalls: [String] = []
        webView.onNativeUndoRedoForTesting = { command in
            nativeUndoRedoCalls.append(command)
        }

        // Non-keyDown events (e.g. menu bar mouse click) must never crash on keyCode or synthesize fake keyDowns.
        let mouseUp = NSEvent.mouseEvent(
            with: .leftMouseUp, location: .zero, modifierFlags: [], timestamp: 499.0,
            windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 0
        )!
        try expect(CageWebView.forwardedEditKeyID(for: mouseUp) == nil, "mouse event has no forwarded key ID")
        try expect(!webView.consumeForwardedEditEvent(mouseUp), "mouse event never matches forwarded key events")
        try expect(webView.forwardUndoRedoKeyEquivalent(command: "undo", originalEvent: mouseUp), "menu mouse undo invokes native path directly")
        try expect(webView.forwardUndoRedoKeyEquivalent(command: "redo", originalEvent: nil), "nil-event redo invokes native path directly")
        try expect(nativeUndoRedoCalls == ["undo", "redo"], "non-keyDown triggers execute native undo/redo directly without synthesizing keyDown")

        let cmdZ1 = NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: [.command], timestamp: 500.25,
            windowNumber: window.windowNumber, context: nil, characters: "z",
            charactersIgnoringModifiers: "z", isARepeat: false, keyCode: 6
        )!
        let cmdZ2 = NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: [.command], timestamp: 500.50,
            windowNumber: window.windowNumber, context: nil, characters: "z",
            charactersIgnoringModifiers: "z", isARepeat: false, keyCode: 6
        )!
        let shiftCmdZ = NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: [.command, .shift], timestamp: 500.75,
            windowNumber: window.windowNumber, context: nil, characters: "Z",
            charactersIgnoringModifiers: "z", isARepeat: false, keyCode: 6
        )!

        // Direct event-parameter interception on CageWebView.performKeyEquivalent (independent of NSApp.currentEvent).
        nativeUndoRedoCalls.removeAll()
        _ = webView.forwardUndoRedoKeyEquivalent(command: "undo", originalEvent: cmdZ1)
        try expect(!webView.consumeForwardedEditEvent(cmdZ2), "distinct rapid Cmd+Z timestamp is not mistaken for re-entry")
        try expect(webView.performKeyEquivalent(with: cmdZ1), "CageWebView.performKeyEquivalent intercepts bounced Cmd+Z directly via event parameter")
        try expect(nativeUndoRedoCalls == ["undo"], "bounced Cmd+Z invokes native undo once")
        try expect(!webView.consumeForwardedEditEvent(cmdZ1), "consumed Cmd+Z event is not matched twice")

        // Menu-level bounce interception & activeKeyEquivalentEvent binding on CageKeyEquivalentMenu.
        final class MenuActionSpy: NSObject {
            weak var menu: CageKeyEquivalentMenu?
            var capturedEvents: [NSEvent?] = []
            @objc func onRedo() {
                capturedEvents.append(menu?.activeKeyEquivalentEvent)
            }
        }
        let spy = MenuActionSpy()
        let mainMenu = CageKeyEquivalentMenu()
        let editMenuItem = NSMenuItem()
        let editSubmenu = NSMenu(title: "Edit")
        let redoItem = editSubmenu.addItem(withTitle: "Redo", action: #selector(MenuActionSpy.onRedo), keyEquivalent: "z")
        redoItem.keyEquivalentModifierMask = [.command, .shift]
        redoItem.target = spy
        editMenuItem.submenu = editSubmenu
        mainMenu.addItem(editMenuItem)
        spy.menu = mainMenu
        mainMenu.onPerformKeyEquivalent = { event in
            guard let command = webView.consumeForwardedEditCommand(for: event) else { return false }
            webView.performNativeUndoRedo(command: command)
            return true
        }

        nativeUndoRedoCalls.removeAll()
        _ = webView.forwardUndoRedoKeyEquivalent(command: "redo", originalEvent: shiftCmdZ)
        try expect(mainMenu.performKeyEquivalent(with: shiftCmdZ), "CageKeyEquivalentMenu intercepts bounced Shift+Cmd+Z via event parameter")
        try expect(nativeUndoRedoCalls == ["redo"], "bounced Shift+Cmd+Z invokes native redo without re-entering edit action")
        try expect(spy.capturedEvents.isEmpty, "bounced Shift+Cmd+Z does not re-trigger menu selector")

        // Non-bounced key equivalent dispatches to menu selector with exact activeKeyEquivalentEvent.
        let freshRedo = NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: [.command, .shift], timestamp: 501.25,
            windowNumber: window.windowNumber, context: nil, characters: "Z",
            charactersIgnoringModifiers: "z", isARepeat: false, keyCode: 6
        )!
        try expect(mainMenu.performKeyEquivalent(with: freshRedo), "fresh Shift+Cmd+Z invokes menu action")
        try expect(spy.capturedEvents.count == 1 && spy.capturedEvents[0] === freshRedo, "menu action observes exact dispatched NSEvent")
        try expect(mainMenu.activeKeyEquivalentEvent == nil, "activeKeyEquivalentEvent cleared after menu dispatch")
    }

    static func testOpenProjectPathDispatchFallback() throws {
        let projectPath = "/Users/dev/my 'project'\u{2028}folder"
        guard let script = CageShellPolicy.openProjectPathDispatchScript(for: projectPath) else {
            throw CageUpdateError("Failed to build openProjectPathDispatchScript")
        }

        // Case 1: listener consumes window.__cagePendingOpenProjectPath -> must NOT call cageNativeAction('openProject')
        do {
            guard let ctx = JSContext() else { throw CageUpdateError("JSContext failed") }
            var jsError: String?
            ctx.exceptionHandler = { _, exc in jsError = exc?.toString() }
            ctx.evaluateScript("""
            var __receivedPath = '';
            var __fallbackActions = [];
            globalThis.CustomEvent = function CustomEvent(type, init) {
              this.type = type;
              this.detail = init ? init.detail : null;
            };
            globalThis.window = {
              dispatchEvent(evt) {
                if (evt.type === 'cage-open-project-path') {
                  __receivedPath = evt.detail.path;
                  window.__cagePendingOpenProjectPath = '';
                }
              },
              cageNativeAction(action) {
                __fallbackActions.push(action);
              }
            };
            """)
            ctx.evaluateScript(script)
            try expect(jsError == nil, "consumed open-project script ran cleanly: \(jsError ?? "")")
            try expect(ctx.objectForKeyedSubscript("__receivedPath")?.toString() == projectPath, "listener received exact project path")
            let fallbackCount = ctx.evaluateScript("__fallbackActions.length")?.toInt32() ?? -1
            try expect(fallbackCount == 0, "consumed open-project path does not re-trigger cageNativeAction('openProject')")
        }

        // Case 2: no listener consumes __cagePendingOpenProjectPath -> falls back to cageNativeAction('openProject')
        do {
            guard let ctx = JSContext() else { throw CageUpdateError("JSContext failed") }
            var jsError: String?
            ctx.exceptionHandler = { _, exc in jsError = exc?.toString() }
            ctx.evaluateScript("""
            var __fallbackActions = [];
            var __pathSeenByFallback = '';
            globalThis.CustomEvent = function CustomEvent(type, init) {
              this.type = type;
              this.detail = init ? init.detail : null;
            };
            globalThis.window = {
              dispatchEvent() {},
              cageNativeAction(action) {
                __fallbackActions.push(action);
                __pathSeenByFallback = window.__cagePendingOpenProjectPath || '';
              }
            };
            """)
            ctx.evaluateScript(script)
            try expect(jsError == nil, "fallback open-project script ran cleanly: \(jsError ?? "")")
            let fallbackAction = ctx.evaluateScript("__fallbackActions.join(',')")?.toString() ?? ""
            try expect(fallbackAction == "openProject", "unconsumed open-project path falls back to cageNativeAction('openProject')")
            try expect(ctx.objectForKeyedSubscript("__pathSeenByFallback")?.toString() == projectPath, "fallback action sees pending project path")
        }
    }

    static func testManualUpdateSheetDismissOrdering() throws {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 480, height: 320),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        let sheet1 = NSPanel(
            contentRect: NSRect(x: 0, y: 0, width: 260, height: 120),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        let sheet2 = NSPanel(
            contentRect: NSRect(x: 0, y: 0, width: 260, height: 120),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        let presenter = CageWindowSheetPresenter()

        // Dismiss when idle runs completion immediately.
        var idleRan = false
        presenter.dismiss(sheet1, on: window) { idleRan = true }
        try expect(idleRan, "dismiss on non-presented sheet executes completion immediately")

        // Present sheet1 and queue two dismiss completions; both must wait until attachedSheet == nil.
        try expect(presenter.present(sheet1, on: window), "first sheet presented")
        try expect(presenter.isPresented && presenter.isActive, "presenter reports active sheet")
        try expect(window.attachedSheet === sheet1, "window attached first sheet")
        try expect(!presenter.present(sheet2, on: window), "cannot present overlapping sheet while first is active")

        var callbackOrder: [Int] = []
        var sawNilAttachedSheet = false
        var secondSheetAttached = false
        var secondSheetCompleted = false
        presenter.dismiss(sheet1, on: window) {
            callbackOrder.append(1)
            sawNilAttachedSheet = (window.attachedSheet == nil && !presenter.isPresented)
            window.beginSheet(sheet2) { _ in
                secondSheetCompleted = true
            }
            secondSheetAttached = (window.attachedSheet === sheet2)
            window.endSheet(sheet2)
        }
        presenter.dismiss(sheet1, on: window) {
            callbackOrder.append(2)
        }

        let deadline = Date().addingTimeInterval(2.0)
        while (callbackOrder.count < 2 || !secondSheetCompleted) && Date() < deadline {
            RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
        }
        try expect(callbackOrder == [1, 2], "queued dismiss callbacks executed in order")
        try expect(sawNilAttachedSheet, "afterDismiss callback observed attachedSheet == nil")
        try expect(secondSheetAttached && secondSheetCompleted, "chained stop-confirmation sheet presented cleanly after dismiss")
    }

    static func testNativeDownloadEventAndBackgroundFinalize() throws {
        // 1. Validate cage-native-download payload includes both renamed filename and original suggestedFilename.
        guard let savedScript = CageShellPolicy.nativeDownloadDispatchScript(
            status: "saved",
            filename: "my-renamed-card.png",
            suggestedFilename: "ladybox-status-card.png"
        ) else {
            throw CageUpdateError("Failed to generate saved native download script")
        }
        guard let failedScript = CageShellPolicy.nativeDownloadDispatchScript(
            status: "failed",
            filename: "my-renamed-card.png",
            suggestedFilename: "ladybox-status-card.png",
            error: "磁盘空间不足"
        ) else {
            throw CageUpdateError("Failed to generate failed native download script")
        }
        guard let ctx = JSContext() else {
            throw CageUpdateError("Failed to create JSContext for download event test")
        }
        var jsError: String?
        ctx.exceptionHandler = { _, exc in jsError = exc?.toString() }
        ctx.evaluateScript("""
        var __events = [];
        globalThis.CustomEvent = function CustomEvent(type, init) {
          this.type = type;
          this.detail = init ? init.detail : null;
        };
        globalThis.window = {
          dispatchEvent(evt) {
            __events.push({ type: evt.type, detail: evt.detail });
          }
        };
        """)
        ctx.evaluateScript(savedScript)
        ctx.evaluateScript(failedScript)
        try expect(jsError == nil, "native download scripts executed cleanly: \(jsError ?? "")")
        try expect(ctx.evaluateScript("__events[0].type")?.toString() == "cage-native-download", "saved event type matches")
        try expect(ctx.evaluateScript("__events[0].detail.status")?.toString() == "saved", "saved status matches")
        try expect(ctx.evaluateScript("__events[0].detail.filename")?.toString() == "my-renamed-card.png", "saved final filename matches")
        try expect(ctx.evaluateScript("__events[0].detail.suggestedFilename")?.toString() == "ladybox-status-card.png", "saved suggestedFilename preserved across rename")
        try expect(ctx.evaluateScript("__events[1].detail.status")?.toString() == "failed", "failed status matches")
        try expect(ctx.evaluateScript("__events[1].detail.suggestedFilename")?.toString() == "ladybox-status-card.png", "failed suggestedFilename preserved")
        try expect(ctx.evaluateScript("__events[1].detail.error")?.toString() == "磁盘空间不足", "failed error preserved")

        // 2. Validate background finalizeDownloadedFileAsync (fresh save + overwrite + staging cleanup + main-thread callback).
        let tempRoot = FileManager.default.temporaryDirectory
            .appendingPathComponent("cage-download-test-\(UUID().uuidString)", isDirectory: true)
        try CageUpdateFiles.privateDirectory(tempRoot)
        defer { try? FileManager.default.removeItem(at: tempRoot) }

        let targetURL = tempRoot.appendingPathComponent("renamed-output.png")
        for (round, payload) in [(1, Data("png-bytes-v1".utf8)), (2, Data("png-bytes-v2-overwrite".utf8))] {
            let stagingDir = tempRoot.appendingPathComponent("stage-\(round)", isDirectory: true)
            try CageUpdateFiles.privateDirectory(stagingDir)
            let stagingURL = stagingDir.appendingPathComponent("renamed-output.png")
            try payload.write(to: stagingURL)

            var done = false
            var callbackOnMain = false
            var callbackError: Error?
            CageShellPolicy.finalizeDownloadedFileAsync(from: stagingURL, to: targetURL, stagingDir: stagingDir) { error in
                callbackOnMain = Thread.isMainThread
                callbackError = error
                done = true
            }
            let deadline = Date().addingTimeInterval(3.0)
            while !done && Date() < deadline {
                RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
            }
            try expect(done, "background download finalize completed (round \(round))")
            try expect(callbackOnMain, "download finalize callback returned on main thread (round \(round))")
            try expect(callbackError == nil, "download finalize succeeded without error (round \(round))")
            let actualData = try Data(contentsOf: targetURL)
            try expect(actualData == payload, "finalized file content matches (round \(round))")
            try expect(!FileManager.default.fileExists(atPath: stagingDir.path), "staging directory cleaned up off main thread (round \(round))")
        }
    }

    static func testWindowTitleAndConnectionValidation() throws {
        // 1. Window title normalization
        try expect(CageShellPolicy.normalizedWindowTitle(webTitle: nil, controllerNeedsUpdate: false) == nil, "nil web title ignored")
        try expect(CageShellPolicy.normalizedWindowTitle(webTitle: "   \n ", controllerNeedsUpdate: false) == nil, "blank web title ignored")
        try expect(
            CageShellPolicy.normalizedWindowTitle(webTitle: "实测终端_中文名 · LadyBox", controllerNeedsUpdate: false) == "实测终端_中文名 · LadyBox",
            "Chinese terminal title preserved"
        )
        try expect(
            CageShellPolicy.normalizedWindowTitle(webTitle: "my-app · LadyBox", controllerNeedsUpdate: true) == "my-app · LadyBox（更新待完成）",
            "pending update suffix appended when needed"
        )
        try expect(
            CageShellPolicy.normalizedWindowTitle(webTitle: "LadyBox（更新待完成）", controllerNeedsUpdate: true) == "LadyBox（更新待完成）",
            "pending update suffix not duplicated"
        )
        let longTitle = String(repeating: "A", count: 250)
        try expect(
            CageShellPolicy.normalizedWindowTitle(webTitle: longTitle, controllerNeedsUpdate: false)?.count == 200,
            "overly long window title clamped"
        )

        // 2. Connection ID validation & sanitization (no CLI flag injection)
        try expect(CageShellPolicy.validatedConnectionID("local") == "local", "local connection valid")
        try expect(CageShellPolicy.validatedConnectionID("remote-conn_01:host.2") == "remote-conn_01:host.2", "remote connection ID valid")
        for invalid in [nil, "", "   ", "disconnected", "--flag", "-x", "../etc/passwd", "conn with space", "conn\nnext", String(repeating: "a", count: 129)] as [String?] {
            try expect(CageShellPolicy.validatedConnectionID(invalid) == nil, "invalid connection ID rejected: \(invalid ?? "nil")")
            try expect(CageShellPolicy.sanitizedConnectionID(invalid) == "local", "invalid connection ID falls back to local: \(invalid ?? "nil")")
        }
    }

    static func testPassthroughAndZoomRouting() throws {
        func runAsyncScript(_ body: String, setup: String, actionArg: String) throws -> JSValue? {
            guard let ctx = JSContext() else {
                throw CageUpdateError("Failed to create JSContext for routing test")
            }
            var jsError: String?
            ctx.exceptionHandler = { _, exc in jsError = exc?.toString() }
            ctx.evaluateScript("""
            var __result = undefined;
            var __done = false;
            \(setup)
            """)
            if let jsError {
                throw CageUpdateError("Routing test setup failed: \(jsError)")
            }
            let wrapped = """
            (async (action) => {
            \(body)
            })(\(String(data: try JSONSerialization.data(withJSONObject: [actionArg]), encoding: .utf8)!)[0]).then(
              (v) => { __result = v; __done = true; },
              (e) => { __result = 'ERROR:' + e; __done = true; }
            );
            """
            ctx.evaluateScript(wrapped)
            if let jsError {
                throw CageUpdateError("Routing script threw: \(jsError)")
            }
            let deadline = Date().addingTimeInterval(2.0)
            while ctx.objectForKeyedSubscript("__done")?.toBool() != true && Date() < deadline {
                RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
            }
            try expect(ctx.objectForKeyedSubscript("__done")?.toBool() == true, "routing script settled")
            if let jsError {
                throw CageUpdateError("Routing script exception: \(jsError)")
            }
            return ctx.objectForKeyedSubscript("__result")
        }

        // 1. passthroughActionScript
        let passthroughFalse = try runAsyncScript(
            CageShellPolicy.passthroughActionScript,
            setup: "globalThis.window = { cageNativeAction: async () => false };",
            actionArg: "closeTab"
        )
        try expect(passthroughFalse?.toBool() == false, "explicit false requests native key passthrough")

        let passthroughTrue = try runAsyncScript(
            CageShellPolicy.passthroughActionScript,
            setup: "globalThis.window = { cageNativeAction: async () => true };",
            actionArg: "closeTab"
        )
        try expect(passthroughTrue?.toBool() == true, "explicit true marks action handled")

        let passthroughUndef = try runAsyncScript(
            CageShellPolicy.passthroughActionScript,
            setup: "globalThis.window = { cageNativeAction: async () => undefined };",
            actionArg: "newTab"
        )
        try expect(passthroughUndef?.toBool() == true, "undefined return remains backwards-compatible handled")

        let passthroughRejected = try runAsyncScript(
            CageShellPolicy.passthroughActionScript,
            setup: "globalThis.window = { cageNativeAction: async () => { throw new Error('boom'); } };",
            actionArg: "closeTab"
        )
        try expect(passthroughRejected?.toBool() == true, "rejected promise fails safe as handled")

        // 2. zoomActionRouteScript
        let zoomHandled = try runAsyncScript(
            CageShellPolicy.zoomActionRouteScript,
            setup: "globalThis.window = { cageNativeAction: async () => true }; globalThis.document = { activeElement: null };",
            actionArg: "zoomIn"
        )
        try expect(zoomHandled?.toString() == "handled", "zoom handled by frontend returns handled")

        let zoomTerminal = try runAsyncScript(
            CageShellPolicy.zoomActionRouteScript,
            setup: "globalThis.window = { cageNativeAction: async () => false }; globalThis.document = { activeElement: { closest: (sel) => sel === '.xterm' ? {} : null } };",
            actionArg: "zoomIn"
        )
        try expect(zoomTerminal?.toString() == "terminal", "focused xterm routes zoom to terminal")

        let zoomResetTerminal = try runAsyncScript(
            CageShellPolicy.zoomActionRouteScript,
            setup: "globalThis.window = { cageNativeAction: async () => false }; globalThis.document = { activeElement: { closest: (sel) => sel === '.xterm' ? {} : null } };",
            actionArg: "zoomReset"
        )
        try expect(zoomResetTerminal?.toString() == "terminal", "focused xterm routes zoomReset (Cmd+0) to terminal")

        let zoomResetPage = try runAsyncScript(
            CageShellPolicy.zoomActionRouteScript,
            setup: "globalThis.window = { cageNativeAction: async () => false }; globalThis.document = { activeElement: { closest: () => null } };",
            actionArg: "zoomReset"
        )
        try expect(zoomResetPage?.toString() == "page", "non-terminal focus routes zoomReset to page")

        let zoomPage = try runAsyncScript(
            CageShellPolicy.zoomActionRouteScript,
            setup: "globalThis.window = { cageNativeAction: async () => false }; globalThis.document = { activeElement: { closest: () => null } };",
            actionArg: "zoomOut"
        )
        try expect(zoomPage?.toString() == "page", "non-terminal focus falls back to page zoom")

        // 3. terminalZoomFallbackScript (menu-bar mouse click fallback for focused terminal)
        do {
            guard let ctx = JSContext() else { throw CageUpdateError("Failed to create JSContext for terminal fallback") }
            var jsError: String?
            ctx.exceptionHandler = { _, exc in jsError = exc?.toString() }
            ctx.evaluateScript("""
            var __dispatched = [];
            globalThis.KeyboardEvent = function KeyboardEvent(type, init) {
              this.type = type;
              Object.assign(this, init || {});
            };
            globalThis.document = {
              activeElement: {
                closest: (sel) => sel === '.xterm' ? {} : null,
                dispatchEvent(evt) { __dispatched.push(evt); return true; }
              }
            };
            """)
            try expect(ctx.evaluateScript(CageShellPolicy.terminalZoomFallbackScript(deltaSteps: 1))?.toBool() == true, "zoom-in fallback dispatched")
            try expect(ctx.evaluateScript(CageShellPolicy.terminalZoomFallbackScript(deltaSteps: -1))?.toBool() == true, "zoom-out fallback dispatched")
            try expect(ctx.evaluateScript(CageShellPolicy.terminalZoomFallbackScript(deltaSteps: 0))?.toBool() == true, "zoom-reset fallback dispatched")
            try expect(jsError == nil, "terminal zoom fallback ran cleanly: \(jsError ?? "")")
            try expect(ctx.evaluateScript("__dispatched[0].key")?.toString() == "=" && ctx.evaluateScript("__dispatched[0].metaKey")?.toBool() == true, "zoom-in dispatches Meta+=")
            try expect(ctx.evaluateScript("__dispatched[1].key")?.toString() == "-" && ctx.evaluateScript("__dispatched[1].metaKey")?.toBool() == true, "zoom-out dispatches Meta+-")
            try expect(
                ctx.evaluateScript("__dispatched[2].key")?.toString() == "0"
                    && ctx.evaluateScript("__dispatched[2].code")?.toString() == "Digit0"
                    && ctx.evaluateScript("__dispatched[2].metaKey")?.toBool() == true,
                "zoom-reset dispatches Meta+0 (Digit0)"
            )
        }

        // 4. CageWebView + CageKeyEquivalentMenu passthrough bounce protection
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 300), styleMask: [.titled], backing: .buffered, defer: false)
        let webView = CageWebView(frame: window.contentView!.bounds, configuration: WKWebViewConfiguration())
        window.contentView!.addSubview(webView)
        window.makeFirstResponder(webView)

        var forwardedEvents: [NSEvent] = []
        webView.onPassthroughKeyEquivalentForTesting = { event in
            forwardedEvents.append(event)
            return true
        }

        let mouseUp = NSEvent.mouseEvent(
            with: .leftMouseUp, location: .zero, modifierFlags: [], timestamp: 600.0,
            windowNumber: window.windowNumber, context: nil, eventNumber: 2, clickCount: 1, pressure: 0
        )!
        try expect(!webView.forwardPassthroughKeyEquivalent(originalEvent: mouseUp), "mouse click never synthesizes passthrough keyDown")
        try expect(!webView.forwardPassthroughKeyEquivalent(originalEvent: nil), "nil event never synthesizes passthrough keyDown")
        try expect(forwardedEvents.isEmpty, "no key event forwarded for mouse/nil")

        let cmdW = NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: [.command], timestamp: 601.25,
            windowNumber: window.windowNumber, context: nil, characters: "w",
            charactersIgnoringModifiers: "w", isARepeat: false, keyCode: 13
        )!
        let cmdW2 = NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: [.command], timestamp: 601.50,
            windowNumber: window.windowNumber, context: nil, characters: "w",
            charactersIgnoringModifiers: "w", isARepeat: false, keyCode: 13
        )!
        try expect(webView.forwardPassthroughKeyEquivalent(originalEvent: cmdW), "Cmd+W forwarded via passthrough hook")
        try expect(forwardedEvents.count == 1 && forwardedEvents[0] === cmdW, "exact Cmd+W event forwarded")
        try expect(!webView.consumeForwardedPassthroughEvent(cmdW2), "distinct Cmd+W timestamp not mistaken for bounce")
        try expect(webView.performKeyEquivalent(with: cmdW), "bounced Cmd+W absorbed by CageWebView without looping")
        try expect(!webView.consumeForwardedPassthroughEvent(cmdW), "consumed passthrough event not matched twice")

        // Menu-level bounce guard for Cmd+=
        final class ZoomMenuSpy: NSObject {
            var count = 0
            @objc func onZoomIn() { count += 1 }
        }
        let spy = ZoomMenuSpy()
        let menu = CageKeyEquivalentMenu()
        let viewItem = NSMenuItem()
        let viewSubmenu = NSMenu(title: "View")
        let eqItem = viewSubmenu.addItem(withTitle: "Zoom In", action: #selector(ZoomMenuSpy.onZoomIn), keyEquivalent: "=")
        eqItem.keyEquivalentModifierMask = [.command]
        eqItem.target = spy
        viewItem.submenu = viewSubmenu
        menu.addItem(viewItem)
        menu.onPerformKeyEquivalent = { event in
            webView.consumeForwardedPassthroughEvent(event)
        }

        let cmdEq = NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: [.command], timestamp: 602.0,
            windowNumber: window.windowNumber, context: nil, characters: "=",
            charactersIgnoringModifiers: "=", isARepeat: false, keyCode: 24
        )!
        try expect(webView.forwardPassthroughKeyEquivalent(originalEvent: cmdEq), "Cmd+= forwarded")
        try expect(menu.performKeyEquivalent(with: cmdEq), "CageKeyEquivalentMenu absorbs bounced Cmd+=")
        try expect(spy.count == 0, "bounced Cmd+= does not re-enter menu selector")

        // 5. CageWebView pre-super Cmd+W / Cmd+T interception & bounce isolation
        let cmdTCaps = NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: [.command, .capsLock], timestamp: 603.0,
            windowNumber: window.windowNumber, context: nil, characters: "T",
            charactersIgnoringModifiers: "T", isARepeat: false, keyCode: 17
        )!
        let cmdShiftW = NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: [.command, .shift], timestamp: 603.2,
            windowNumber: window.windowNumber, context: nil, characters: "W",
            charactersIgnoringModifiers: "W", isARepeat: false, keyCode: 13
        )!
        let cmdShiftT = NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: [.command, .shift], timestamp: 603.4,
            windowNumber: window.windowNumber, context: nil, characters: "T",
            charactersIgnoringModifiers: "T", isARepeat: false, keyCode: 17
        )!
        let cmdOptW = NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: [.command, .option], timestamp: 603.6,
            windowNumber: window.windowNumber, context: nil, characters: "w",
            charactersIgnoringModifiers: "w", isARepeat: false, keyCode: 13
        )!
        let cmdK = NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: [.command], timestamp: 603.8,
            windowNumber: window.windowNumber, context: nil, characters: "k",
            charactersIgnoringModifiers: "k", isARepeat: false, keyCode: 40
        )!
        try expect(CageWebView.interceptedTabShortcutAction(for: cmdW) == "closeTab", "plain Cmd+W maps to closeTab")
        try expect(CageWebView.interceptedTabShortcutAction(for: cmdTCaps) == "newTab", "Cmd+T with CapsLock maps to newTab")
        try expect(CageWebView.interceptedTabShortcutAction(for: cmdShiftW) == nil, "Cmd+Shift+W (closeWindow) is never intercepted as closeTab")
        try expect(CageWebView.interceptedTabShortcutAction(for: cmdShiftT) == nil, "Cmd+Shift+T is not intercepted as newTab")
        try expect(CageWebView.interceptedTabShortcutAction(for: cmdOptW) == nil, "Cmd+Option+W is not intercepted")
        try expect(CageWebView.interceptedTabShortcutAction(for: cmdK) == nil, "Cmd+K is not intercepted")
        try expect(CageWebView.interceptedTabShortcutAction(for: mouseUp) == nil, "mouse event is not intercepted")

        var intercepted: [(action: String, event: NSEvent)] = []
        var allowIntercept = true
        webView.onInterceptKeyEquivalent = { action, event in
            guard allowIntercept else { return false }
            intercepted.append((action, event))
            return true
        }
        defer { webView.onInterceptKeyEquivalent = nil }

        let cmdWFresh = NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: [.command], timestamp: 604.0,
            windowNumber: window.windowNumber, context: nil, characters: "w",
            charactersIgnoringModifiers: "w", isARepeat: false, keyCode: 13
        )!
        let cmdWFresh2 = NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: [.command], timestamp: 604.5,
            windowNumber: window.windowNumber, context: nil, characters: "w",
            charactersIgnoringModifiers: "w", isARepeat: false, keyCode: 13
        )!

        // Fresh Cmd+W and Cmd+T are intercepted before reaching WKWebView super / nested iframes.
        try expect(webView.performKeyEquivalent(with: cmdWFresh), "fresh Cmd+W intercepted before super")
        try expect(intercepted.count == 1 && intercepted[0].action == "closeTab" && intercepted[0].event === cmdWFresh, "fresh Cmd+W routed to closeTab")
        try expect(webView.performKeyEquivalent(with: cmdTCaps), "fresh Cmd+T intercepted before super")
        try expect(intercepted.count == 2 && intercepted[1].action == "newTab" && intercepted[1].event === cmdTCaps, "fresh Cmd+T routed to newTab")

        // Cmd+Shift+W is NOT intercepted by CageWebView's tab interceptor.
        _ = webView.performKeyEquivalent(with: cmdShiftW)
        try expect(intercepted.count == 2, "Cmd+Shift+W bypasses tab interceptor")

        // IDE-mode passthrough: forwarding cmdWFresh delivers via super/hook without re-intercepting,
        // and any bounce back to performKeyEquivalent is absorbed by consumeForwardedPassthroughEvent.
        forwardedEvents.removeAll()
        try expect(webView.forwardPassthroughKeyEquivalent(originalEvent: cmdWFresh), "IDE passthrough forwards Cmd+W to super")
        try expect(forwardedEvents.count == 1 && forwardedEvents[0] === cmdWFresh, "forwarded exact Cmd+W")
        try expect(webView.performKeyEquivalent(with: cmdWFresh), "bounced passthrough Cmd+W absorbed before interceptor")
        try expect(intercepted.count == 2, "bounced passthrough Cmd+W does not re-trigger interceptor")

        // A subsequent distinct Cmd+W press is intercepted normally.
        try expect(webView.performKeyEquivalent(with: cmdWFresh2), "subsequent distinct Cmd+W intercepted")
        try expect(intercepted.count == 3 && intercepted[2].event === cmdWFresh2, "distinct Cmd+W routed to closeTab")

        // Key-repeat Cmd+W / Cmd+T must be consumed directly without dispatching repeated IPC actions.
        let cmdWRepeat = NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: [.command], timestamp: 604.6,
            windowNumber: window.windowNumber, context: nil, characters: "w",
            charactersIgnoringModifiers: "w", isARepeat: true, keyCode: 13
        )!
        let cmdTRepeat = NSEvent.keyEvent(
            with: .keyDown, location: .zero, modifierFlags: [.command], timestamp: 604.7,
            windowNumber: window.windowNumber, context: nil, characters: "t",
            charactersIgnoringModifiers: "t", isARepeat: true, keyCode: 17
        )!
        forwardedEvents.removeAll()
        try expect(webView.performKeyEquivalent(with: cmdWRepeat), "repeated Cmd+W consumed directly")
        try expect(webView.performKeyEquivalent(with: cmdTRepeat), "repeated Cmd+T consumed directly")
        try expect(intercepted.count == 3, "repeated Cmd+W / Cmd+T never trigger onInterceptKeyEquivalent")
        try expect(forwardedEvents.isEmpty, "repeated Cmd+W / Cmd+T never forward to super")

        // Hidden webView or unfocused webView or modal-sheet-blocked interceptor does not intercept.
        webView.isHidden = true
        _ = webView.performKeyEquivalent(with: cmdWFresh2)
        try expect(intercepted.count == 3, "hidden webView does not intercept Cmd+W")
        webView.isHidden = false

        window.makeFirstResponder(nil)
        _ = webView.performKeyEquivalent(with: cmdWFresh2)
        try expect(intercepted.count == 3, "unfocused webView does not intercept Cmd+W")
        window.makeFirstResponder(webView)

        allowIntercept = false
        _ = webView.performKeyEquivalent(with: cmdWFresh2)
        try expect(intercepted.count == 3, "guard-rejected interceptor (e.g. sheet open) does not record closeTab")
    }

    static func testCloseWindowAndDeferredActionGuards() throws {
        // closeWindow (Cmd+Shift+W) must require visible window, no attached sheet, and no open native file panel.
        try expect(
            CageShellPolicy.canCloseWindow(windowVisible: true, canPresentWindowSheet: true, nativeFilePanelOpen: false),
            "visible window without sheet or file panel can close"
        )
        try expect(
            !CageShellPolicy.canCloseWindow(windowVisible: false, canPresentWindowSheet: true, nativeFilePanelOpen: false),
            "hidden window cannot close via closeWindow"
        )
        try expect(
            !CageShellPolicy.canCloseWindow(windowVisible: true, canPresentWindowSheet: false, nativeFilePanelOpen: false),
            "window with attached sheet cannot close via closeWindow"
        )
        try expect(
            !CageShellPolicy.canCloseWindow(windowVisible: true, canPresentWindowSheet: true, nativeFilePanelOpen: true),
            "window with open native file panel cannot close via closeWindow"
        )

        // Deferred callAsyncJavaScript callbacks must verify the webView is still visible, in a key window, and focused.
        try expect(
            CageShellPolicy.canDispatchDeferredWebViewAction(
                webViewHidden: false,
                windowVisible: true,
                windowKey: true,
                holdingFirstResponder: true
            ),
            "visible key focused webView allows deferred action dispatch"
        )
        try expect(
            !CageShellPolicy.canDispatchDeferredWebViewAction(
                webViewHidden: true,
                windowVisible: true,
                windowKey: true,
                holdingFirstResponder: true
            ),
            "hidden webView blocks deferred action dispatch"
        )
        try expect(
            !CageShellPolicy.canDispatchDeferredWebViewAction(
                webViewHidden: false,
                windowVisible: false,
                windowKey: true,
                holdingFirstResponder: true
            ),
            "closed/hidden window blocks deferred action dispatch"
        )
        try expect(
            !CageShellPolicy.canDispatchDeferredWebViewAction(
                webViewHidden: false,
                windowVisible: true,
                windowKey: false,
                holdingFirstResponder: true
            ),
            "non-key window (e.g. switched app or sheet) blocks deferred action dispatch"
        )
        try expect(
            !CageShellPolicy.canDispatchDeferredWebViewAction(
                webViewHidden: false,
                windowVisible: true,
                windowKey: true,
                holdingFirstResponder: false
            ),
            "unfocused webView blocks deferred action dispatch"
        )

        // Zoom routing: page zoom works even when CageNativeInput (VNC canvas) or NSWindow
        // holds firstResponder, whereas terminal zoom still requires webView firstResponder.
        try expect(
            CageShellPolicy.canDispatchDeferredZoomAction(
                route: "page",
                webViewHidden: false,
                windowVisible: true,
                windowKey: true,
                holdingFirstResponder: false
            ),
            "page zoom succeeds when CageNativeInput (VNC) or NSWindow is firstResponder"
        )
        try expect(
            !CageShellPolicy.canDispatchDeferredZoomAction(
                route: "page",
                webViewHidden: true,
                windowVisible: true,
                windowKey: true,
                holdingFirstResponder: false
            ),
            "page zoom blocked when webView is hidden"
        )
        try expect(
            !CageShellPolicy.canDispatchDeferredZoomAction(
                route: "page",
                webViewHidden: false,
                windowVisible: false,
                windowKey: true,
                holdingFirstResponder: false
            ),
            "page zoom blocked when window is hidden"
        )
        try expect(
            !CageShellPolicy.canDispatchDeferredZoomAction(
                route: "page",
                webViewHidden: false,
                windowVisible: true,
                windowKey: false,
                holdingFirstResponder: false
            ),
            "page zoom blocked when window is not key"
        )
        try expect(
            CageShellPolicy.canDispatchDeferredZoomAction(
                route: "terminal",
                webViewHidden: false,
                windowVisible: true,
                windowKey: true,
                holdingFirstResponder: true
            ),
            "terminal zoom succeeds when webView holds firstResponder"
        )
        try expect(
            !CageShellPolicy.canDispatchDeferredZoomAction(
                route: "terminal",
                webViewHidden: false,
                windowVisible: true,
                windowKey: true,
                holdingFirstResponder: false
            ),
            "terminal zoom blocked when webView lost firstResponder"
        )
        try expect(
            !CageShellPolicy.canDispatchDeferredZoomAction(
                route: "handled",
                webViewHidden: false,
                windowVisible: true,
                windowKey: true,
                holdingFirstResponder: true
            ),
            "already-handled zoom route performs no native action"
        )
    }

    static func testQuitProtectionAndTimeoutGate() throws {
        try expect(CageShellPolicy.quitDispatchTimeoutSeconds == 3.0, "quit dispatch timeout is 3 seconds")

        // 1. quitDispatchScript contract
        func evalQuitScript(setup: String) throws -> Bool {
            guard let ctx = JSContext() else { throw CageUpdateError("Failed to create JSContext for quitDispatchScript") }
            var jsError: String?
            ctx.exceptionHandler = { _, exc in jsError = exc?.toString() }
            ctx.evaluateScript("var __done = false; var __res = null; \(setup)")
            if let jsError { throw CageUpdateError("quitDispatchScript setup failed: \(jsError)") }
            let wrapped = """
            (async () => {
            \(CageShellPolicy.quitDispatchScript)
            })().then((v) => { __res = v; __done = true; }, () => { __res = false; __done = true; });
            """
            ctx.evaluateScript(wrapped)
            let deadline = Date().addingTimeInterval(2.0)
            while ctx.objectForKeyedSubscript("__done")?.toBool() != true && Date() < deadline {
                RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
            }
            try expect(ctx.objectForKeyedSubscript("__done")?.toBool() == true, "quitDispatchScript settled")
            if let jsError { throw CageUpdateError("quitDispatchScript exception: \(jsError)") }
            return ctx.objectForKeyedSubscript("__res")?.toBool() ?? false
        }

        let quitHandled = try evalQuitScript(setup: "globalThis.window = { cageNativeAction: async () => true };")
        try expect(quitHandled, "handled quit returns true")
        let quitFalse = try evalQuitScript(setup: "globalThis.window = { cageNativeAction: async () => false };")
        try expect(!quitFalse, "rejected quit returns false")
        let quitUndef = try evalQuitScript(setup: "globalThis.window = { cageNativeAction: async () => undefined };")
        try expect(!quitUndef, "unhandled undefined quit falls back to native")
        let quitThrown = try evalQuitScript(setup: "globalThis.window = { cageNativeAction: async () => { throw new Error('hung'); } };")
        try expect(!quitThrown, "throwing quit falls back to native")
        let quitMissing = try evalQuitScript(setup: "globalThis.window = {};")
        try expect(!quitMissing, "missing cageNativeAction falls back to native")

        // 2. fileCommandProtectsQuit classification
        try expect(CageShellPolicy.fileCommandProtectsQuit(["diagnostics", "--json", "--connection", "local", "/tmp/d.zip"]), "diagnostics protects quit")
        try expect(CageShellPolicy.fileCommandProtectsQuit(["upload-files", "--json", "--connection", "local", "terminal", "0123456789abcdef", "/tmp/a"]), "upload-files protects quit")
        try expect(CageShellPolicy.fileCommandProtectsQuit(["browser-file", "--json", "--connection", "local", "save", "id", "/tmp/b"]), "browser-file save protects quit")
        try expect(!CageShellPolicy.fileCommandProtectsQuit(["browser-file", "--json", "--connection", "save", "open", "id"]), "connection named save does not spoof browser-file open")
        try expect(CageShellPolicy.fileCommandProtectsQuit(["clipboard-files", "--json", "--connection", "local", "send", "/tmp/c"]), "clipboard send protects quit")
        try expect(CageShellPolicy.fileCommandProtectsQuit(["clipboard-files", "--json", "--connection", "local", "receive", "id"]), "clipboard receive protects quit")
        try expect(!CageShellPolicy.fileCommandProtectsQuit(["clipboard-files", "--json", "--connection", "local", "release", "id"]), "clipboard release does not nag on quit")
        try expect(!CageShellPolicy.fileCommandProtectsQuit(["clipboard-files", "--json", "cache", "{}"]), "clipboard cache list does not nag on quit")
        try expect(!CageShellPolicy.fileCommandProtectsQuit(["desktop-file", "--json", "--connection", "local", "id"]), "desktop-file open does not nag on quit")

        // 3. QuitProtectionState & confirmation message
        let idle = CageShellPolicy.QuitProtectionState(
            activeDownloadCount: 0,
            finalizingDownloadCount: 0,
            activeFileCommandCount: 0,
            hasModalSheetOrPanel: false
        )
        try expect(!idle.hasInFlightNativeWork && !idle.requiresNativeConfirmation, "idle state requires no native quit confirmation")

        let busyState = CageShellPolicy.QuitProtectionState(
            activeDownloadCount: 1,
            finalizingDownloadCount: 1,
            activeFileCommandCount: 2,
            hasModalSheetOrPanel: true
        )
        try expect(busyState.totalDownloadWork == 2 && busyState.hasInFlightNativeWork && busyState.requiresNativeConfirmation, "busy state requires native quit confirmation")
        let busyMsg = CageShellPolicy.nativeQuitConfirmationMessage(for: busyState, timedOutWebView: true)
        try expect(busyMsg.contains("暂时无响应"), "timeout message notes unresponsive workbench")
        try expect(busyMsg.contains("2 个文件正在下载或写入"), "message summarizes active + finalizing downloads")
        try expect(busyMsg.contains("2 个文件传输或诊断导出"), "message summarizes active file commands")
        try expect(busyMsg.contains("系统文件窗口"), "message mentions open modal sheet/panel")

        // Pre-dispatch guard must catch active downloads, file commands, and modal sheets BEFORE
        // dispatching JS quit so JS "stop environment and quit" never aborts live transfers.
        let downloadOnly = CageShellPolicy.QuitProtectionState(
            activeDownloadCount: 1,
            finalizingDownloadCount: 0,
            activeFileCommandCount: 0,
            hasModalSheetOrPanel: false
        )
        let finalizingOnly = CageShellPolicy.QuitProtectionState(
            activeDownloadCount: 0,
            finalizingDownloadCount: 1,
            activeFileCommandCount: 0,
            hasModalSheetOrPanel: false
        )
        let fileCommandOnly = CageShellPolicy.QuitProtectionState(
            activeDownloadCount: 0,
            finalizingDownloadCount: 0,
            activeFileCommandCount: 1,
            hasModalSheetOrPanel: false
        )
        let sheetOnly = CageShellPolicy.QuitProtectionState(
            activeDownloadCount: 0,
            finalizingDownloadCount: 0,
            activeFileCommandCount: 0,
            hasModalSheetOrPanel: true
        )
        try expect(
            !CageShellPolicy.shouldPresentNativeQuitConfirmationBeforeDispatch(protection: idle, nativeQuitConfirmed: false),
            "idle state proceeds to JS quit dialog without pre-dispatch native alert"
        )
        try expect(
            CageShellPolicy.shouldPresentNativeQuitConfirmationBeforeDispatch(protection: downloadOnly, nativeQuitConfirmed: false),
            "active WKDownload intercepts quit before JS dispatch"
        )
        try expect(
            CageShellPolicy.shouldPresentNativeQuitConfirmationBeforeDispatch(protection: finalizingOnly, nativeQuitConfirmed: false),
            "finalizing WKDownload intercepts quit before JS dispatch"
        )
        try expect(
            CageShellPolicy.shouldPresentNativeQuitConfirmationBeforeDispatch(protection: fileCommandOnly, nativeQuitConfirmed: false),
            "active fileCommand intercepts quit before JS dispatch"
        )
        try expect(
            CageShellPolicy.shouldPresentNativeQuitConfirmationBeforeDispatch(protection: sheetOnly, nativeQuitConfirmed: false),
            "modal sheet intercepts quit before JS dispatch"
        )
        try expect(
            !CageShellPolicy.shouldPresentNativeQuitConfirmationBeforeDispatch(protection: busyState, nativeQuitConfirmed: true),
            "already-confirmed native quit does not re-prompt before dispatch"
        )

        // Fallback / timeout guard must always prompt on .timedOut even when idle so a brief
        // WebView stall never silently force-terminates the app.
        try expect(
            CageShellPolicy.shouldPresentNativeQuitConfirmationOnFallback(protection: idle, timedOut: true, nativeQuitConfirmed: false),
            "WebView timeout triggers native unresponsive confirmation even when idle"
        )
        try expect(
            !CageShellPolicy.shouldPresentNativeQuitConfirmationOnFallback(protection: idle, timedOut: true, nativeQuitConfirmed: true),
            "confirmed timeout quit proceeds without looping"
        )
        try expect(
            !CageShellPolicy.shouldPresentNativeQuitConfirmationOnFallback(protection: idle, timedOut: false, nativeQuitConfirmed: false),
            "non-timeout fallback when idle exits cleanly"
        )
        try expect(
            CageShellPolicy.shouldPresentNativeQuitConfirmationOnFallback(protection: downloadOnly, timedOut: false, nativeQuitConfirmed: false),
            "non-timeout fallback with active download still prompts natively"
        )
        let idleTimeoutMsg = CageShellPolicy.nativeQuitConfirmationMessage(for: idle, timedOutWebView: true)
        try expect(idleTimeoutMsg.contains("工作台界面暂时无响应"), "idle timeout confirmation warns unresponsive workbench")
        try expect(idleTimeoutMsg.contains("已在后台运行的隔离环境会保留"), "idle timeout confirmation reassures background VM stays running")

        // 4. CageActiveProcessTracker tracks & terminates running fileCommand subprocesses
        let tracker = CageActiveProcessTracker()
        let pTransfer = Process()
        pTransfer.executableURL = URL(fileURLWithPath: "/bin/sleep")
        pTransfer.arguments = ["30"]
        try pTransfer.run()
        defer { if pTransfer.isRunning { Darwin.kill(pTransfer.processIdentifier, SIGKILL); pTransfer.waitUntilExit() } }

        let pBg = Process()
        pBg.executableURL = URL(fileURLWithPath: "/bin/sleep")
        pBg.arguments = ["30"]
        try pBg.run()
        defer { if pBg.isRunning { Darwin.kill(pBg.processIdentifier, SIGKILL); pBg.waitUntilExit() } }

        let id1 = tracker.register(pTransfer, protectsQuit: true)
        let id2 = tracker.register(pBg, protectsQuit: false)
        try expect(id1 != nil && id2 != nil, "running file commands registered")
        try expect(tracker.activeCount == 2 && tracker.quitProtectingCount == 1, "tracker distinguishes quit-protecting vs background commands")

        let terminated = tracker.terminateAll(markTerminated: true)
        try expect(terminated.count == 2 && tracker.activeCount == 0 && tracker.quitProtectingCount == 0, "terminateAll clears tracked entries")
        let exitDeadline = Date().addingTimeInterval(3.0)
        while (pTransfer.isRunning || pBg.isRunning) && Date() < exitDeadline {
            RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
        }
        try expect(!pTransfer.isRunning && !pBg.isRunning, "terminateAll stopped all tracked subprocesses")

        let pLate = Process()
        pLate.executableURL = URL(fileURLWithPath: "/usr/bin/true")
        try pLate.run()
        pLate.waitUntilExit()
        try expect(tracker.register(pLate, protectsQuit: true) == nil, "register rejected after terminateAll")

        // 5. CageQuitDispatchGate single-settlement across timeout, quitNow, and workbench handoff
        let gateTimeout = CageQuitDispatchGate()
        var timeoutResolutions: [CageQuitDispatchGate.Resolution] = []
        gateTimeout.begin(timeout: 0.05) { timeoutResolutions.append($0) }
        try expect(gateTimeout.isActive, "gate active while awaiting quit response")
        let gateDeadline = Date().addingTimeInterval(1.0)
        while timeoutResolutions.isEmpty && Date() < gateDeadline {
            RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
        }
        try expect(timeoutResolutions == [.timedOut] && !gateTimeout.isActive, "unresponsive webView triggers timeout fallback")
        try expect(!gateTimeout.resolve(.handledByWorkbench), "late JS resolution ignored after timeout")
        try expect(timeoutResolutions.count == 1, "timeout gate settles strictly once")

        let gateQuitNow = CageQuitDispatchGate()
        var quitNowResolutions: [CageQuitDispatchGate.Resolution] = []
        gateQuitNow.begin(timeout: 0.08) { quitNowResolutions.append($0) }
        try expect(gateQuitNow.resolve(.quitNow), "early quitNow settles active gate")
        try expect(!gateQuitNow.resolve(.handledByWorkbench), "subsequent JS completion ignored after quitNow")
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.12))
        try expect(quitNowResolutions == [.quitNow], "cancelled timeout does not fire after quitNow")

        let gateHandled = CageQuitDispatchGate()
        var handledResolutions: [CageQuitDispatchGate.Resolution] = []
        gateHandled.begin(timeout: 0.08) { handledResolutions.append($0) }
        try expect(gateHandled.resolve(.handledByWorkbench), "workbench confirmation settles gate")
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.12))
        try expect(handledResolutions == [.handledByWorkbench], "timeout cancelled once workbench shows quit dialog")
    }

    static func main() throws {
        try testExternalLinkRouting()
        try testSystemWakeScript()
        try testUpdateFailureDiagnostics()
        try testDownloadPolicies()
        try testControlledFrameSourceForOpenAndPrompt()
        try testManualUpdateSheetModels()
        try testZoomAndReconnectNonce()
        try testTitlebarDragAndUndoRedoForwarding()
        try testOpenProjectPathDispatchFallback()
        try testManualUpdateSheetDismissOrdering()
        try testNativeDownloadEventAndBackgroundFinalize()
        try testWindowTitleAndConnectionValidation()
        try testPassthroughAndZoomRouting()
        try testCloseWindowAndDeferredActionGuards()
        try testQuitProtectionAndTimeoutGate()
        print("CageShellTests passed: routing, wake script, update diagnostics, downloads, open/prompt frames, update sheet waiting/retry/dismiss, zoom/nonce, drag exclusion, undo/redo & passthrough forwarding, title/connection validation, open-project fallback, async download finalization, closeWindow/focus guards, and quit protection/timeout gate")
    }
}

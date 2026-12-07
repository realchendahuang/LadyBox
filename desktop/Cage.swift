import Cocoa
import QuartzCore
import WebKit
import UniformTypeIdentifiers
import UserNotifications

enum CageDiagnostics {
    static func record(_ message: String) {
        guard let executable = Bundle.main.url(forResource: "cage", withExtension: nil),
              let data = try? JSONSerialization.data(withJSONObject: ["source": "native", "message": String(message.prefix(4096))]) else { return }
        let process = Process()
        process.executableURL = executable
        process.arguments = ["diagnostic-event"]
        let input = Pipe()
        process.standardInput = input
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        do {
            try process.run()
            try input.fileHandleForWriting.write(contentsOf: data)
            try input.fileHandleForWriting.close()
        } catch { }
    }
}

/// Custom WKWebView that strips browser-style Safari context menu actions,
/// disables unintended pinch magnification, and bridges native window drag and
/// double-click actions on the custom inline titlebar.
final class CageWebView: WKWebView {
    struct ForwardedEditKeyEventID: Hashable {
        let timestamp: TimeInterval
        let keyCode: UInt16
        let modifiers: UInt
    }

    private struct ForwardedEditRecord {
        let command: String
        let recordedAt: Date
    }

    private var lastMouseDownEvent: NSEvent?
    private var forwardedEditEvents: [ForwardedEditKeyEventID: ForwardedEditRecord] = [:]
    private var forwardedPassthroughEvents: [ForwardedEditKeyEventID: Date] = [:]
    internal var onNativeUndoRedoForTesting: ((String) -> Void)?
    internal var onPassthroughKeyEquivalentForTesting: ((NSEvent) -> Bool)?
    var onInterceptKeyEquivalent: ((String, NSEvent) -> Bool)?

    private static let blockedMenuIdentifiers: Set<String> = [
        "WKMenuItemIdentifierReload",
        "WKMenuItemIdentifierGoBack",
        "WKMenuItemIdentifierGoForward",
        "WKMenuItemIdentifierStop",
        "WKMenuItemIdentifierOpenLink",
        "WKMenuItemIdentifierOpenLinkInNewWindow",
        "WKMenuItemIdentifierDownloadLinkedFile",
        "WKMenuItemIdentifierOpenImageInNewWindow",
        "WKMenuItemIdentifierDownloadImage",
        "WKMenuItemIdentifierOpenFrameInNewWindow",
        "WKMenuItemIdentifierOpenMediaInNewWindow",
        "WKMenuItemIdentifierDownloadMedia",
        "WKMenuItemIdentifierInspectElement",
    ]

    private static let blockedMenuSelectors: Set<String> = [
        "reload:",
        "reloadFromOrigin:",
        "goBack:",
        "goForward:",
        "stopLoading:",
    ]

    override init(frame: CGRect, configuration: WKWebViewConfiguration) {
        super.init(frame: frame, configuration: configuration)
        allowsMagnification = false
        allowsBackForwardNavigationGestures = false
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func mouseDown(with event: NSEvent) {
        if event.type == .leftMouseDown {
            lastMouseDownEvent = event
        }
        super.mouseDown(with: event)
    }

    override func mouseUp(with event: NSEvent) {
        super.mouseUp(with: event)
        lastMouseDownEvent = nil
    }

    func clearPendingTitlebarDragEvent() {
        lastMouseDownEvent = nil
    }

    func performNativeTitlebarDrag() {
        guard let window,
              !window.styleMask.contains(.fullScreen),
              (NSEvent.pressedMouseButtons & 1) != 0,
              let event = lastMouseDownEvent,
              event.type == .leftMouseDown else { return }
        lastMouseDownEvent = nil
        window.performDrag(with: event)
    }

    static func forwardedEditKeyID(for event: NSEvent) -> ForwardedEditKeyEventID? {
        guard event.type == .keyDown else { return nil }
        let relevant = event.modifierFlags.intersection([.command, .shift, .option, .control]).rawValue
        return ForwardedEditKeyEventID(timestamp: event.timestamp, keyCode: event.keyCode, modifiers: relevant)
    }

    private func pruneStaleForwardedEditEvents(now: Date = Date()) {
        forwardedEditEvents = forwardedEditEvents.filter { now.timeIntervalSince($0.value.recordedAt) < 2.0 }
    }

    func consumeForwardedEditCommand(for event: NSEvent, now: Date = Date()) -> String? {
        pruneStaleForwardedEditEvents(now: now)
        guard let id = Self.forwardedEditKeyID(for: event) else { return nil }
        return forwardedEditEvents.removeValue(forKey: id)?.command
    }

    func consumeForwardedEditEvent(_ event: NSEvent, now: Date = Date()) -> Bool {
        consumeForwardedEditCommand(for: event, now: now) != nil
    }

    func performNativeUndoRedo(command: String) {
        guard command == "undo" || command == "redo" else { return }
        if let hook = onNativeUndoRedoForTesting {
            hook(command)
            return
        }
        if command == "undo" {
            if undoManager?.canUndo == true {
                undoManager?.undo()
                return
            }
        } else if undoManager?.canRedo == true {
            undoManager?.redo()
            return
        }
        evaluateJavaScript("try { document.execCommand('\(command)'); } catch {}", completionHandler: nil)
    }

    private func pruneStaleForwardedPassthroughEvents(now: Date = Date()) {
        forwardedPassthroughEvents = forwardedPassthroughEvents.filter { now.timeIntervalSince($0.value) < 2.0 }
    }

    func consumeForwardedPassthroughEvent(_ event: NSEvent, now: Date = Date()) -> Bool {
        pruneStaleForwardedPassthroughEvents(now: now)
        guard let id = Self.forwardedEditKeyID(for: event) else { return false }
        return forwardedPassthroughEvents.removeValue(forKey: id) != nil
    }

    @discardableResult
    func forwardPassthroughKeyEquivalent(originalEvent: NSEvent?) -> Bool {
        guard let originalEvent, let id = Self.forwardedEditKeyID(for: originalEvent) else {
            return false
        }
        let now = Date()
        pruneStaleForwardedPassthroughEvents(now: now)
        forwardedPassthroughEvents[id] = now
        if let hook = onPassthroughKeyEquivalentForTesting {
            return hook(originalEvent)
        }
        return super.performKeyEquivalent(with: originalEvent)
    }

    static func interceptedTabShortcutAction(for event: NSEvent) -> String? {
        guard event.type == .keyDown else { return nil }
        let relevant = event.modifierFlags.intersection([.command, .shift, .option, .control])
        guard relevant == .command else { return nil }
        switch event.charactersIgnoringModifiers?.lowercased() {
        case "w":
            return "closeTab"
        case "t":
            return "newTab"
        default:
            return nil
        }
    }

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        // Match the passed event directly instead of reading NSApp.currentEvent, which
        // may already have advanced to a subsequent keyUp/mouse event across WebKit IPC.
        if let command = consumeForwardedEditCommand(for: event) {
            performNativeUndoRedo(command: command)
            return true
        }
        if consumeForwardedPassthroughEvent(event) {
            return true
        }
        if isHoldingFirstResponder,
           !isHidden,
           let action = Self.interceptedTabShortcutAction(for: event) {
            if event.isARepeat {
                return true
            }
            if onInterceptKeyEquivalent?(action, event) == true {
                return true
            }
        }
        return super.performKeyEquivalent(with: event)
    }

    @discardableResult
    func forwardUndoRedoKeyEquivalent(command: String, originalEvent: NSEvent?) -> Bool {
        guard command == "undo" || command == "redo" else { return false }
        guard let originalEvent, let id = Self.forwardedEditKeyID(for: originalEvent) else {
            // Menu-bar clicks and non-keyDown triggers execute native undo/redo directly
            // without synthesizing a new-timestamp .keyDown event that could re-enter.
            performNativeUndoRedo(command: command)
            return true
        }
        let now = Date()
        pruneStaleForwardedEditEvents(now: now)
        forwardedEditEvents[id] = ForwardedEditRecord(command: command, recordedAt: now)
        return super.performKeyEquivalent(with: originalEvent)
    }

    var isHoldingFirstResponder: Bool {
        guard let responder = window?.firstResponder else { return false }
        if responder === self { return true }
        if let view = responder as? NSView { return view.isDescendant(of: self) }
        return false
    }

    func performNativeTitlebarDoubleClick() {
        guard let window, !window.styleMask.contains(.fullScreen) else { return }
        let pref = UserDefaults.standard.persistentDomain(forName: UserDefaults.globalDomain)?["AppleActionOnDoubleClick"] as? String ?? "Maximize"
        switch pref {
        case "Minimize":
            window.performMiniaturize(nil)
        case "None":
            break
        default:
            window.performZoom(nil)
        }
    }

    override func willOpenMenu(_ menu: NSMenu, with event: NSEvent) {
        super.willOpenMenu(menu, with: event)
        for item in menu.items.reversed() {
            let identifier = item.identifier?.rawValue ?? ""
            let selectorName = item.action.map { NSStringFromSelector($0) } ?? ""
            if Self.blockedMenuIdentifiers.contains(identifier) || Self.blockedMenuSelectors.contains(selectorName) {
                menu.removeItem(item)
            }
        }
        // Collapse leading, trailing, and adjacent separators so empty menus do not open.
        while let first = menu.items.first, first.isSeparatorItem {
            menu.removeItem(first)
        }
        while let last = menu.items.last, last.isSeparatorItem {
            menu.removeItem(last)
        }
        var previousSeparator = false
        for item in menu.items {
            if item.isSeparatorItem {
                if previousSeparator {
                    menu.removeItem(item)
                } else {
                    previousSeparator = true
                }
            } else {
                previousSeparator = false
            }
        }
    }
}

/// Separate WKScriptMessageHandler for macOS inline titlebar drag & double-click
/// gestures, isolated from the main `cage` bridge contract.
private final class CageTitlebarMessageHandler: NSObject, WKScriptMessageHandler {
    private let expectedPort: () -> Int
    private let onGesture: (String) -> Void

    init(expectedPort: @escaping () -> Int, onGesture: @escaping (String) -> Void) {
        self.expectedPort = expectedPort
        self.onGesture = onGesture
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        let origin = message.frameInfo.securityOrigin
        let port = expectedPort()
        guard message.frameInfo.isMainFrame,
              port > 0,
              origin.protocol == "http",
              origin.host == "localhost",
              origin.port == port,
              let body = message.body as? [String: Any],
              let gesture = body["gesture"] as? String else { return }
        onGesture(gesture)
    }
}

/// Separate WKScriptMessageHandler for syncing active connection_id to macOS native
/// menu actions (e.g. menu-bar diagnostic export), isolated from the main
/// `cage` bridge contract.
private final class CageConnectionMessageHandler: NSObject, WKScriptMessageHandler {
    private let expectedPort: () -> Int
    private let onConnectionChange: (String) -> Void

    init(expectedPort: @escaping () -> Int, onConnectionChange: @escaping (String) -> Void) {
        self.expectedPort = expectedPort
        self.onConnectionChange = onConnectionChange
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        let origin = message.frameInfo.securityOrigin
        let port = expectedPort()
        guard message.frameInfo.isMainFrame,
              port > 0,
              origin.protocol == "http",
              origin.host == "localhost",
              origin.port == port,
              let body = message.body as? [String: Any],
              let raw = (body["connection_id"] as? String) ?? (body["connectionId"] as? String) else { return }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty || trimmed == "disconnected" {
            onConnectionChange("local")
        } else if let validated = CageShellPolicy.validatedConnectionID(trimmed) {
            onConnectionChange(validated)
        }
    }
}

/// Lightweight native sheet presenting Sparkle-style feedback for manual update checks.
private final class CageUpdateSheetController: NSObject {
    let panel: NSPanel
    private let titleLabel = NSTextField(labelWithString: "")
    private let detailLabel = NSTextField(wrappingLabelWithString: "")
    private let progressBar = NSProgressIndicator()
    private let primaryButton: NSButton
    private let secondaryButton: NSButton
    private var primaryHandler: (() -> Void)?
    private var secondaryHandler: (() -> Void)?

    override init() {
        panel = NSPanel(
            contentRect: NSRect(x: 0, y: 0, width: 440, height: 172),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        panel.title = "软件更新"
        panel.isReleasedWhenClosed = false
        primaryButton = NSButton(title: "好", target: nil, action: nil)
        secondaryButton = NSButton(title: "取消", target: nil, action: nil)
        super.init()

        primaryButton.target = self
        primaryButton.action = #selector(handlePrimary)
        primaryButton.bezelStyle = .rounded
        primaryButton.keyEquivalent = "\r"

        secondaryButton.target = self
        secondaryButton.action = #selector(handleSecondary)
        secondaryButton.bezelStyle = .rounded
        secondaryButton.keyEquivalent = "\u{1b}"

        let iconView = NSImageView()
        iconView.image = NSApp.applicationIconImage
        iconView.imageScaling = .scaleProportionallyUpOrDown
        iconView.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            iconView.widthAnchor.constraint(equalToConstant: 56),
            iconView.heightAnchor.constraint(equalToConstant: 56),
        ])

        titleLabel.font = NSFont.systemFont(ofSize: 14, weight: .semibold)
        titleLabel.textColor = .labelColor
        titleLabel.maximumNumberOfLines = 2
        titleLabel.lineBreakMode = .byWordWrapping

        detailLabel.font = NSFont.systemFont(ofSize: 12.5, weight: .regular)
        detailLabel.textColor = .secondaryLabelColor
        detailLabel.maximumNumberOfLines = 4
        detailLabel.preferredMaxLayoutWidth = 330

        progressBar.style = .bar
        progressBar.controlSize = .regular
        progressBar.isDisplayedWhenStopped = false
        progressBar.translatesAutoresizingMaskIntoConstraints = false
        progressBar.widthAnchor.constraint(equalToConstant: 330).isActive = true

        let textStack = NSStackView(views: [titleLabel, detailLabel, progressBar])
        textStack.orientation = .vertical
        textStack.alignment = .leading
        textStack.spacing = 8

        let topRow = NSStackView(views: [iconView, textStack])
        topRow.orientation = .horizontal
        topRow.alignment = .top
        topRow.spacing = 16

        let spacer = NSView()
        spacer.setContentHuggingPriority(.defaultLow, for: .horizontal)
        let buttonRow = NSStackView(views: [spacer, secondaryButton, primaryButton])
        buttonRow.orientation = .horizontal
        buttonRow.alignment = .centerY
        buttonRow.spacing = 8

        let rootStack = NSStackView(views: [topRow, buttonRow])
        rootStack.orientation = .vertical
        rootStack.alignment = .width
        rootStack.spacing = 18
        rootStack.translatesAutoresizingMaskIntoConstraints = false

        let content = NSView(frame: panel.contentRect(forFrameRect: panel.frame))
        content.addSubview(rootStack)
        NSLayoutConstraint.activate([
            rootStack.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 20),
            rootStack.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -20),
            rootStack.topAnchor.constraint(equalTo: content.topAnchor, constant: 20),
            rootStack.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -16),
        ])
        panel.contentView = content
    }

    func configure(
        title: String,
        detail: String,
        progress: Double?,
        indeterminate: Bool,
        primaryTitle: String,
        primaryAction: @escaping () -> Void,
        secondaryTitle: String? = nil,
        secondaryAction: (() -> Void)? = nil
    ) {
        titleLabel.stringValue = title
        detailLabel.stringValue = detail
        if indeterminate {
            progressBar.isIndeterminate = true
            progressBar.isHidden = false
            progressBar.startAnimation(nil)
        } else if let progress {
            progressBar.stopAnimation(nil)
            progressBar.isIndeterminate = false
            progressBar.minValue = 0
            progressBar.maxValue = 1
            progressBar.doubleValue = min(max(progress, 0), 1)
            progressBar.isHidden = false
        } else {
            progressBar.stopAnimation(nil)
            progressBar.isHidden = true
        }
        primaryButton.title = primaryTitle
        primaryHandler = primaryAction
        if let secondaryTitle, let secondaryAction {
            secondaryButton.title = secondaryTitle
            secondaryButton.keyEquivalent = "\u{1b}"
            secondaryButton.isHidden = false
            secondaryHandler = secondaryAction
        } else {
            secondaryButton.keyEquivalent = ""
            secondaryButton.isHidden = true
            secondaryHandler = nil
        }
        panel.layoutIfNeeded()
    }

    @objc private func handlePrimary() { primaryHandler?() }
    @objc private func handleSecondary() { secondaryHandler?() }
}

/// Custom main menu that matches bounced WebKit Undo/Redo key equivalents against
/// the dispatched `event` parameter directly and exposes that exact `NSEvent` while
/// menu actions execute (preventing drift from `NSApp.currentEvent`).
final class CageKeyEquivalentMenu: NSMenu {
    var onPerformKeyEquivalent: ((NSEvent) -> Bool)?
    private(set) var activeKeyEquivalentEvent: NSEvent?

    override func performKeyEquivalent(with event: NSEvent) -> Bool {
        if onPerformKeyEquivalent?(event) == true {
            return true
        }
        let previous = activeKeyEquivalentEvent
        activeKeyEquivalentEvent = event
        defer { activeKeyEquivalentEvent = previous }
        return super.performKeyEquivalent(with: event)
    }
}

/// Coordinates NSWindow sheet presentation and dismissal, running queued
/// after-dismiss callbacks only after `beginSheet`'s real completion handler
/// finishes and `window.attachedSheet` has cleared.
final class CageWindowSheetPresenter {
    private(set) var isPresented = false
    private var isDismissing = false
    private var afterDismissCallbacks: [() -> Void] = []

    var isActive: Bool { isPresented && !isDismissing }

    @discardableResult
    func present(_ sheet: NSWindow, on window: NSWindow) -> Bool {
        guard !isPresented, window.attachedSheet == nil else { return false }
        isPresented = true
        isDismissing = false
        window.beginSheet(sheet) { [weak self] _ in
            guard let self else { return }
            self.isDismissing = true
            // AppKit invokes the beginSheet completion handler right before detaching
            // `window.attachedSheet`. Hop one main-queue turn so chained sheets (such as
            // an update stop-confirmation NSAlert) always observe `attachedSheet == nil`.
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                self.isPresented = false
                self.isDismissing = false
                let callbacks = self.afterDismissCallbacks
                self.afterDismissCallbacks.removeAll()
                for callback in callbacks {
                    callback()
                }
            }
        }
        return true
    }

    func dismiss(_ sheet: NSWindow?, on window: NSWindow?, completion: (() -> Void)? = nil) {
        guard isPresented, let sheet, let window else {
            completion?()
            return
        }
        if let completion {
            afterDismissCallbacks.append(completion)
        }
        guard !isDismissing else { return }
        isDismissing = true
        window.endSheet(sheet)
    }
}

enum CageShellPolicy {
    static let maxExternalURLLength = 8192
    static let defaultPageZoom: CGFloat = 1.0
    static let minPageZoom: CGFloat = 0.5
    static let maxPageZoom: CGFloat = 2.0
    static let pageZoomStep: CGFloat = 0.1

    enum ManualUpdateAction: Equatable {
        case dismiss
        case check
        case install
        case cancelAndDismiss
    }

    struct ManualUpdateSheetModel: Equatable {
        let title: String
        let detail: String
        let progress: Double?
        let indeterminate: Bool
        let primaryTitle: String
        let primaryAction: ManualUpdateAction
        let secondaryTitle: String?
        let secondaryAction: ManualUpdateAction?
    }

    static func nextPageZoom(current: CGFloat, deltaSteps: Int) -> CGFloat {
        let raw = current + CGFloat(deltaSteps) * pageZoomStep
        let clamped = min(max(raw, minPageZoom), maxPageZoom)
        return (clamped * 100).rounded() / 100
    }

    static func normalizedWindowTitle(webTitle: String?, controllerNeedsUpdate: Bool) -> String? {
        guard let raw = webTitle?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        let baseTitle = String(raw.prefix(200))
        if controllerNeedsUpdate {
            return baseTitle.hasSuffix("（更新待完成）") ? baseTitle : "\(baseTitle)（更新待完成）"
        }
        return baseTitle
    }

    static func validatedConnectionID(_ raw: String?) -> String? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty,
              trimmed != "disconnected",
              trimmed.utf8.count <= 128,
              trimmed.range(of: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$", options: .regularExpression) != nil else {
            return nil
        }
        return trimmed
    }

    static func sanitizedConnectionID(_ raw: String?) -> String {
        validatedConnectionID(raw) ?? "local"
    }

    static let passthroughActionScript = """
    try {
      return (await window.cageNativeAction?.(action)) !== false;
    } catch {
      return true;
    }
    """

    static let zoomActionRouteScript = """
    try {
      const handled = await window.cageNativeAction?.(action);
      if (handled === true) return 'handled';
    } catch {}
    const active = document.activeElement;
    if (active && typeof active.closest === 'function' && active.closest('.xterm')) {
      return 'terminal';
    }
    return 'page';
    """

    static func terminalZoomFallbackScript(deltaSteps: Int) -> String {
        let key: String
        let code: String
        if deltaSteps == 0 {
            key = "0"
            code = "Digit0"
        } else if deltaSteps < 0 {
            key = "-"
            code = "Minus"
        } else {
            key = "="
            code = "Equal"
        }
        return """
        (() => {
          const active = document.activeElement;
          if (!active || typeof active.closest !== 'function' || !active.closest('.xterm')) return false;
          const event = new KeyboardEvent('keydown', { key: '\(key)', code: '\(code)', metaKey: true, bubbles: true, cancelable: true });
          active.dispatchEvent(event);
          return true;
        })();
        """
    }

    static func canCloseWindow(
        windowVisible: Bool,
        canPresentWindowSheet: Bool,
        nativeFilePanelOpen: Bool
    ) -> Bool {
        windowVisible && canPresentWindowSheet && !nativeFilePanelOpen
    }

    static func canDispatchDeferredWebViewAction(
        webViewHidden: Bool,
        windowVisible: Bool,
        windowKey: Bool,
        holdingFirstResponder: Bool
    ) -> Bool {
        !webViewHidden && windowVisible && windowKey && holdingFirstResponder
    }

    static func canDispatchDeferredZoomAction(
        route: String,
        webViewHidden: Bool,
        windowVisible: Bool,
        windowKey: Bool,
        holdingFirstResponder: Bool
    ) -> Bool {
        if route == "terminal" {
            return canDispatchDeferredWebViewAction(
                webViewHidden: webViewHidden,
                windowVisible: windowVisible,
                windowKey: windowKey,
                holdingFirstResponder: holdingFirstResponder
            )
        }
        if route == "page" {
            return !webViewHidden && windowVisible && windowKey
        }
        return false
    }

    static let quitDispatchTimeoutSeconds: TimeInterval = 3.0

    static let quitDispatchScript = """
    if (typeof window.cageNativeAction !== 'function') return false;
    try {
      const result = await window.cageNativeAction('quit');
      return result !== false && result !== undefined;
    } catch {
      return false;
    }
    """

    static func fileCommandProtectsQuit(_ arguments: [String]) -> Bool {
        guard let command = arguments.first else { return false }
        var positional: [String] = []
        var idx = 1
        while idx < arguments.count {
            let arg = arguments[idx]
            if arg == "--connection" {
                idx += 2
                continue
            }
            if arg.hasPrefix("--") {
                idx += 1
                continue
            }
            positional.append(arg)
            idx += 1
        }
        switch command {
        case "diagnostics", "upload-files":
            return true
        case "browser-file":
            return positional.first == "save"
        case "clipboard-files":
            return positional.first == "send" || positional.first == "receive"
        default:
            return false
        }
    }

    struct QuitProtectionState: Equatable {
        let activeDownloadCount: Int
        let finalizingDownloadCount: Int
        let activeFileCommandCount: Int
        let hasModalSheetOrPanel: Bool

        var totalDownloadWork: Int {
            activeDownloadCount + finalizingDownloadCount
        }

        var hasInFlightNativeWork: Bool {
            totalDownloadWork > 0 || activeFileCommandCount > 0
        }

        var requiresNativeConfirmation: Bool {
            hasInFlightNativeWork || hasModalSheetOrPanel
        }
    }

    static func shouldPresentNativeQuitConfirmationBeforeDispatch(
        protection: QuitProtectionState,
        nativeQuitConfirmed: Bool
    ) -> Bool {
        protection.requiresNativeConfirmation && !nativeQuitConfirmed
    }

    static func shouldPresentNativeQuitConfirmationOnFallback(
        protection: QuitProtectionState,
        timedOut: Bool,
        nativeQuitConfirmed: Bool
    ) -> Bool {
        (protection.requiresNativeConfirmation || timedOut) && !nativeQuitConfirmed
    }

    static func nativeQuitConfirmationMessage(for state: QuitProtectionState, timedOutWebView: Bool) -> String {
        var items: [String] = []
        if state.totalDownloadWork > 0 {
            items.append("有 \(state.totalDownloadWork) 个文件正在下载或写入目标位置")
        }
        if state.activeFileCommandCount > 0 {
            items.append("有 \(state.activeFileCommandCount) 个文件传输或诊断导出任务正在进行")
        }
        if state.hasModalSheetOrPanel {
            items.append("当前有打开的系统文件窗口或原生确认弹窗")
        }
        var lines: [String] = []
        if timedOutWebView {
            lines.append("工作台界面暂时无响应。")
        }
        if !items.isEmpty {
            lines.append("检测到以下未完成操作：\n• " + items.joined(separator: "\n• "))
            lines.append("立即退出会中止这些操作并清理临时文件；已在后台运行的隔离环境会保留。")
        } else {
            lines.append("立即退出将关闭桌面窗口；已在后台运行的隔离环境会保留，下次打开会自动重连。")
        }
        return lines.joined(separator: "\n\n")
    }

    static func navigationURLWithNonce(_ url: URL, nonce: String = UUID().uuidString) -> URL {
        guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return url
        }
        let cleaned = String(nonce.replacingOccurrences(of: "-", with: "").prefix(12))
        var items = (components.queryItems ?? []).filter { $0.name != "_lb_nonce" }
        items.append(URLQueryItem(name: "_lb_nonce", value: cleaned))
        components.queryItems = items
        return components.url ?? url
    }

    static func isControlledFrameSource(
        isMainFrame: Bool,
        originProtocol: String,
        originHost: String,
        originPort: Int,
        requestURL: URL?,
        expectedPort: Int,
        expectedIdePort: Int
    ) -> Bool {
        if isMainFrame {
            return expectedPort > 0
                && originProtocol.lowercased() == "http"
                && originHost.lowercased() == "localhost"
                && originPort == expectedPort
        }
        return isControlledSubframeSource(
            isMainFrame: false,
            originProtocol: originProtocol,
            originHost: originHost,
            originPort: originPort,
            requestURL: requestURL,
            expectedPort: expectedPort,
            expectedIdePort: expectedIdePort
        )
    }

    /// Host NSOpenPanel is restricted strictly to the trusted workbench main frame so
    /// guest-controlled cross-origin IDE subframes cannot open host file/directory pickers.
    static func isAllowedOpenPanelSource(
        isMainFrame: Bool,
        originProtocol: String,
        originHost: String,
        originPort: Int,
        expectedPort: Int
    ) -> Bool {
        guard isMainFrame else { return false }
        return expectedPort > 0
            && originProtocol.lowercased() == "http"
            && originHost.lowercased() == "localhost"
            && originPort == expectedPort
    }

    static func isControlledDownloadURL(
        _ url: URL?,
        allowDataScheme: Bool,
        expectedPort: Int,
        expectedIdePort: Int
    ) -> Bool {
        guard let url, let scheme = url.scheme?.lowercased() else { return false }
        if scheme == "http" {
            guard url.host?.lowercased() == "localhost",
                  url.user == nil,
                  url.password == nil,
                  let port = url.port else { return false }
            return (expectedPort > 0 && port == expectedPort)
                || (expectedIdePort > 0 && port == expectedIdePort)
        }
        if scheme == "blob" {
            let raw = url.absoluteString
            if expectedPort > 0 && raw.hasPrefix("blob:http://localhost:\(expectedPort)/") {
                return true
            }
            if expectedIdePort > 0 && raw.hasPrefix("blob:http://localhost:\(expectedIdePort)/") {
                return true
            }
            return false
        }
        if allowDataScheme && scheme == "data" {
            return true
        }
        return false
    }

    static func shouldDownloadNavigationAction(
        url: URL?,
        shouldPerformDownload: Bool,
        sourceIsMainFrame: Bool,
        sourceOriginProtocol: String,
        sourceOriginHost: String,
        sourceOriginPort: Int,
        sourceRequestURL: URL?,
        mainFrameURL: URL?,
        expectedPort: Int,
        expectedIdePort: Int
    ) -> Bool {
        guard shouldPerformDownload,
              isControlledMainFrameURL(mainFrameURL, expectedPort: expectedPort),
              isControlledFrameSource(
                  isMainFrame: sourceIsMainFrame,
                  originProtocol: sourceOriginProtocol,
                  originHost: sourceOriginHost,
                  originPort: sourceOriginPort,
                  requestURL: sourceRequestURL,
                  expectedPort: expectedPort,
                  expectedIdePort: expectedIdePort
              ) else {
            return false
        }
        return isControlledDownloadURL(
            url,
            allowDataScheme: true,
            expectedPort: expectedPort,
            expectedIdePort: expectedIdePort
        )
    }

    static func isAttachmentDisposition(_ header: String?) -> Bool {
        guard let header else { return false }
        let disposition = header.split(separator: ";", maxSplits: 1).first?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        return disposition == "attachment"
    }

    static func shouldDownloadNavigationResponse(
        url: URL?,
        contentDisposition: String?,
        canShowMIMEType: Bool,
        expectedPort: Int,
        expectedIdePort: Int
    ) -> Bool {
        guard isControlledDownloadURL(
            url,
            allowDataScheme: true,
            expectedPort: expectedPort,
            expectedIdePort: expectedIdePort
        ) else {
            return false
        }
        return isAttachmentDisposition(contentDisposition) || !canShowMIMEType
    }

    static func isAllowedDownloadRedirectURL(
        _ url: URL?,
        expectedPort: Int,
        expectedIdePort: Int
    ) -> Bool {
        guard let url,
              url.scheme?.lowercased() == "http",
              url.host?.lowercased() == "localhost",
              url.user == nil,
              url.password == nil,
              let port = url.port else {
            return false
        }
        return (expectedPort > 0 && port == expectedPort)
            || (expectedIdePort > 0 && port == expectedIdePort)
    }

    static func sanitizedDownloadFilename(_ suggested: String?, mimeType: String?) -> String {
        let base = ((suggested ?? "") as NSString).lastPathComponent
        let filteredScalars = base.unicodeScalars.filter { scalar in
            scalar.value >= 0x20 && scalar.value != 0x7F && scalar != "/" && scalar != ":" && scalar != "\\"
        }
        var cleaned = String(String.UnicodeScalarView(filteredScalars))
            .trimmingCharacters(in: .whitespacesAndNewlines)
        while cleaned.hasPrefix(".") {
            cleaned.removeFirst()
        }
        if cleaned.isEmpty || cleaned == "." || cleaned == ".." {
            switch mimeType?.lowercased() {
            case "image/png": return "download.png"
            case "image/jpeg": return "download.jpg"
            case "image/webp": return "download.webp"
            case "application/json": return "download.json"
            case "application/zip": return "download.zip"
            default: return "download"
            }
        }
        return String(cleaned.prefix(200))
    }

    static func manualUpdateSheetModel(
        state: [String: Any],
        hasPreparedUpdate: Bool,
        now: Date = Date()
    ) -> ManualUpdateSheetModel {
        let phase = state["phase"] as? String ?? "idle"
        let currentVersion = state["currentVersion"] as? String ?? "开发版本"
        let latestVersion = state["latestVersion"] as? String ?? ""
        let message = state["message"] as? String ?? ""
        let retryAt = state["retryAt"] as? String ?? ""
        let coolingDown: Bool = {
            guard !retryAt.isEmpty, let date = ISO8601DateFormatter().date(from: retryAt) else { return false }
            return date > now
        }()

        switch phase {
        case "checking":
            return ManualUpdateSheetModel(
                title: "正在检查 LadyBox 更新…",
                detail: message.isEmpty ? "正在连接版本发布服务，当前版本 \(currentVersion)。" : message,
                progress: nil,
                indeterminate: true,
                primaryTitle: "隐藏到后台",
                primaryAction: .dismiss,
                secondaryTitle: "取消",
                secondaryAction: .cancelAndDismiss
            )
        case "downloading":
            let received = (state["receivedBytes"] as? NSNumber)?.doubleValue ?? 0
            let total = (state["totalBytes"] as? NSNumber)?.doubleValue ?? 0
            let progress = total > 0 ? received / total : nil
            let formatter = ByteCountFormatter()
            formatter.countStyle = .file
            let sizeDetail = total > 0
                ? "已下载 \(formatter.string(fromByteCount: Int64(received))) / \(formatter.string(fromByteCount: Int64(total)))"
                : (message.isEmpty ? "正在下载新版本安装包…" : message)
            return ManualUpdateSheetModel(
                title: latestVersion.isEmpty ? "正在下载 LadyBox 更新…" : "正在下载 LadyBox \(latestVersion)…",
                detail: sizeDetail,
                progress: progress,
                indeterminate: progress == nil,
                primaryTitle: "后台继续下载",
                primaryAction: .dismiss,
                secondaryTitle: "取消下载",
                secondaryAction: .cancelAndDismiss
            )
        case "downloaded", "verifying":
            return ManualUpdateSheetModel(
                title: "正在验证更新包签名…",
                detail: message.isEmpty ? "正在校验 SHA-256 摘要、Apple 开发者签名与完整性。" : message,
                progress: nil,
                indeterminate: true,
                primaryTitle: "后台继续",
                primaryAction: .dismiss,
                secondaryTitle: "取消",
                secondaryAction: .cancelAndDismiss
            )
        case "installing":
            return ManualUpdateSheetModel(
                title: "正在准备安装更新…",
                detail: message.isEmpty ? "请稍候，您的项目文件与设置会完整保留。" : message,
                progress: nil,
                indeterminate: true,
                primaryTitle: "好",
                primaryAction: .dismiss,
                secondaryTitle: nil,
                secondaryAction: nil
            )
        case "available":
            return ManualUpdateSheetModel(
                title: latestVersion.isEmpty ? "发现 LadyBox 新版本" : "发现新版本 LadyBox \(latestVersion)",
                detail: "当前版本 \(currentVersion)。下载并校验签名后，如隔离环境正在运行，安装前会先请您确认。",
                progress: nil,
                indeterminate: false,
                primaryTitle: "下载并安装",
                primaryAction: .install,
                secondaryTitle: "稍后提醒",
                secondaryAction: .dismiss
            )
        case "ready":
            return ManualUpdateSheetModel(
                title: latestVersion.isEmpty ? "新版本已准备就绪" : "LadyBox \(latestVersion) 已准备就绪",
                detail: message.isEmpty ? "更新包已通过 Apple 签名验证，您可以现在安装或稍后继续。" : message,
                progress: nil,
                indeterminate: false,
                primaryTitle: "立即安装",
                primaryAction: .install,
                secondaryTitle: "稍后安装",
                secondaryAction: .dismiss
            )
        case "current":
            return ManualUpdateSheetModel(
                title: "LadyBox 已是最新版本",
                detail: "当前运行版本为 \(currentVersion)，无需更新。",
                progress: nil,
                indeterminate: false,
                primaryTitle: "好",
                primaryAction: .dismiss,
                secondaryTitle: nil,
                secondaryAction: nil
            )
        case "waiting":
            return ManualUpdateSheetModel(
                title: "等待网络连接",
                detail: message.isEmpty
                    ? "当前无法直连更新服务，且 LadyBox 托管代理尚未运行。请检查本机网络或在设置中配置代理后重试。"
                    : message,
                progress: nil,
                indeterminate: false,
                primaryTitle: "重新检查",
                primaryAction: .check,
                secondaryTitle: "关闭",
                secondaryAction: .dismiss
            )
        case "failed":
            let fallbackDetail = hasPreparedUpdate
                ? "更新安装未能完成，请重试或稍后再试。"
                : "未能连接更新服务，请检查网络后重试。"
            let detail = coolingDown
                ? "\(message.isEmpty ? "上次更新检查未完成。" : message)\n检查频率受限，请稍后再试。"
                : (message.isEmpty ? fallbackDetail : message)
            if coolingDown {
                return ManualUpdateSheetModel(
                    title: "暂时无法检查更新",
                    detail: detail,
                    progress: nil,
                    indeterminate: false,
                    primaryTitle: "好",
                    primaryAction: .dismiss,
                    secondaryTitle: nil,
                    secondaryAction: nil
                )
            }
            return ManualUpdateSheetModel(
                title: hasPreparedUpdate ? "安装更新失败" : "检查更新失败",
                detail: detail,
                progress: nil,
                indeterminate: false,
                primaryTitle: hasPreparedUpdate ? "重试安装" : "重试",
                primaryAction: hasPreparedUpdate ? .install : .check,
                secondaryTitle: "关闭",
                secondaryAction: .dismiss
            )
        default:
            return ManualUpdateSheetModel(
                title: "LadyBox 软件更新",
                detail: "当前版本 \(currentVersion)。",
                progress: nil,
                indeterminate: false,
                primaryTitle: "检查更新",
                primaryAction: .check,
                secondaryTitle: "关闭",
                secondaryAction: .dismiss
            )
        }
    }

    static func makeBootstrapUserScript(initialTranslucent: Bool) -> String {
        let translucentValue = initialTranslucent ? "true" : "false"
        return """
        (() => {
          window.cageNativeIMEAvailable = true;
          window.cageNativeDownloadAvailable = true;
          const setInitialAttrs = () => {
            if (!document.documentElement) return;
            if (!window.cageFullScreen) {
              document.documentElement.dataset.macosTitlebar = 'inline';
            }
            if (typeof document.documentElement.dataset.translucent === 'undefined') {
              document.documentElement.dataset.translucent = '\(translucentValue)';
            }
          };
          if (document.documentElement) setInitialAttrs();
          else document.addEventListener('DOMContentLoaded', setInitialAttrs, { once: true });

          const NO_DRAG_SELECTOR = [
            'button', 'a', 'input', 'textarea', 'select', 'option', 'label', 'summary',
            '[role="button"]', '[role="tab"]', '[role="menuitem"]', '[role="switch"]',
            '[role="combobox"]', '[role="listbox"]', '[role="slider"]',
            '[contenteditable="true"]', '.browser-tabs', '.macos-titlebar-no-drag',
            '[data-macos-no-drag]', '.modal-scrim', '.box-control-popover'
          ].join(',');

          const DRAG_ZONE_SELECTOR = '.workbench-topbar, .initialization-brand, .macos-titlebar-drag';

          const isTitlebarDragTarget = (event) => {
            if (window.cageFullScreen) return false;
            if (event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented) return false;
            const target = event.target instanceof Element ? event.target : null;
            if (!target) return false;
            if (target.closest(NO_DRAG_SELECTOR)) return false;
            if (target.closest('[role="dialog"]')) return false;
            if (target.closest(DRAG_ZONE_SELECTOR)) return true;
            return event.clientY >= 0 && event.clientY <= 38;
          };

          const postGesture = (gesture) => {
            try {
              window.webkit?.messageHandlers?.cageTitlebar?.postMessage({ gesture });
            } catch {}
          };

          let dragCleanup = null;
          document.addEventListener('mousedown', (event) => {
            if (dragCleanup) {
              dragCleanup();
              dragCleanup = null;
            }
            if (!isTitlebarDragTarget(event)) return;
            event.preventDefault();
            if (event.detail === 2) {
              postGesture('doubleClick');
              return;
            }
            if (event.detail !== 1) return;
            const startX = event.screenX;
            const startY = event.screenY;
            const onMove = (moveEvent) => {
              if (Math.hypot(moveEvent.screenX - startX, moveEvent.screenY - startY) < 3) return;
              cleanup();
              postGesture('drag');
            };
            const cleanup = () => {
              window.removeEventListener('mousemove', onMove, true);
              window.removeEventListener('mouseup', cleanup, true);
              window.removeEventListener('blur', cleanup, true);
              if (dragCleanup === cleanup) dragCleanup = null;
            };
            dragCleanup = cleanup;
            window.addEventListener('mousemove', onMove, true);
            window.addEventListener('mouseup', cleanup, true);
            window.addEventListener('blur', cleanup, true);
          }, false);
        })();
        """
    }

    static let systemWakeScript = """
    (async () => {
      window.dispatchEvent(new Event('cage-system-wake'));
      try {
        const ctxRes = await fetch('/api/client/context', { credentials: 'same-origin' });
        if (!ctxRes.ok) return;
        const ctx = await ctxRes.json();
        const connId = ctx?.connection_id || '';
        if (!connId) return;
        const headers = { 'X-Cage-Connection': connId };
        const statusRes = await fetch('/api/status', { credentials: 'same-origin', headers });
        if (!statusRes.ok) return;
        const status = await statusRes.json();
        if (!status?.vm_running || status?.job?.running) return;
        const safety = status?.safety || {};
        const gate = safety?.gate || null;
        const gateReason = typeof gate?.reason === 'string' ? gate.reason : '';
        const paused = Boolean(
          safety?.network_paused ||
          status?.network_paused ||
          gateReason.includes('已手动暂停外网')
        );
        if (paused) return;
        let proxyConfigured;
        if (typeof safety?.proxy_configured === 'boolean') {
          proxyConfigured = safety.proxy_configured;
        } else {
          const proxyRes = await fetch('/api/proxy', { credentials: 'same-origin', headers });
          if (!proxyRes.ok) return;
          const proxy = await proxyRes.json();
          proxyConfigured = Boolean(proxy?.active);
        }
        if (!proxyConfigured) return;
        const gateMode = gate?.mode || '';
        if (gateMode === 'checking') return;
        const gateUntil = Date.parse(gate?.until || '');
        const gateOpen = gateMode === 'open' && (!Number.isFinite(gateUntil) || gateUntil > Date.now());
        const hasSafetyError = Boolean(safety?.error || status?.network_error);
        const needsRecheck = !gateOpen || hasSafetyError;
        if (needsRecheck) {
          await fetch('/api/safety/check', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: '{}'
          });
        }
      } catch {}
    })();
    """

    static func isControlledMainFrameURL(_ url: URL?, expectedPort: Int) -> Bool {
        guard expectedPort > 0,
              let url,
              url.scheme?.lowercased() == "http",
              url.host?.lowercased() == "localhost",
              url.user == nil,
              url.password == nil,
              url.port == expectedPort else {
            return false
        }
        return true
    }

    static func isControlledSubframeSource(
        isMainFrame: Bool,
        originProtocol: String,
        originHost: String,
        originPort: Int,
        requestURL: URL?,
        expectedPort: Int,
        expectedIdePort: Int
    ) -> Bool {
        guard !isMainFrame else { return false }
        let proto = originProtocol.lowercased()
        let host = originHost.lowercased()
        if proto == "http", host == "localhost",
           (expectedIdePort > 0 && originPort == expectedIdePort) || (expectedPort > 0 && originPort == expectedPort) {
            return true
        }
        // Sandboxed VS Code webview iframes (such as the Claude Code panel) may carry an
        // opaque securityOrigin ("" / "" / 0) while hosted inside the controlled IDE frame.
        if proto.isEmpty, host.isEmpty, originPort == 0, let requestURL {
            let reqScheme = requestURL.scheme?.lowercased()
            if reqScheme == "http",
               requestURL.host?.lowercased() == "localhost",
               requestURL.user == nil,
               requestURL.password == nil,
               let port = requestURL.port,
               (expectedIdePort > 0 && port == expectedIdePort) || (expectedPort > 0 && port == expectedPort) {
                return true
            }
            if reqScheme == "blob",
               expectedIdePort > 0,
               requestURL.absoluteString.hasPrefix("blob:http://localhost:\(expectedIdePort)/") {
                return true
            }
            if expectedIdePort > 0,
               requestURL.absoluteString == "about:blank" || requestURL.absoluteString == "about:srcdoc" {
                return true
            }
        }
        return false
    }

    static func isRoutableExternalURL(
        _ url: URL?,
        expectedPort: Int,
        expectedIdePort: Int
    ) -> Bool {
        guard let url else { return false }
        let raw = url.absoluteString
        guard !raw.isEmpty, raw.utf8.count <= maxExternalURLLength else { return false }
        guard let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https" else {
            return false
        }
        guard let host = url.host?.lowercased(), !host.isEmpty else { return false }
        // Never bounce the host workbench or IDE reverse-proxy origin back into the guest browser.
        if scheme == "http", host == "localhost", let port = url.port,
           port == expectedPort || (expectedIdePort > 0 && port == expectedIdePort) {
            return false
        }
        return true
    }

    static func externalURLDispatchScript(for url: URL) -> String? {
        let payload: [String: String] = ["url": url.absoluteString]
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              var json = String(data: data, encoding: .utf8) else {
            return nil
        }
        json = json
            .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
            .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
        return "window.dispatchEvent(new CustomEvent(\"cage-open-external-url\", { detail: \(json) }));"
    }

    static func openProjectPathDispatchScript(for path: String) -> String? {
        guard let data = try? JSONSerialization.data(withJSONObject: ["path": path]),
              var json = String(data: data, encoding: .utf8) else {
            return nil
        }
        json = json
            .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
            .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
        return """
        (() => {
          const detail = \(json);
          window.__cagePendingOpenProjectPath = detail.path;
          window.dispatchEvent(new CustomEvent('cage-open-project-path', { detail }));
          if (typeof window.__cagePendingOpenProjectPath === 'string' && window.__cagePendingOpenProjectPath.length > 0) {
            window.cageNativeAction?.('openProject');
          }
        })();
        """
    }

    static func notificationClickDispatchScript(project: String?, sessionId: String?) -> String? {
        var payload: [String: String] = [:]
        if let project = project?.trimmingCharacters(in: .whitespacesAndNewlines), !project.isEmpty {
            payload["project"] = project
        }
        if let sessionId = sessionId?.trimmingCharacters(in: .whitespacesAndNewlines), !sessionId.isEmpty {
            payload["sessionId"] = sessionId
        }
        guard !payload.isEmpty,
              let data = try? JSONSerialization.data(withJSONObject: payload),
              var json = String(data: data, encoding: .utf8) else {
            return nil
        }
        json = json
            .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
            .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
        return "window.dispatchEvent(new CustomEvent(\"ladybox:notification-click\", { detail: \(json) }));"
    }

    static func nativeDownloadDispatchScript(
        status: String,
        filename: String,
        suggestedFilename: String? = nil,
        error: String? = nil
    ) -> String? {
        var payload: [String: Any] = [
            "status": status,
            "filename": filename,
            "suggestedFilename": suggestedFilename ?? filename,
        ]
        if let error, !error.isEmpty {
            payload["error"] = error
        }
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              var json = String(data: data, encoding: .utf8) else {
            return nil
        }
        json = json
            .replacingOccurrences(of: "\u{2028}", with: "\\u2028")
            .replacingOccurrences(of: "\u{2029}", with: "\\u2029")
        return "window.dispatchEvent(new CustomEvent('cage-native-download', { detail: \(json) }));"
    }

    static func finalizeDownloadedFile(from stagingURL: URL, to finalURL: URL) throws {
        let fm = FileManager()
        if fm.fileExists(atPath: finalURL.path) {
            do {
                _ = try fm.replaceItemAt(finalURL, withItemAt: stagingURL, backupItemName: nil, options: [.usingNewMetadataOnly])
                return
            } catch {
                let sibling = finalURL.deletingLastPathComponent()
                    .appendingPathComponent(".\(finalURL.lastPathComponent).ladybox-\(UUID().uuidString).tmp")
                defer { try? fm.removeItem(at: sibling) }
                try fm.copyItem(at: stagingURL, to: sibling)
                _ = try fm.replaceItemAt(finalURL, withItemAt: sibling, backupItemName: nil, options: [.usingNewMetadataOnly])
                try? fm.removeItem(at: stagingURL)
                return
            }
        }
        do {
            try fm.moveItem(at: stagingURL, to: finalURL)
        } catch {
            let sibling = finalURL.deletingLastPathComponent()
                .appendingPathComponent(".\(finalURL.lastPathComponent).ladybox-\(UUID().uuidString).tmp")
            defer { try? fm.removeItem(at: sibling) }
            try fm.copyItem(at: stagingURL, to: sibling)
            try fm.moveItem(at: sibling, to: finalURL)
            try? fm.removeItem(at: stagingURL)
        }
    }

    static func finalizeDownloadedFileAsync(
        from stagingURL: URL,
        to finalURL: URL,
        stagingDir: URL?,
        completion: @escaping (Error?) -> Void
    ) {
        DispatchQueue.global(qos: .userInitiated).async {
            let finalizeError: Error?
            do {
                try finalizeDownloadedFile(from: stagingURL, to: finalURL)
                finalizeError = nil
            } catch {
                finalizeError = error
            }
            if let stagingDir {
                try? FileManager().removeItem(at: stagingDir)
            }
            DispatchQueue.main.async {
                completion(finalizeError)
            }
        }
    }

    static func isExpectedUnpublishedUpdateError(_ message: String) -> Bool {
        let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        let lowered = trimmed.lowercased()
        if lowered.contains("http 404") || lowered.contains("status 404") || lowered.contains("404 not found") {
            return true
        }
        let markers = [
            "更新源找不到请求的版本",
            "找不到请求的版本或安装包",
            "未被源码仓库收录",
            "尚未发布",
            "未发布",
        ]
        return markers.contains { trimmed.contains($0) }
    }

    struct UpdateFailureDiagnosticFilter {
        private(set) var lastMessage: String?
        private(set) var lastRecordedAt: Date?
        let dedupeWindow: TimeInterval

        init(dedupeWindow: TimeInterval = 30 * 60) {
            self.dedupeWindow = dedupeWindow
        }

        mutating func shouldRecord(phase: String, message: String, now: Date = Date()) -> Bool {
            if phase != "failed" {
                if ["current", "available", "ready", "downloading", "verifying", "installing"].contains(phase) {
                    lastMessage = nil
                    lastRecordedAt = nil
                }
                return false
            }
            let normalized = message.trimmingCharacters(in: .whitespacesAndNewlines)
            let effectiveMessage = normalized.isEmpty ? "unknown error" : normalized
            if CageShellPolicy.isExpectedUnpublishedUpdateError(effectiveMessage) {
                return false
            }
            if lastMessage == effectiveMessage,
               let lastRecordedAt,
               now.timeIntervalSince(lastRecordedAt) < dedupeWindow {
                return false
            }
            lastMessage = effectiveMessage
            lastRecordedAt = now
            return true
        }
    }
}

/// Tracks running `fileCommand` subprocesses so confirmed termination never leaves orphaned helpers.
final class CageActiveProcessTracker {
    private let lock = NSLock()
    private var entries: [UUID: (process: Process, protectsQuit: Bool)] = [:]
    private var terminated = false

    @discardableResult
    func register(_ process: Process, protectsQuit: Bool) -> UUID? {
        lock.lock()
        defer { lock.unlock() }
        if terminated {
            return nil
        }
        let id = UUID()
        entries[id] = (process, protectsQuit)
        return id
    }

    func unregister(_ id: UUID) {
        lock.lock()
        entries.removeValue(forKey: id)
        lock.unlock()
    }

    var quitProtectingCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return entries.values.filter { $0.protectsQuit && $0.process.isRunning }.count
    }

    var activeCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return entries.count
    }

    @discardableResult
    func terminateAll(markTerminated: Bool = true) -> [Process] {
        lock.lock()
        if markTerminated {
            terminated = true
        }
        let snapshot = entries.values.map(\.process)
        entries.removeAll()
        lock.unlock()
        for process in snapshot {
            CageUpdateFiles.stop(process)
        }
        return snapshot
    }
}

/// Ensures a deferred `applicationShouldTerminate` (.terminateLater) settles exactly once
/// across JS confirmation, early `quitNow`, JS failure, or the 3s fallback timeout.
final class CageQuitDispatchGate {
    enum Resolution: Equatable {
        case handledByWorkbench
        case quitNow
        case fallbackToNative
        case timedOut
    }

    private var active = false
    private var timeoutItem: DispatchWorkItem?
    private var onResolve: ((Resolution) -> Void)?

    var isActive: Bool { active }

    func begin(
        timeout: TimeInterval = CageShellPolicy.quitDispatchTimeoutSeconds,
        queue: DispatchQueue = .main,
        onResolve: @escaping (Resolution) -> Void
    ) {
        cancel()
        active = true
        self.onResolve = onResolve
        let item = DispatchWorkItem { [weak self] in
            self?.resolve(.timedOut)
        }
        timeoutItem = item
        queue.asyncAfter(deadline: .now() + timeout, execute: item)
    }

    @discardableResult
    func resolve(_ resolution: Resolution) -> Bool {
        guard active else { return false }
        active = false
        timeoutItem?.cancel()
        timeoutItem = nil
        let callback = onResolve
        onResolve = nil
        callback?(resolution)
        return true
    }

    func cancel() {
        active = false
        timeoutItem?.cancel()
        timeoutItem = nil
        onResolve = nil
    }
}

#if !CAGE_SHELL_TESTS
@main
#endif
final class CageApp: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandlerWithReply, NSMenuItemValidation, UNUserNotificationCenterDelegate {
    private static let frameAutosaveName = "CageMainWindow"
    private static let appearanceDefaultsKey = "cage.windowAppearance"
    private static let defaultCanvasLightHex = "#ffffff"
    private static let defaultCanvasDarkHex = "#09090b"
    private static let defaultCanvasLight = NSColor(srgbRed: 1.0, green: 1.0, blue: 1.0, alpha: 1)
    private static let defaultCanvasDark = NSColor(srgbRed: 9.0 / 255.0, green: 9.0 / 255.0, blue: 11.0 / 255.0, alpha: 1)

    private final class ActiveDownload {
        let download: WKDownload
        var suggestedFilename = "download"
        var finalURL: URL?
        var stagingURL: URL?
        var stagingDir: URL?
        var userCanceled = false

        init(download: WKDownload) {
            self.download = download
        }
    }

    private var window: NSWindow!
    private var webView: CageWebView!
    private var nativeInput: CageNativeInput!
    private var titlebarHandler: CageTitlebarMessageHandler?
    private var connectionHandler: CageConnectionMessageHandler?
    private var webViewTitleObservation: NSKeyValueObservation?
    private var activeConnectionId = "local"
    private var expectedPort = 0
    private var expectedIdePort = 0
    private var allowQuit = false
    private var nativeQuitConfirmed = false
    private var quitConfirmationInProgress = false
    private var nativeFilePanelOpen = false
    private var activeDownloads: [ObjectIdentifier: ActiveDownload] = [:]
    private var finalizingDownloadCount = 0
    private let fileCommandTracker = CageActiveProcessTracker()
    private let quitDispatchGate = CageQuitDispatchGate()
    private var fileSelections: [String: (paths: [String], expires: Date)] = [:]
    private var clipboardGeneration = 0
    private var clipboardCopies: [String: [String]] = [:]
    private var clipboardReaders: [UUID: [String]] = [:]
    private var clipboardPending = Set<String>()
    private var clipboardReleasing = Set<String>()
    private var clipboardCacheLoaded = false
    private var clipboardCacheTimer: Timer?
    private var lastPasteboardChangeCount: Int = -1

    // Boot / error UI hierarchy
    private var backdrop: NSVisualEffectView!
    private var statusContainer: NSStackView!
    private var brandIconView: NSImageView!
    private var spinner: NSProgressIndicator!
    private var statusTitle: NSTextField!
    private var loading: NSTextField!
    private var actionRow: NSStackView!
    private var retry: NSButton!
    private var exportDiagnosticsButton: NSButton!
    private var completeUpdateButton: NSButton!
    private var existingEnvironmentButton: NSButton!
    private var statusPillView: NSVisualEffectView?
    private var statusPillHideWorkItem: DispatchWorkItem?

    // Menus & lifecycle state
    private var completeUpdateMenu: NSMenuItem!
    private var checkUpdateMenu: NSMenuItem!
    private var controllerNeedsUpdate = false
    private var appUpdater: CageAppUpdater!
    private var isBootstrapping = false
    private var bootstrapGeneration = 0
    private var hasRevealedWebView = false
    private var pendingRevealWorkItem: DispatchWorkItem?
    private var workbenchReadyReceived = false
    private var webContentCrashCount = 0
    private var lastWebContentCrashAt: Date?
    private var pendingRecoveryBannerMessage: String?
    private var pendingOpenProjectPath: String?
    private var wakeWorkItem: DispatchWorkItem?

    // Manual update check sheet
    private var updateSheet: CageUpdateSheetController?
    private let updateSheetPresenter = CageWindowSheetPresenter()
    private var lastNotifiedUpdatePhase = ""
    private var updateFailureDiagnostics = CageShellPolicy.UpdateFailureDiagnosticFilter()

    private var canPresentWindowSheet: Bool {
        window != nil && window.attachedSheet == nil
    }

    private var canPresentFilePanel: Bool {
        !nativeFilePanelOpen && canPresentWindowSheet
    }

    private var currentQuitProtectionState: CageShellPolicy.QuitProtectionState {
        let activeDownloadCount = activeDownloads.values.filter { !$0.userCanceled }.count
        return CageShellPolicy.QuitProtectionState(
            activeDownloadCount: activeDownloadCount,
            finalizingDownloadCount: finalizingDownloadCount,
            activeFileCommandCount: fileCommandTracker.quitProtectingCount,
            hasModalSheetOrPanel: nativeFilePanelOpen || window?.attachedSheet != nil
        )
    }

    deinit {
        webViewTitleObservation?.invalidate()
        webViewTitleObservation = nil
    }

    private struct DesktopEntry {
        let status: String
        let url: URL?
        let idePort: Int
        let message: String
    }

    static func main() {
        CageProfile.pinEnvironment()
        // Suppress legacy osascript "Script Editor" notifications in desktop mode;
        // LadyBox presents branded notifications through UNUserNotificationCenter.
        setenv("AGENT_VM_NOTIFY", "0", 1)
        NSSetUncaughtExceptionHandler { exception in
            CageDiagnostics.record("Uncaught native exception: \(exception.name.rawValue): \(exception.reason ?? "")\n\(exception.callStackSymbols.joined(separator: "\n"))")
        }
        let app = NSApplication.shared
        let delegate = CageApp()
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        withExtendedLifetime(delegate) { app.run() }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let appearance = UserDefaults.standard.dictionary(forKey: Self.appearanceDefaultsKey) ?? [:]
        let mode = appearance["mode"] as? String ?? "system"
        NSApp.appearance = Self.nsAppearance(for: mode)
        makeMenus()

        window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1200, height: 780),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.title = "LadyBox"
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.titlebarSeparatorStyle = .none
        let titlebarToolbar = NSToolbar(identifier: "LadyBoxTitlebar")
        titlebarToolbar.allowsUserCustomization = false
        titlebarToolbar.autosavesConfiguration = false
        titlebarToolbar.displayMode = .iconOnly
        window.toolbar = titlebarToolbar
        window.toolbarStyle = .unifiedCompact
        window.minSize = NSSize(width: 900, height: 560)
        window.isReleasedWhenClosed = false
        window.delegate = self

        // Restore saved window position/size first; only center on first launch or when off-screen.
        let restoredFrame = window.setFrameUsingName(Self.frameAutosaveName)
        window.setFrameAutosaveName(Self.frameAutosaveName)
        if !restoredFrame {
            fitInitialWindowToVisibleScreen(window)
            window.center()
        } else {
            ensureWindowOnScreen(window)
        }

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "cage")
        let handler = CageTitlebarMessageHandler(expectedPort: { [weak self] in self?.expectedPort ?? 0 }) { [weak self] gesture in
            DispatchQueue.main.async {
                guard let self else { return }
                if gesture == "drag" {
                    self.webView.performNativeTitlebarDrag()
                } else if gesture == "doubleClick" {
                    self.webView.performNativeTitlebarDoubleClick()
                }
            }
        }
        titlebarHandler = handler
        config.userContentController.add(handler, name: "cageTitlebar")
        let connHandler = CageConnectionMessageHandler(expectedPort: { [weak self] in self?.expectedPort ?? 0 }) { [weak self] connectionId in
            DispatchQueue.main.async {
                self?.activeConnectionId = connectionId
            }
        }
        connectionHandler = connHandler
        config.userContentController.add(connHandler, name: "cageConnection")
        let initialTranslucent = appearance["translucent"] as? Bool ?? true
        config.userContentController.addUserScript(WKUserScript(
            source: CageShellPolicy.makeBootstrapUserScript(initialTranslucent: initialTranslucent),
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))

        webView = CageWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.allowsMagnification = false
        webView.allowsBackForwardNavigationGestures = false
        webView.setValue(false, forKey: "drawsBackground")
        webView.underPageBackgroundColor = .clear
        webView.isHidden = true
        webView.alphaValue = 0
        webView.onInterceptKeyEquivalent = { [weak self] action, event in
            guard let self,
                  self.webView != nil,
                  !self.webView.isHidden,
                  !self.isBootstrapping,
                  self.canPresentFilePanel,
                  self.window?.isKeyWindow == true else {
                return false
            }
            self.passthroughAction(action, triggerEvent: event)
            return true
        }
        startObservingWebViewTitle()

        let content = window.contentView!
        backdrop = NSVisualEffectView(frame: content.bounds)
        backdrop.autoresizingMask = [.width, .height]
        backdrop.material = .sidebar
        backdrop.blendingMode = .behindWindow
        backdrop.state = .followsWindowActiveState
        content.addSubview(backdrop)
        content.addSubview(webView)

        nativeInput = CageNativeInput(frame: .zero)
        nativeInput.configure(web: webView)
        content.addSubview(nativeInput)

        NSLayoutConstraint.activate([
            webView.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            webView.topAnchor.constraint(equalTo: content.topAnchor),
            webView.bottomAnchor.constraint(equalTo: content.bottomAnchor),
        ])

        setupStatusOverlay(in: content)
        applyAppearance(appearance)

        appUpdater = CageAppUpdater(
            bundleURL: Bundle.main.bundleURL,
            onChange: { [weak self] state in self?.handleUpdaterStateChanged(state) },
            quit: { [weak self] in
                self?.nativeQuitConfirmed = true
                self?.allowQuit = true
                NSApp.terminate(nil)
            },
            reconnect: { [weak self] in self?.bootstrap() },
            confirmStop: { [weak self] version, detail, decision in
                self?.presentStopConfirmationForUpdate(version: version, detail: detail, decision: decision)
            }
        )

        setupNotifications()
        NSWorkspace.shared.notificationCenter.addObserver(
            self,
            selector: #selector(handleSystemWake(_:)),
            name: NSWorkspace.didWakeNotification,
            object: nil
        )
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleScreenParametersChanged(_:)),
            name: NSApplication.didChangeScreenParametersNotification,
            object: nil
        )

        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        bootstrap()
    }

    private func setupStatusOverlay(in content: NSView) {
        brandIconView = NSImageView()
        brandIconView.image = NSApp.applicationIconImage
        brandIconView.imageScaling = .scaleProportionallyUpOrDown
        brandIconView.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            brandIconView.widthAnchor.constraint(equalToConstant: 64),
            brandIconView.heightAnchor.constraint(equalToConstant: 64),
        ])

        spinner = NSProgressIndicator()
        spinner.style = .spinning
        spinner.controlSize = .regular
        spinner.isDisplayedWhenStopped = false
        spinner.translatesAutoresizingMaskIntoConstraints = false

        statusTitle = NSTextField(labelWithString: "正在启动 LadyBox")
        statusTitle.font = NSFont.systemFont(ofSize: 15, weight: .semibold)
        statusTitle.textColor = .labelColor
        statusTitle.alignment = .center
        statusTitle.maximumNumberOfLines = 2
        statusTitle.lineBreakMode = .byWordWrapping

        loading = NSTextField(wrappingLabelWithString: "正在连接本机工作台，请稍候…")
        loading.font = NSFont.systemFont(ofSize: 13, weight: .regular)
        loading.textColor = .secondaryLabelColor
        loading.alignment = .center
        loading.maximumNumberOfLines = 5
        loading.preferredMaxLayoutWidth = 460

        retry = NSButton(title: "重试连接", target: self, action: #selector(retryConnection))
        retry.bezelStyle = .rounded
        retry.keyEquivalent = "\r"
        retry.isHidden = true

        exportDiagnosticsButton = NSButton(title: "导出诊断包", target: self, action: #selector(exportDiagnosticsFromMenu))
        exportDiagnosticsButton.bezelStyle = .rounded
        exportDiagnosticsButton.isHidden = true

        completeUpdateButton = NSButton(title: "保存后停止环境并完成更新", target: self, action: #selector(completePendingUpdate))
        completeUpdateButton.bezelStyle = .rounded
        completeUpdateButton.isHidden = true

        existingEnvironmentButton = NSButton(title: "继续打开现有环境", target: self, action: #selector(openExistingEnvironment))
        existingEnvironmentButton.bezelStyle = .rounded
        existingEnvironmentButton.isHidden = true

        actionRow = NSStackView(views: [retry, completeUpdateButton, existingEnvironmentButton, exportDiagnosticsButton])
        actionRow.orientation = .horizontal
        actionRow.alignment = .centerY
        actionRow.spacing = 10
        actionRow.isHidden = true

        statusContainer = NSStackView(views: [brandIconView, spinner, statusTitle, loading, actionRow])
        statusContainer.orientation = .vertical
        statusContainer.alignment = .centerX
        statusContainer.spacing = 12
        statusContainer.setCustomSpacing(16, after: brandIconView)
        statusContainer.setCustomSpacing(6, after: statusTitle)
        statusContainer.setCustomSpacing(18, after: loading)
        statusContainer.translatesAutoresizingMaskIntoConstraints = false
        content.addSubview(statusContainer)

        NSLayoutConstraint.activate([
            statusContainer.centerXAnchor.constraint(equalTo: content.centerXAnchor),
            statusContainer.centerYAnchor.constraint(equalTo: content.centerYAnchor, constant: -10),
            statusContainer.widthAnchor.constraint(lessThanOrEqualToConstant: 500),
            statusContainer.leadingAnchor.constraint(greaterThanOrEqualTo: content.leadingAnchor, constant: 32),
            statusContainer.trailingAnchor.constraint(lessThanOrEqualTo: content.trailingAnchor, constant: -32),
        ])
    }

    // MARK: - Inline Titlebar Fullscreen Sync & Subtle Recovery HUD

    private func showNativeStatusPill(_ message: String) {
        guard let content = window?.contentView else { return }
        statusPillHideWorkItem?.cancel()
        statusPillView?.removeFromSuperview()

        let pill = NSVisualEffectView()
        pill.material = .hudWindow
        pill.blendingMode = .withinWindow
        pill.state = .active
        pill.wantsLayer = true
        pill.layer?.cornerRadius = 14
        pill.layer?.masksToBounds = true
        pill.layer?.borderWidth = 0.5
        pill.layer?.borderColor = NSColor.separatorColor.withAlphaComponent(0.45).cgColor
        pill.translatesAutoresizingMaskIntoConstraints = false

        let label = NSTextField(labelWithString: message)
        label.font = NSFont.systemFont(ofSize: 12.5, weight: .medium)
        label.textColor = .labelColor
        label.alignment = .center
        label.translatesAutoresizingMaskIntoConstraints = false
        pill.addSubview(label)
        content.addSubview(pill)

        NSLayoutConstraint.activate([
            label.leadingAnchor.constraint(equalTo: pill.leadingAnchor, constant: 14),
            label.trailingAnchor.constraint(equalTo: pill.trailingAnchor, constant: -14),
            label.topAnchor.constraint(equalTo: pill.topAnchor, constant: 6),
            label.bottomAnchor.constraint(equalTo: pill.bottomAnchor, constant: -6),
            pill.centerXAnchor.constraint(equalTo: content.centerXAnchor),
            pill.topAnchor.constraint(equalTo: content.topAnchor, constant: 46),
        ])
        statusPillView = pill

        let hideItem = DispatchWorkItem { [weak self, weak pill] in
            guard let self, let pill, self.statusPillView === pill else { return }
            if NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
                pill.removeFromSuperview()
                self.statusPillView = nil
                return
            }
            NSAnimationContext.runAnimationGroup({ context in
                context.duration = 0.25
                pill.animator().alphaValue = 0
            }, completionHandler: {
                DispatchQueue.main.async {
                    pill.removeFromSuperview()
                    if self.statusPillView === pill {
                        self.statusPillView = nil
                    }
                }
            })
        }
        statusPillHideWorkItem = hideItem
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.8, execute: hideItem)
    }

    private func syncTitlebarState(fullScreen: Bool? = nil) {
        guard window != nil, webView != nil else { return }
        let isFull = fullScreen ?? window.styleMask.contains(.fullScreen)
        let script = isFull
            ? "window.cageFullScreen = true; if (document.documentElement) delete document.documentElement.dataset.macosTitlebar;"
            : "window.cageFullScreen = false; if (document.documentElement) document.documentElement.dataset.macosTitlebar = 'inline';"
        webView.evaluateJavaScript(script, completionHandler: nil)
    }

    // MARK: - Window Geometry & Multi-Screen Clamping

    private func fitInitialWindowToVisibleScreen(_ window: NSWindow) {
        guard let visible = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame else { return }
        var frame = window.frame
        frame.size.width = min(frame.width, max(window.minSize.width, floor(visible.width * 0.92)))
        frame.size.height = min(frame.height, max(window.minSize.height, floor(visible.height * 0.90)))
        frame.size.width = min(frame.width, visible.width)
        frame.size.height = min(frame.height, visible.height)
        window.setFrame(frame, display: false)
    }

    private func ensureWindowOnScreen(_ window: NSWindow) {
        guard !window.styleMask.contains(.fullScreen) else { return }
        let screens = NSScreen.screens
        guard !screens.isEmpty else { return }
        let frame = window.frame
        let isVisibleOnAnyScreen = screens.contains { screen in
            let visible = screen.visibleFrame
            let overlap = visible.intersection(frame)
            let titlebarReachable = frame.maxY <= visible.maxY + 8 && frame.maxY >= visible.minY + 44
            return !overlap.isNull && overlap.width >= 160 && overlap.height >= 100 && titlebarReachable
        }
        guard !isVisibleOnAnyScreen else { return }

        let targetVisible = (window.screen ?? NSScreen.main ?? screens[0]).visibleFrame
        let width = min(max(frame.width, min(window.minSize.width, targetVisible.width)), targetVisible.width)
        let height = min(max(frame.height, min(window.minSize.height, targetVisible.height)), targetVisible.height)
        let clampedX = min(max(frame.origin.x, targetVisible.minX), targetVisible.maxX - width)
        let clampedY = min(max(frame.origin.y, targetVisible.minY), targetVisible.maxY - height)
        window.setFrame(NSRect(x: clampedX, y: clampedY, width: width, height: height), display: true)
    }

    @objc private func handleScreenParametersChanged(_ notification: Notification) {
        guard let window else { return }
        ensureWindowOnScreen(window)
    }

    // MARK: - Menus (Apple HIG Standard 6 Menus)

    private func makeMenus() {
        let main = CageKeyEquivalentMenu()
        main.onPerformKeyEquivalent = { [weak self] event in
            guard let self, let webView = self.webView else {
                return false
            }
            if let command = webView.consumeForwardedEditCommand(for: event) {
                webView.performNativeUndoRedo(command: command)
                return true
            }
            if webView.consumeForwardedPassthroughEvent(event) {
                return true
            }
            return false
        }

        // 1. Application menu
        let appItem = NSMenuItem()
        main.addItem(appItem)
        let appMenu = NSMenu(title: "LadyBox")
        appItem.submenu = appMenu
        appMenu.addItem(withTitle: "关于 LadyBox", action: #selector(about), keyEquivalent: "")
        checkUpdateMenu = appMenu.addItem(withTitle: "检查应用更新…", action: #selector(checkApplicationUpdate), keyEquivalent: "")
        completeUpdateMenu = appMenu.addItem(withTitle: "完成待安装更新…", action: #selector(completePendingUpdate), keyEquivalent: "")
        completeUpdateMenu.isHidden = true
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "设置…", action: #selector(settings), keyEquivalent: ",")
        appMenu.addItem(.separator())
        let servicesItem = NSMenuItem(title: "服务", action: nil, keyEquivalent: "")
        let servicesMenu = NSMenu(title: "服务")
        servicesItem.submenu = servicesMenu
        appMenu.addItem(servicesItem)
        NSApp.servicesMenu = servicesMenu
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "隐藏 LadyBox", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let hideOthers = appMenu.addItem(withTitle: "隐藏其他", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(withTitle: "显示全部", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "退出 LadyBox…", action: #selector(requestQuit), keyEquivalent: "q")

        // 2. File menu
        let file = NSMenu(title: "文件")
        file.addItem(withTitle: "新建对话", action: #selector(newConversation), keyEquivalent: "n")
        file.addItem(withTitle: "打开项目…", action: #selector(openProject), keyEquivalent: "o")
        file.addItem(.separator())
        file.addItem(withTitle: "新建网页", action: #selector(newTab), keyEquivalent: "t")
        let terminal = file.addItem(withTitle: "新建终端", action: #selector(newTerminal), keyEquivalent: "\r")
        terminal.keyEquivalentModifierMask = [.command, .shift]
        file.addItem(withTitle: "关闭当前标签", action: #selector(closeTab), keyEquivalent: "w")
        file.addItem(.separator())
        let closeWin = file.addItem(withTitle: "关闭窗口（保留环境）", action: #selector(closeWindow), keyEquivalent: "w")
        closeWin.keyEquivalentModifierMask = [.command, .shift]
        let fileItem = NSMenuItem(title: "文件", action: nil, keyEquivalent: "")
        fileItem.submenu = file
        main.addItem(fileItem)

        // 3. Edit menu
        let edit = NSMenu(title: "编辑")
        edit.addItem(withTitle: "撤销", action: #selector(editUndo), keyEquivalent: "z")
        let redo = edit.addItem(withTitle: "重做", action: #selector(editRedo), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        edit.addItem(.separator())
        edit.addItem(withTitle: "剪切", action: #selector(editCut), keyEquivalent: "x")
        edit.addItem(withTitle: "复制", action: #selector(editCopy), keyEquivalent: "c")
        edit.addItem(withTitle: "粘贴", action: #selector(editPaste), keyEquivalent: "v")
        edit.addItem(withTitle: "全选", action: #selector(editSelectAll), keyEquivalent: "a")
        edit.addItem(.separator())
        let emojiItem = edit.addItem(withTitle: "表情与符号", action: #selector(NSApplication.orderFrontCharacterPalette(_:)), keyEquivalent: " ")
        emojiItem.keyEquivalentModifierMask = [.command, .control]
        let editItem = NSMenuItem(title: "编辑", action: nil, keyEquivalent: "")
        editItem.submenu = edit
        main.addItem(editItem)

        // 4. View menu
        let viewMenu = NSMenu(title: "显示")
        viewMenu.addItem(withTitle: "显示/隐藏侧栏", action: #selector(toggleSidebar), keyEquivalent: "b")
        viewMenu.addItem(withTitle: "显示/隐藏终端面板", action: #selector(toggleTerminal), keyEquivalent: "j")
        let toggleIdeItem = viewMenu.addItem(withTitle: "切换完整 IDE", action: #selector(toggleIdeMode), keyEquivalent: "e")
        toggleIdeItem.keyEquivalentModifierMask = [.command, .shift]
        viewMenu.addItem(.separator())
        viewMenu.addItem(withTitle: "重新加载", action: #selector(reloadCurrent), keyEquivalent: "r")
        let reloadAppItem = viewMenu.addItem(withTitle: "重载应用界面", action: #selector(reloadWorkbench), keyEquivalent: "r")
        reloadAppItem.keyEquivalentModifierMask = [.command, .option]
        viewMenu.addItem(.separator())
        viewMenu.addItem(withTitle: "实际大小", action: #selector(resetPageZoom), keyEquivalent: "0")
        let zoomInPlus = viewMenu.addItem(withTitle: "放大", action: #selector(zoomInPage), keyEquivalent: "+")
        zoomInPlus.keyEquivalentModifierMask = [.command]
        // Also match ⌘= without Shift on US keyboards while displaying a single "放大 ⌘+" item.
        let zoomInEquals = viewMenu.addItem(withTitle: "放大", action: #selector(zoomInPage), keyEquivalent: "=")
        zoomInEquals.keyEquivalentModifierMask = [.command]
        zoomInEquals.isHidden = true
        viewMenu.addItem(withTitle: "缩小", action: #selector(zoomOutPage), keyEquivalent: "-")
        viewMenu.addItem(.separator())
        let fullScreenItem = viewMenu.addItem(withTitle: "进入全屏", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
        fullScreenItem.keyEquivalentModifierMask = [.command, .control]
        let viewMenuItem = NSMenuItem(title: "显示", action: nil, keyEquivalent: "")
        viewMenuItem.submenu = viewMenu
        main.addItem(viewMenuItem)

        // 5. Window menu
        let windowMenu = NSMenu(title: "窗口")
        windowMenu.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windowMenu.addItem(withTitle: "缩放", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        windowMenu.addItem(.separator())
        windowMenu.addItem(withTitle: "前置全部窗口", action: #selector(NSApplication.arrangeInFront(_:)), keyEquivalent: "")
        let windowMenuItem = NSMenuItem(title: "窗口", action: nil, keyEquivalent: "")
        windowMenuItem.submenu = windowMenu
        main.addItem(windowMenuItem)
        NSApp.windowsMenu = windowMenu

        // 6. Help menu
        let helpMenu = NSMenu(title: "帮助")
        helpMenu.addItem(withTitle: "LadyBox 使用文档", action: #selector(openDocumentation), keyEquivalent: "")
        helpMenu.addItem(withTitle: "版本发布说明", action: #selector(openReleases), keyEquivalent: "")
        helpMenu.addItem(withTitle: "问题反馈…", action: #selector(openIssues), keyEquivalent: "")
        helpMenu.addItem(.separator())
        helpMenu.addItem(withTitle: "导出诊断包…", action: #selector(exportDiagnosticsFromMenu), keyEquivalent: "")
        let helpMenuItem = NSMenuItem(title: "帮助", action: nil, keyEquivalent: "")
        helpMenuItem.submenu = helpMenu
        main.addItem(helpMenuItem)
        NSApp.helpMenu = helpMenu

        NSApp.mainMenu = main
    }

    func validateMenuItem(_ menuItem: NSMenuItem) -> Bool {
        let workbenchUsable = webView != nil && !webView.isHidden && !isBootstrapping && canPresentFilePanel
        switch menuItem.action {
        case #selector(settings), #selector(openProject), #selector(newConversation),
             #selector(newTab), #selector(newTerminal),
             #selector(toggleSidebar), #selector(toggleTerminal), #selector(toggleIdeMode),
             #selector(reloadCurrent), #selector(reloadWorkbench),
             #selector(resetPageZoom), #selector(zoomInPage), #selector(zoomOutPage):
            return workbenchUsable
        case #selector(closeTab):
            if webView == nil || webView.isHidden {
                return CageShellPolicy.canCloseWindow(
                    windowVisible: window?.isVisible == true,
                    canPresentWindowSheet: canPresentWindowSheet,
                    nativeFilePanelOpen: nativeFilePanelOpen
                )
            }
            return workbenchUsable
        case #selector(closeWindow):
            return CageShellPolicy.canCloseWindow(
                windowVisible: window?.isVisible == true,
                canPresentWindowSheet: canPresentWindowSheet,
                nativeFilePanelOpen: nativeFilePanelOpen
            )
        case #selector(completePendingUpdate):
            return controllerNeedsUpdate && !isBootstrapping && canPresentWindowSheet
        case #selector(checkApplicationUpdate):
            let phase = appUpdater?.currentState["phase"] as? String ?? "idle"
            if appUpdater?.isBusy == true {
                menuItem.title = "查看应用更新进度…"
            } else if appUpdater?.hasPreparedUpdate == true {
                menuItem.title = phase == "failed" ? "重试待安装的应用更新…" : "安装已就绪的应用更新…"
            } else {
                menuItem.title = "检查应用更新…"
            }
            return !nativeFilePanelOpen
        case #selector(exportDiagnosticsFromMenu):
            return canPresentFilePanel
        default:
            return true
        }
    }

    func applicationDockMenu(_ sender: NSApplication) -> NSMenu? {
        let menu = NSMenu(title: "LadyBox")
        let statusText: String
        if isBootstrapping {
            statusText = "状态：正在启动工作台…"
        } else if controllerNeedsUpdate {
            statusText = "状态：有待完成的版本更新"
        } else if webView != nil && !webView.isHidden {
            statusText = "状态：工作台已连接"
        } else {
            statusText = "状态：等待重新连接"
        }
        let header = NSMenuItem(title: statusText, action: nil, keyEquivalent: "")
        header.isEnabled = false
        menu.addItem(header)
        menu.addItem(.separator())

        menu.addItem(withTitle: "打开 LadyBox 窗口", action: #selector(showMainWindowAction), keyEquivalent: "")
        let ready = webView != nil && !webView.isHidden && !isBootstrapping
        let openItem = menu.addItem(withTitle: "打开项目…", action: #selector(dockOpenProject), keyEquivalent: "")
        openItem.isEnabled = ready
        let termItem = menu.addItem(withTitle: "新建终端", action: #selector(dockNewTerminal), keyEquivalent: "")
        termItem.isEnabled = ready
        let settingsItem = menu.addItem(withTitle: "打开设置…", action: #selector(dockOpenSettings), keyEquivalent: "")
        settingsItem.isEnabled = ready
        menu.addItem(.separator())
        menu.addItem(withTitle: "检查应用更新…", action: #selector(checkApplicationUpdate), keyEquivalent: "")
        return menu
    }

    // MARK: - Menu & Dock Actions

    @objc private func editUndo() { edit("undo", fallback: "undo:") }
    @objc private func editRedo() { edit("redo", fallback: "redo:") }
    @objc private func editCut() { edit("cut", fallback: "cut:") }
    @objc private func editCopy() { edit("copy", fallback: "copy:") }
    @objc private func editPaste() { edit("paste", fallback: "paste:") }
    @objc private func editSelectAll() { edit("selectAll", fallback: "selectAll:") }

    private func edit(_ command: String, fallback: String) {
        let triggerEvent = (NSApp.mainMenu as? CageKeyEquivalentMenu)?.activeKeyEquivalentEvent ?? NSApp.currentEvent
        let isUndoRedo = command == "undo" || command == "redo"

        // Defensive check in case a bounced Undo/Redo event reaches edit() directly.
        if isUndoRedo, let triggerEvent, webView != nil,
           let bouncedCommand = webView.consumeForwardedEditCommand(for: triggerEvent) {
            webView.performNativeUndoRedo(command: bouncedCommand)
            return
        }

        if nativeFilePanelOpen || window?.attachedSheet != nil {
            NSApp.sendAction(Selector(fallback), to: nil, from: self)
            return
        }

        webView.evaluateJavaScript("window.cageEditAction?.('\(command)') ?? false") { [weak self] result, _ in
            guard let self else { return }
            if (result as? Bool) == true {
                return
            }
            if isUndoRedo && self.webView.isHoldingFirstResponder {
                _ = self.webView.forwardUndoRedoKeyEquivalent(command: command, originalEvent: triggerEvent)
                return
            }
            NSApp.sendAction(Selector(fallback), to: nil, from: self)
        }
    }

    @objc private func about() {
        let version = Bundle.main.object(forInfoDictionaryKey: "CageVersion") as? String
            ?? Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
            ?? "开发版本"
        var summary = "透明隔离的本机 AI 编程工作台\n为智能体提供独立的沙箱环境，守护本机文件与账号隐私。"
        if controllerNeedsUpdate {
            summary += "\n\n当前仍连接上一版本后台，保存文件后即可完成版本切换。"
        }
        let paragraph = NSMutableParagraphStyle()
        paragraph.alignment = .center
        paragraph.lineSpacing = 4
        let credits = NSAttributedString(
            string: summary,
            attributes: [
                .font: NSFont.systemFont(ofSize: 11.5),
                .foregroundColor: NSColor.secondaryLabelColor,
                .paragraphStyle: paragraph,
            ]
        )
        NSApp.orderFrontStandardAboutPanel(options: [
            .applicationName: "LadyBox",
            .applicationVersion: version,
            .credits: credits,
        ])
    }

    @objc private func openDocumentation() {
        if let url = URL(string: "https://github.com/realchendahuang/LadyBox/blob/main/docs/getting-started.md") {
            NSWorkspace.shared.open(url)
        }
    }

    @objc private func openReleases() {
        if let url = URL(string: "https://github.com/realchendahuang/LadyBox/releases") {
            NSWorkspace.shared.open(url)
        }
    }

    @objc private func openIssues() {
        if let url = URL(string: "https://github.com/realchendahuang/LadyBox/issues") {
            NSWorkspace.shared.open(url)
        }
    }

    @objc private func exportDiagnosticsFromMenu() {
        guard canPresentFilePanel else { return }
        let panel = NSSavePanel()
        panel.title = "导出诊断包"
        panel.nameFieldStringValue = "ladybox-diagnostics.zip"
        panel.allowedContentTypes = [.zip]
        nativeFilePanelOpen = true
        panel.beginSheetModal(for: window) { response in
            self.nativeFilePanelOpen = false
            guard response == .OK, let url = panel.url else { return }
            let connection = CageShellPolicy.sanitizedConnectionID(self.activeConnectionId)
            self.fileCommand(["diagnostics", "--json", "--connection", connection, url.path]) { _, error in
                guard self.canPresentWindowSheet else { return }
                let alert = NSAlert()
                if let error {
                    alert.alertStyle = .warning
                    alert.messageText = "未能导出诊断包"
                    alert.informativeText = error
                } else {
                    alert.alertStyle = .informational
                    alert.messageText = "诊断包已导出"
                    alert.informativeText = "已保存到 \(url.lastPathComponent)，不包含敏感密钥。"
                    alert.addButton(withTitle: "在访达中显示")
                    alert.addButton(withTitle: "好")
                    alert.beginSheetModal(for: self.window) { choice in
                        if choice == .alertFirstButtonReturn {
                            NSWorkspace.shared.activateFileViewerSelecting([url])
                        }
                    }
                    return
                }
                alert.addButton(withTitle: "好")
                alert.beginSheetModal(for: self.window, completionHandler: nil)
            }
        }
    }

    @objc private func showMainWindowAction() { showMainWindow() }
    @objc private func dockOpenProject() { showMainWindow(); openProject() }
    @objc private func dockNewTerminal() { showMainWindow(); newTerminal() }
    @objc private func dockOpenSettings() { showMainWindow(); settings() }

    @objc private func settings() { action("settings") }
    @objc private func openProject() { action("openProject") }
    @objc private func newConversation() { action("newConversation") }
    @objc private func newTab() { passthroughAction("newTab") }
    @objc private func newTerminal() { action("newTerminal") }
    @objc private func toggleSidebar() { action("toggleSidebar") }
    @objc private func toggleTerminal() { action("toggleTerminal") }
    @objc private func toggleIdeMode() { action("toggleIdeMode") }
    @objc private func reloadCurrent() { action("reload") }
    @objc private func reloadWorkbench() {
        guard webView != nil, !isBootstrapping else { return }
        if CageShellPolicy.isControlledMainFrameURL(webView.url, expectedPort: expectedPort) {
            webView.reload()
        } else {
            bootstrap()
        }
    }
    @objc private func resetPageZoom() {
        routeZoomAction("zoomReset", deltaSteps: 0)
    }
    @objc private func zoomInPage() {
        routeZoomAction("zoomIn", deltaSteps: 1)
    }
    @objc private func zoomOutPage() {
        routeZoomAction("zoomOut", deltaSteps: -1)
    }
    @objc private func closeTab() {
        if webView == nil || webView.isHidden {
            guard canPresentWindowSheet && !nativeFilePanelOpen else { return }
            window.close()
            return
        }
        passthroughAction("closeTab")
    }
    @objc private func closeWindow() {
        guard canPresentWindowSheet && !nativeFilePanelOpen else { return }
        window.close()
    }
    @objc private func requestQuit() { NSApp.terminate(nil) }

    @objc private func checkApplicationUpdate() {
        guard let appUpdater else { return }
        showMainWindow()
        let current = appUpdater.currentState
        let phase = current["phase"] as? String ?? "idle"
        let shouldStartCheck = !appUpdater.isBusy
            && !appUpdater.hasPreparedUpdate
            && phase != "available"
            && phase != "ready"
        let nextState = shouldStartCheck ? appUpdater.handle("check") : appUpdater.handle("status")
        presentManualUpdateSheet(with: nextState)
    }

    @objc private func retryConnection() {
        webContentCrashCount = 0
        bootstrap()
    }

    @objc private func openExistingEnvironment() {
        webContentCrashCount = 0
        bootstrap(options: ["--existing"])
    }

    @objc private func completePendingUpdate() {
        guard canPresentWindowSheet else { return }
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "保存文件后完成更新"
        alert.informativeText = "这会停止现有隔离环境和终端任务，再切换到新版后台。您的项目文件与登录状态会完整保留，请先保存编辑器中未保存的修改。"
        alert.addButton(withTitle: "已保存，停止并更新")
        alert.addButton(withTitle: "继续当前工作")
        alert.beginSheetModal(for: window) { response in
            if response == .alertFirstButtonReturn {
                self.bootstrap(options: ["--complete-update"])
            }
        }
    }

    private func action(_ name: String) {
        webView.evaluateJavaScript("window.cageNativeAction?.('\(name)')", completionHandler: nil)
    }

    private func passthroughAction(_ name: String, triggerEvent explicitEvent: NSEvent? = nil) {
        let triggerEvent = explicitEvent
            ?? (NSApp.mainMenu as? CageKeyEquivalentMenu)?.activeKeyEquivalentEvent
            ?? NSApp.currentEvent
        if let triggerEvent, webView != nil, webView.consumeForwardedPassthroughEvent(triggerEvent) {
            return
        }
        if let triggerEvent, triggerEvent.type == .keyDown, triggerEvent.isARepeat {
            return
        }
        guard let webView else { return }
        webView.callAsyncJavaScript(
            CageShellPolicy.passthroughActionScript,
            arguments: ["action": name],
            in: nil,
            in: .page
        ) { [weak self] result in
            guard let self, let webView = self.webView,
                  let win = webView.window,
                  CageShellPolicy.canDispatchDeferredWebViewAction(
                      webViewHidden: webView.isHidden,
                      windowVisible: win.isVisible,
                      windowKey: win.isKeyWindow,
                      holdingFirstResponder: webView.isHoldingFirstResponder
                  ) else { return }
            let handled: Bool
            switch result {
            case .success(let value):
                handled = (value as? Bool) ?? true
            case .failure:
                handled = true
            }
            if !handled, let triggerEvent {
                _ = webView.forwardPassthroughKeyEquivalent(originalEvent: triggerEvent)
            }
        }
    }

    private func routeZoomAction(_ command: String, deltaSteps: Int) {
        let triggerEvent = (NSApp.mainMenu as? CageKeyEquivalentMenu)?.activeKeyEquivalentEvent ?? NSApp.currentEvent
        if let triggerEvent, webView != nil, webView.consumeForwardedPassthroughEvent(triggerEvent) {
            return
        }
        guard let webView else { return }
        webView.callAsyncJavaScript(
            CageShellPolicy.zoomActionRouteScript,
            arguments: ["action": command],
            in: nil,
            in: .page
        ) { [weak self] result in
            guard let self, let webView = self.webView,
                  let win = webView.window else { return }
            let rawRoute: String
            switch result {
            case .success(let value):
                rawRoute = (value as? String) ?? "page"
            case .failure:
                rawRoute = "page"
            }
            let route = (rawRoute == "handled" || rawRoute == "terminal") ? rawRoute : "page"
            guard CageShellPolicy.canDispatchDeferredZoomAction(
                route: route,
                webViewHidden: webView.isHidden,
                windowVisible: win.isVisible,
                windowKey: win.isKeyWindow,
                holdingFirstResponder: webView.isHoldingFirstResponder
            ) else { return }
            if route == "terminal" {
                if let triggerEvent, triggerEvent.type == .keyDown {
                    _ = webView.forwardPassthroughKeyEquivalent(originalEvent: triggerEvent)
                } else {
                    webView.evaluateJavaScript(
                        CageShellPolicy.terminalZoomFallbackScript(deltaSteps: deltaSteps),
                        completionHandler: nil
                    )
                }
                return
            }
            if deltaSteps == 0 {
                webView.pageZoom = CageShellPolicy.defaultPageZoom
            } else {
                webView.pageZoom = CageShellPolicy.nextPageZoom(current: webView.pageZoom, deltaSteps: deltaSteps)
            }
        }
    }

    // MARK: - Open Folder via Dock Drag or `open -a LadyBox <dir>`

    func application(_ application: NSApplication, open urls: [URL]) {
        guard let folder = urls.first(where: { url in
            guard url.isFileURL else { return false }
            let values = try? url.resourceValues(forKeys: [.isDirectoryKey])
            return values?.isDirectory == true
        }) else {
            showMainWindow()
            return
        }
        let path = folder.standardizedFileURL.path
        showMainWindow()
        if workbenchReadyReceived && webView != nil && !webView.isHidden {
            dispatchOpenProjectPath(path)
        } else {
            pendingOpenProjectPath = path
        }
    }

    private func dispatchOpenProjectPath(_ path: String) {
        guard webView != nil,
              let script = CageShellPolicy.openProjectPathDispatchScript(for: path) else { return }
        webView.evaluateJavaScript(script, completionHandler: nil)
    }

    // MARK: - Manual Update Sheet & Stop Confirmation

    private func handleUpdaterStateChanged(_ state: [String: Any]) {
        let phase = state["phase"] as? String ?? "idle"
        let message = state["message"] as? String ?? ""
        if updateFailureDiagnostics.shouldRecord(phase: phase, message: message) {
            let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
            CageDiagnostics.record("App update failed: " + (trimmed.isEmpty ? "unknown error" : trimmed))
        }
        if let data = try? JSONSerialization.data(withJSONObject: state),
           let json = String(data: data, encoding: .utf8) {
            webView?.evaluateJavaScript("window.dispatchEvent(new CustomEvent('cage-app-update',{detail:\(json)}));", completionHandler: nil)
        }
        if updateSheetPresenter.isActive {
            updateManualUpdateSheet(with: state)
        }
        if phase != lastNotifiedUpdatePhase {
            lastNotifiedUpdatePhase = phase
            if phase == "ready" && !isWindowForegroundActive() {
                let ver = state["latestVersion"] as? String ?? ""
                postNativeNotification(
                    id: "ladybox-update-ready",
                    title: "LadyBox 更新已准备就绪",
                    body: ver.isEmpty ? "新版本已通过验证，点击返回窗口确认安装。" : "LadyBox \(ver) 已通过签名验证，点击返回窗口确认安装。"
                )
            }
        }
    }

    private func presentManualUpdateSheet(with state: [String: Any]) {
        guard window != nil else { return }
        let controller = updateSheet ?? CageUpdateSheetController()
        updateSheet = controller
        updateManualUpdateSheet(with: state)
        _ = updateSheetPresenter.present(controller.panel, on: window)
    }

    private func dismissManualUpdateSheet(completion: (() -> Void)? = nil) {
        updateSheetPresenter.dismiss(updateSheet?.panel, on: window, completion: completion)
    }

    private func performManualUpdateAction(_ updateAction: CageShellPolicy.ManualUpdateAction) {
        switch updateAction {
        case .dismiss:
            dismissManualUpdateSheet()
        case .check:
            if let next = appUpdater?.handle("check") {
                updateManualUpdateSheet(with: next)
            }
        case .install:
            if let next = appUpdater?.handle("install") {
                updateManualUpdateSheet(with: next)
            }
        case .cancelAndDismiss:
            _ = appUpdater?.handle("cancel")
            dismissManualUpdateSheet()
        }
    }

    private func updateManualUpdateSheet(with state: [String: Any]) {
        guard let controller = updateSheet else { return }
        let model = CageShellPolicy.manualUpdateSheetModel(
            state: state,
            hasPreparedUpdate: appUpdater?.hasPreparedUpdate == true
        )
        let secondaryHandler: (() -> Void)? = model.secondaryAction.map { action in
            { [weak self] in self?.performManualUpdateAction(action) }
        }
        controller.configure(
            title: model.title,
            detail: model.detail,
            progress: model.progress,
            indeterminate: model.indeterminate,
            primaryTitle: model.primaryTitle,
            primaryAction: { [weak self] in self?.performManualUpdateAction(model.primaryAction) },
            secondaryTitle: model.secondaryTitle,
            secondaryAction: secondaryHandler
        )
    }

    private func presentStopConfirmationForUpdate(version: String, detail: String, decision: @escaping (Bool) -> Void) {
        showMainWindow()
        dismissManualUpdateSheet { [weak self] in
            guard let self, self.canPresentWindowSheet, let window = self.window else {
                decision(false)
                return
            }
            let alert = NSAlert()
            alert.alertStyle = .warning
            alert.messageText = version.isEmpty ? "停止隔离环境并安装更新？" : "停止隔离环境并安装 LadyBox \(version)？"
            let extra = detail.isEmpty ? "" : "\n\n\(detail)"
            alert.informativeText = "新版本已通过 Apple 签名验证。完成安装前需要先停止运行中的隔离环境与终端会话并重启应用。\n\n您的项目文件、设置与登录状态都会完整保留，请先保存编辑器中未提交的修改。\(extra)"
            alert.addButton(withTitle: "立即停止环境并重启安装")
            alert.addButton(withTitle: "稍后安装")
            alert.beginSheetModal(for: window) { response in
                decision(response == .alertFirstButtonReturn)
            }
        }
    }

    // MARK: - Native Notifications (UNUserNotificationCenter)

    private var canUseUserNotifications: Bool {
        Bundle.main.bundleURL.pathExtension == "app" && Bundle.main.bundleIdentifier != nil
    }

    private func setupNotifications() {
        guard canUseUserNotifications else { return }
        // Register delegate only; defer system authorization prompt until the first
        // real notification is posted so cold launch never steals focus.
        UNUserNotificationCenter.current().delegate = self
    }

    private func isWindowForegroundActive() -> Bool {
        guard let window else { return false }
        return NSApp.isActive && window.isVisible && !window.isMiniaturized && window.occlusionState.contains(.visible)
    }

    private func postNativeNotification(id: String, title: String, body: String, userInfo: [AnyHashable: Any] = [:]) {
        guard canUseUserNotifications else { return }
        let center = UNUserNotificationCenter.current()
        let deliver = {
            let content = UNMutableNotificationContent()
            content.title = title
            content.body = body
            content.sound = .default
            if !userInfo.isEmpty {
                content.userInfo = userInfo
            }
            let request = UNNotificationRequest(identifier: id, content: content, trigger: nil)
            center.add(request, withCompletionHandler: nil)
        }
        center.getNotificationSettings { settings in
            switch settings.authorizationStatus {
            case .authorized, .provisional:
                deliver()
            case .notDetermined:
                center.requestAuthorization(options: [.alert, .sound]) { granted, _ in
                    if granted { deliver() }
                }
            default:
                break
            }
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        if isWindowForegroundActive() {
            completionHandler([])
        } else {
            completionHandler([.banner, .sound])
        }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
        let userInfo = response.notification.request.content.userInfo
        let project = userInfo["project"] as? String
        let sessionId = userInfo["session_id"] as? String
        DispatchQueue.main.async {
            self.showMainWindow()
            if let script = CageShellPolicy.notificationClickDispatchScript(project: project, sessionId: sessionId) {
                self.webView?.evaluateJavaScript(script, completionHandler: nil)
            }
            completionHandler()
        }
    }

    // MARK: - Workbench Entry Bootstrap & Smooth Reveal

    private func requestEntry(options: [String] = [], timeout: TimeInterval = 20, _ completion: @escaping (Result<DesktopEntry, Error>) -> Void) {
        guard let executable = Bundle.main.url(forResource: "cage", withExtension: nil) else {
            completion(.failure(NSError(domain: "LadyBox", code: 1, userInfo: [NSLocalizedDescriptionKey: "应用组件不完整，请重新安装 LadyBox。"])))
            return
        }
        DispatchQueue.global(qos: .userInitiated).async {
            let process = Process()
            process.executableURL = executable
            process.arguments = ["desktop", "--json"] + options
            var environment = ProcessInfo.processInfo.environment
            environment["CAGE_DESKTOP_OWNER_PID"] = String(ProcessInfo.processInfo.processIdentifier)
            environment["AGENT_VM_NOTIFY"] = "0"
            process.environment = environment
            let output = Pipe()
            process.standardOutput = output
            process.standardError = FileHandle.nullDevice

            let lock = NSLock()
            var timedOut = false
            let expiration = DispatchWorkItem {
                lock.lock()
                timedOut = true
                lock.unlock()
                if process.isRunning {
                    process.terminate()
                    let pid = process.processIdentifier
                    DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 2) {
                        if process.isRunning { Darwin.kill(pid, SIGKILL) }
                    }
                }
            }

            do {
                try process.run()
                DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + timeout, execute: expiration)
                let data = output.fileHandleForReading.readDataToEndOfFile()
                process.waitUntilExit()
                expiration.cancel()

                lock.lock()
                let didTimeOut = timedOut
                lock.unlock()
                if didTimeOut {
                    let message = "启动工作台响应超时（超过 \(Int(timeout)) 秒）。您的本地数据与配置均安全保留，请点击「重试连接」；若持续超时，可导出诊断包排查。"
                    throw NSError(domain: "LadyBox", code: NSURLErrorTimedOut, userInfo: [NSLocalizedDescriptionKey: message])
                }

                let result = try JSONSerialization.jsonObject(with: data) as? [String: Any]
                let message = result?["message"] as? String ?? "本机工作台未能按预期启动，请点击「重试连接」。"
                guard process.terminationStatus == 0, let status = result?["status"] as? String else {
                    throw NSError(domain: "LadyBox", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
                }
                let rawIdePort = result?["ide_port"] as? Int ?? 0
                let idePort = (1024...65535).contains(rawIdePort) ? rawIdePort : 0
                if status == "upgrade_pending" {
                    DispatchQueue.main.async {
                        completion(.success(DesktopEntry(status: status, url: nil, idePort: 0, message: message)))
                    }
                    return
                }
                guard let raw = result?["url"] as? String,
                      let url = URL(string: raw),
                      url.scheme == "http",
                      url.host == "localhost",
                      url.port != nil,
                      url.fragment?.isEmpty == false else {
                    throw NSError(domain: "LadyBox", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
                }
                DispatchQueue.main.async {
                    completion(.success(DesktopEntry(status: status, url: url, idePort: idePort, message: "")))
                }
            } catch {
                expiration.cancel()
                DispatchQueue.main.async { completion(.failure(error)) }
            }
        }
    }

    private func bootstrap(options: [String] = [], statusHeading: String? = nil, statusDetail: String? = nil) {
        guard !isBootstrapping else { return }
        isBootstrapping = true
        bootstrapGeneration += 1
        let generation = bootstrapGeneration
        pendingRevealWorkItem?.cancel()
        pendingRevealWorkItem = nil
        hasRevealedWebView = false
        workbenchReadyReceived = false
        activeConnectionId = "local"

        statusTitle.stringValue = statusHeading ?? (options.contains("--complete-update") ? "正在切换到新版后台" : "正在启动 LadyBox")
        loading.stringValue = statusDetail ?? (options.contains("--complete-update")
            ? "正在安全停止现有隔离环境并完成更新，项目文件与设置会保留…"
            : "正在连接本机工作台，请稍候…")
        statusContainer.isHidden = false
        statusContainer.alphaValue = 1
        spinner.isHidden = false
        spinner.startAnimation(nil)
        retry.isHidden = true
        exportDiagnosticsButton.isHidden = true
        completeUpdateButton.isHidden = true
        existingEnvironmentButton.isHidden = true
        actionRow.isHidden = true
        webView.isHidden = true
        webView.alphaValue = 0

        let timeout: TimeInterval = options.contains("--complete-update") ? 60 : 20
        requestEntry(options: options, timeout: timeout) { [weak self] result in
            guard let self, self.bootstrapGeneration == generation else { return }
            self.isBootstrapping = false
            switch result {
            case .success(let entry):
                self.controllerNeedsUpdate = entry.status != "ready"
                self.completeUpdateMenu.isHidden = !self.controllerNeedsUpdate
                self.window.title = self.controllerNeedsUpdate ? "LadyBox（更新待完成）" : "LadyBox"
                if let url = entry.url {
                    self.expectedPort = url.port!
                    self.expectedIdePort = entry.idePort != self.expectedPort ? entry.idePort : 0
                    let loadURL = CageShellPolicy.navigationURLWithNonce(url)
                    self.webView.load(URLRequest(url: loadURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30))
                } else {
                    self.showUpgradePending(entry.message)
                }
            case .failure(let error):
                CageDiagnostics.record("Workbench startup failed: \(error)")
                let message = error.localizedDescription
                if message.unicodeScalars.contains(where: { (0x4E00...0x9FFF).contains($0.value) }) {
                    self.showError(title: "暂时未能打开 LadyBox 工作台", detail: message)
                } else {
                    self.showError(
                        title: "暂时未能打开 LadyBox 工作台",
                        detail: "本机服务尚未完成初始化。您的项目文件与配置均安全保留，请点击「重试连接」；若持续异常，可导出诊断包排查。"
                    )
                }
            }
        }
    }

    private func showError(title: String, detail: String) {
        CageDiagnostics.record("\(title): \(detail)")
        pendingRevealWorkItem?.cancel()
        pendingRevealWorkItem = nil
        hasRevealedWebView = false
        spinner.stopAnimation(nil)
        spinner.isHidden = true
        statusTitle.stringValue = title
        loading.stringValue = detail
        retry.isHidden = false
        retry.keyEquivalent = "\r"
        exportDiagnosticsButton.isHidden = false
        completeUpdateButton.isHidden = true
        completeUpdateButton.keyEquivalent = ""
        existingEnvironmentButton.isHidden = true
        actionRow.isHidden = false
        statusContainer.isHidden = false
        statusContainer.alphaValue = 1
        webView.isHidden = true
        webView.alphaValue = 0
    }

    private func showUpgradePending(_ detail: String) {
        spinner.stopAnimation(nil)
        spinner.isHidden = true
        statusTitle.stringValue = "已有新版 LadyBox 待切换"
        loading.stringValue = detail.isEmpty
            ? "检测到上一版本的隔离环境仍在运行。请先保存文件后切换至新版后台，或继续打开现有环境。"
            : detail
        retry.isHidden = true
        retry.keyEquivalent = ""
        exportDiagnosticsButton.isHidden = true
        completeUpdateButton.isHidden = false
        completeUpdateButton.keyEquivalent = "\r"
        existingEnvironmentButton.isHidden = false
        actionRow.isHidden = false
        statusContainer.isHidden = false
        statusContainer.alphaValue = 1
        webView.isHidden = true
        webView.alphaValue = 0
    }

    private func scheduleWebViewReveal(delay: TimeInterval) {
        guard !hasRevealedWebView else { return }
        pendingRevealWorkItem?.cancel()
        let item = DispatchWorkItem { [weak self] in
            self?.revealWebViewIfNeeded()
        }
        pendingRevealWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: item)
    }

    private func revealWebViewIfNeeded() {
        guard !hasRevealedWebView, webView != nil else { return }
        pendingRevealWorkItem?.cancel()
        pendingRevealWorkItem = nil
        hasRevealedWebView = true
        webView.isHidden = false
        syncWindowTitle()

        let finishReveal = {
            self.spinner.stopAnimation(nil)
            self.statusContainer.isHidden = true
            self.retry.isHidden = true
            self.exportDiagnosticsButton.isHidden = true
            self.completeUpdateButton.isHidden = true
            self.existingEnvironmentButton.isHidden = true
            self.actionRow.isHidden = true
            self.webView.alphaValue = 1
            self.window.makeFirstResponder(self.webView)
            self.publishWindowVisibility()
            if let recoveryMessage = self.pendingRecoveryBannerMessage {
                self.pendingRecoveryBannerMessage = nil
                self.showNativeStatusPill(recoveryMessage)
            }
        }

        if NSWorkspace.shared.accessibilityDisplayShouldReduceMotion {
            finishReveal()
            return
        }

        NSAnimationContext.runAnimationGroup({ context in
            context.duration = 0.22
            context.timingFunction = CAMediaTimingFunction(name: .easeOut)
            self.webView.animator().alphaValue = 1
            self.statusContainer.animator().alphaValue = 0
        }, completionHandler: {
            DispatchQueue.main.async { finishReveal() }
        })
    }

    // MARK: - Files & Clipboard Bridge Helpers

    private func browserFile(_ operation: String, id: String, connection: String = "local", path: String? = nil, reply: @escaping (Any?, String?) -> Void) {
        guard UUID(uuidString: id) != nil else { reply(nil, "下载标识无效"); return }
        let safeConnection = CageShellPolicy.sanitizedConnectionID(connection)
        fileCommand(["browser-file", "--json", "--connection", safeConnection, operation, id] + (path.map { [$0] } ?? []), reply: reply)
    }

    private func clipboardCacheCommand(_ command: String, id: String = "", reply: @escaping (Any?, String?) -> Void) {
        guard let data = try? JSONSerialization.data(withJSONObject: ["action": command, "cache_id": id]),
              let request = String(data: data, encoding: .utf8) else { reply(nil, "剪贴板缓存请求无效"); return }
        fileCommand(["clipboard-files", "--json", "cache", request], replyLimit: 30 << 20, seconds: 10, reply: reply)
    }

    private func watchClipboardCaches() {
        guard clipboardCacheTimer == nil else { return }
        // Poll at 5s interval paired with applicationDidBecomeActive to lower idle wakeups.
        clipboardCacheTimer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
            self?.collectClipboardCaches()
        }
        restoreClipboardCaches()
    }

    private func restoreClipboardCaches() {
        clipboardCacheCommand("list") { result, _ in
            self.clipboardCacheLoaded = true
            for selection in (result as? [String: Any])?["selections"] as? [[String: Any]] ?? [] {
                if let id = selection["cache_id"] as? String, let paths = selection["paths"] as? [String], !paths.isEmpty {
                    self.clipboardCopies[id] = paths
                }
            }
            self.collectClipboardCaches()
        }
    }

    private func releaseClipboardCache(_ id: String, completion: @escaping () -> Void = {}) {
        guard !id.isEmpty else { completion(); return }
        clipboardReleasing.insert(id)
        clipboardCacheCommand("release", id: id) { _, error in
            self.clipboardReleasing.remove(id)
            if error == nil { self.clipboardCopies.removeValue(forKey: id) }
            completion()
        }
    }

    private func collectClipboardCaches() {
        guard clipboardCacheLoaded, !clipboardCopies.isEmpty else { return }
        if NSApp.isHidden || !(window?.isVisible ?? true) { return }
        let changeCount = NSPasteboard.general.changeCount
        if changeCount == lastPasteboardChangeCount && clipboardReaders.isEmpty { return }
        lastPasteboardChangeCount = changeCount
        let selected = (NSPasteboard.general.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? []).map(\.path)
        let readers = clipboardReaders.values.flatMap { $0 }
        for (id, paths) in clipboardCopies {
            guard !clipboardPending.contains(id), !clipboardReleasing.contains(id), let first = paths.first else { continue }
            let root = URL(fileURLWithPath: first).deletingLastPathComponent().standardizedFileURL.path
            let referenced = (selected + readers).contains { path in
                let normalized = URL(fileURLWithPath: path).standardizedFileURL.path
                return normalized == root || normalized.hasPrefix(root + "/") || root.hasPrefix(normalized + "/")
            }
            if !referenced { releaseClipboardCache(id) }
        }
    }

    private func fileCommand(_ arguments: [String], replyLimit: Int = 65536, seconds: TimeInterval = 1800, reply: @escaping (Any?, String?) -> Void) {
        guard let executable = Bundle.main.url(forResource: "cage", withExtension: nil) else { reply(nil, "无法找到文件传递组件"); return }
        let protectsQuit = CageShellPolicy.fileCommandProtectsQuit(arguments)
        let tracker = fileCommandTracker
        DispatchQueue.global(qos: .userInitiated).async {
            let process = Process()
            process.executableURL = executable
            process.arguments = arguments
            let output = Pipe()
            process.standardOutput = output
            process.standardError = FileHandle.nullDevice
            do {
                try process.run()
                guard let trackedId = tracker.register(process, protectsQuit: protectsQuit) else {
                    CageUpdateFiles.stop(process)
                    DispatchQueue.main.async { reply(nil, "应用正在退出") }
                    return
                }
                defer { tracker.unregister(trackedId) }
                let timeout = DispatchWorkItem { CageUpdateFiles.stop(process) }
                DispatchQueue.global().asyncAfter(deadline: .now() + seconds, execute: timeout)
                defer { timeout.cancel() }
                let data = output.fileHandleForReading.readDataToEndOfFile()
                process.waitUntilExit()
                guard data.count <= replyLimit, let result = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                    throw CageUpdateError("文件操作未返回有效结果")
                }
                DispatchQueue.main.async {
                    reply(process.terminationStatus == 0 ? result : nil, process.terminationStatus == 0 ? nil : result["message"] as? String ?? "文件操作失败")
                }
            } catch {
                CageDiagnostics.record(error.localizedDescription)
                DispatchQueue.main.async { reply(nil, error.localizedDescription) }
            }
        }
    }

    private func rememberFiles(_ urls: [URL]) throws -> [String: Any] {
        guard !urls.isEmpty, urls.count <= 100 else { throw CageUpdateError("请选择 1 至 100 个文件") }
        for url in urls {
            guard url.isFileURL, url.host == nil || url.host == "" || url.host == "localhost" else { throw CageUpdateError("请选择本机文件") }
            let values = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
            guard values.isRegularFile == true, values.isSymbolicLink != true else { throw CageUpdateError("请选择普通文件，暂不支持文件夹或链接") }
            guard let size = values.fileSize, size <= 2 * 1024 * 1024 * 1024 else { throw CageUpdateError("每个文件不能超过 2 GB") }
        }
        let now = Date()
        fileSelections = fileSelections.filter { $0.value.expires > now }
        if fileSelections.count >= 16, let oldest = fileSelections.min(by: { $0.value.expires < $1.value.expires }) {
            fileSelections.removeValue(forKey: oldest.key)
        }
        let id = UUID().uuidString
        fileSelections[id] = (urls.map(\.path), now.addingTimeInterval(600))
        return ["fileSelection": id, "count": urls.count]
    }

    // MARK: - Appearance, Dynamic Dual-Color Cache & True Vibrancy

    private static func nsAppearance(for mode: String) -> NSAppearance? {
        switch mode {
        case "dark": return NSAppearance(named: .darkAqua)
        case "light": return NSAppearance(named: .aqua)
        default: return nil
        }
    }

    private static func parseHexColor(_ hexString: String?) -> (color: NSColor, isDark: Bool)? {
        guard let hexString,
              hexString.range(of: "^#[0-9a-fA-F]{6}$", options: .regularExpression) != nil,
              let value = UInt32(hexString.dropFirst(), radix: 16) else { return nil }
        let r = Double((value >> 16) & 0xFF) / 255.0
        let g = Double((value >> 8) & 0xFF) / 255.0
        let b = Double(value & 0xFF) / 255.0
        let luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b
        return (NSColor(srgbRed: r, green: g, blue: b, alpha: 1), luminance < 0.45)
    }

    private func applyAppearance(_ value: [String: Any]) {
        let mode = value["mode"] as? String ?? "system"
        NSApp.appearance = Self.nsAppearance(for: mode)

        // Default to translucent (matching frontend defaultAppearance.opaqueWindows = false)
        // when no explicit cached preference exists yet.
        let translucent = value["translucent"] as? Bool ?? true

        var lightHex = value["lightBackground"] as? String
        var darkHex = value["darkBackground"] as? String
        if let single = value["background"] as? String, let parsed = Self.parseHexColor(single) {
            if parsed.isDark {
                darkHex = darkHex ?? single
            } else {
                lightHex = lightHex ?? single
            }
        }
        let lightColor = Self.parseHexColor(lightHex)?.color ?? Self.defaultCanvasLight
        let darkColor = Self.parseHexColor(darkHex)?.color ?? Self.defaultCanvasDark

        if translucent {
            backdrop.isHidden = false
            window.isOpaque = false
            window.backgroundColor = .clear
        } else {
            backdrop.isHidden = true
            window.isOpaque = true
            switch mode {
            case "dark":
                window.backgroundColor = darkColor
            case "light":
                window.backgroundColor = lightColor
            default:
                window.backgroundColor = NSColor(name: nil) { appearance in
                    appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? darkColor : lightColor
                }
            }
        }
        statusTitle?.textColor = .labelColor
        loading?.textColor = .secondaryLabelColor
    }

    // MARK: - WKNavigationDelegate

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        syncTitlebarState()
        // Wait briefly for the first appearance sync or workbenchReady to reveal smoothly,
        // with a short fallback cap so slow/error views still appear promptly.
        scheduleWebViewReveal(delay: 0.28)
    }

    private func handleNavigationFailure(_ error: Error, committed: Bool) {
        let failure = error as NSError
        if failure.domain == NSURLErrorDomain && failure.code == NSURLErrorCancelled {
            return
        }
        // WebKit emits WebKitErrorDomain code 102 ("Frame load interrupted") when a
        // navigation action/response transitions cleanly into a WKDownload.
        if failure.domain == "WebKitErrorDomain" && failure.code == 102 {
            return
        }
        CageDiagnostics.record("Workbench navigation failed (committed=\(committed)): \(error)")
        let reason: String
        switch failure.code {
        case NSURLErrorTimedOut:
            reason = "等待本机工作台响应超时。"
        case NSURLErrorCannotConnectToHost:
            reason = "本机工作台服务尚未接受连接，可能仍在启动或已经退出。"
        case NSURLErrorNetworkConnectionLost:
            reason = "本机工作台连接在页面加载完成前意外中断。"
        default:
            reason = committed
                ? "工作台界面加载中途中断，请尝试重新连接。"
                : "工作台界面未能完成本地加载，请尝试重新连接。"
        }
        showError(
            title: "暂时未能打开 LadyBox 工作台",
            detail: "\(reason)\n您的项目文件与配置均安全保留，后台隔离环境不会因此自动停止。请点击「重试连接」，或导出诊断包排查。"
        )
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        handleNavigationFailure(error, committed: false)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        handleNavigationFailure(error, committed: true)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        CageDiagnostics.record("WebKit content process terminated")
        let now = Date()
        if let last = lastWebContentCrashAt, now.timeIntervalSince(last) > 60 {
            webContentCrashCount = 0
        }
        lastWebContentCrashAt = now
        webContentCrashCount += 1

        // Always clear in-flight bootstrap lock so automatic crash recovery cannot be short-circuited.
        isBootstrapping = false

        if webContentCrashCount <= 1 {
            pendingRecoveryBannerMessage = "页面已自动恢复"
            bootstrap(
                statusHeading: "页面已自动恢复",
                statusDetail: "正在重新连接本机工作台，您的隔离环境与项目文件未受影响…"
            )
        } else {
            pendingRecoveryBannerMessage = nil
            showError(
                title: "工作台页面意外中断",
                detail: "页面渲染进程短时间内连续退出，已暂停自动重载以免反复闪烁。后台隔离环境与您的项目文件未受影响，请点击「重试连接」或导出诊断包。"
            )
        }
    }

    private func isControlledFrame(_ frame: WKFrameInfo) -> Bool {
        let origin = frame.securityOrigin
        return CageShellPolicy.isControlledFrameSource(
            isMainFrame: frame.isMainFrame,
            originProtocol: origin.protocol,
            originHost: origin.host,
            originPort: origin.port,
            requestURL: frame.request.url,
            expectedPort: expectedPort,
            expectedIdePort: expectedIdePort
        )
    }

    private func isAllowedOpenPanelFrame(_ frame: WKFrameInfo) -> Bool {
        let origin = frame.securityOrigin
        return CageShellPolicy.isAllowedOpenPanelSource(
            isMainFrame: frame.isMainFrame,
            originProtocol: origin.protocol,
            originHost: origin.host,
            originPort: origin.port,
            expectedPort: expectedPort
        )
    }

    private func isRoutableExternalLink(navigationAction: WKNavigationAction, in webView: WKWebView) -> Bool {
        guard CageShellPolicy.isControlledMainFrameURL(webView.url, expectedPort: expectedPort) else {
            return false
        }
        let sourceFrame = navigationAction.sourceFrame
        let origin = sourceFrame.securityOrigin
        guard CageShellPolicy.isControlledSubframeSource(
            isMainFrame: sourceFrame.isMainFrame,
            originProtocol: origin.protocol,
            originHost: origin.host,
            originPort: origin.port,
            requestURL: sourceFrame.request.url,
            expectedPort: expectedPort,
            expectedIdePort: expectedIdePort
        ) else {
            return false
        }
        return CageShellPolicy.isRoutableExternalURL(
            navigationAction.request.url,
            expectedPort: expectedPort,
            expectedIdePort: expectedIdePort
        )
    }

    private func dispatchExternalURL(_ url: URL) {
        guard webView != nil,
              let script = CageShellPolicy.externalURLDispatchScript(for: url) else { return }
        webView.evaluateJavaScript(script, in: nil, in: .page, completionHandler: nil)
    }

    private func dispatchNativeDownloadEvent(
        status: String,
        filename: String,
        suggestedFilename: String? = nil,
        error: String? = nil
    ) {
        guard webView != nil,
              let script = CageShellPolicy.nativeDownloadDispatchScript(
                  status: status,
                  filename: filename,
                  suggestedFilename: suggestedFilename,
                  error: error
              ) else { return }
        webView.evaluateJavaScript(script, completionHandler: nil)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else { decisionHandler(.cancel); return }
        let sourceFrame = navigationAction.sourceFrame
        let sourceOrigin = sourceFrame.securityOrigin
        if CageShellPolicy.shouldDownloadNavigationAction(
            url: url,
            shouldPerformDownload: navigationAction.shouldPerformDownload,
            sourceIsMainFrame: sourceFrame.isMainFrame,
            sourceOriginProtocol: sourceOrigin.protocol,
            sourceOriginHost: sourceOrigin.host,
            sourceOriginPort: sourceOrigin.port,
            sourceRequestURL: sourceFrame.request.url,
            mainFrameURL: webView.url,
            expectedPort: expectedPort,
            expectedIdePort: expectedIdePort
        ) {
            decisionHandler(.download)
            return
        }
        guard let targetFrame = navigationAction.targetFrame else {
            // Allow controlled HTTP(S) new-window requests to reach WKUIDelegate.createWebViewWith,
            // which forwards the URL into the isolated browser and always returns nil.
            if isRoutableExternalLink(navigationAction: navigationAction, in: webView) {
                decisionHandler(.allow)
            } else {
                decisionHandler(.cancel)
            }
            return
        }
        if targetFrame.isMainFrame {
            guard url.scheme == "http", url.host == "localhost", url.user == nil, url.password == nil, url.port == expectedPort else {
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.allow)
            return
        }
        if url.absoluteString == "about:blank" {
            decisionHandler(.allow)
            return
        }
        if url.scheme == "blob", expectedIdePort > 0, url.absoluteString.hasPrefix("blob:http://localhost:\(expectedIdePort)/") {
            decisionHandler(.allow)
            return
        }
        if url.scheme == "http", url.host == "localhost", url.user == nil, url.password == nil,
           let port = url.port, port == expectedPort || (expectedIdePort > 0 && port == expectedIdePort) {
            decisionHandler(.allow)
            return
        }
        if navigationAction.navigationType == .linkActivated,
           isRoutableExternalLink(navigationAction: navigationAction, in: webView) {
            dispatchExternalURL(url)
        }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        let contentDisposition = (navigationResponse.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition")
        if CageShellPolicy.shouldDownloadNavigationResponse(
            url: navigationResponse.response.url,
            contentDisposition: contentDisposition,
            canShowMIMEType: navigationResponse.canShowMIMEType,
            expectedPort: expectedPort,
            expectedIdePort: expectedIdePort
        ) {
            decisionHandler(.download)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        attachDownloadDelegate(download)
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        attachDownloadDelegate(download)
    }

    // MARK: - WKDownloadDelegate

    private func attachDownloadDelegate(_ download: WKDownload) {
        let context = ActiveDownload(download: download)
        activeDownloads[ObjectIdentifier(download)] = context
        download.delegate = self
    }

    func download(
        _ download: WKDownload,
        decideDestinationUsing response: URLResponse,
        suggestedFilename: String,
        completionHandler: @escaping (URL?) -> Void
    ) {
        let key = ObjectIdentifier(download)
        let context = activeDownloads[key] ?? ActiveDownload(download: download)
        activeDownloads[key] = context
        let filename = CageShellPolicy.sanitizedDownloadFilename(suggestedFilename, mimeType: response.mimeType)
        context.suggestedFilename = filename

        guard canPresentFilePanel, let window else {
            context.userCanceled = true
            dispatchNativeDownloadEvent(status: "failed", filename: filename, suggestedFilename: filename, error: "请先完成当前文件窗口，再重新保存文件")
            completionHandler(nil)
            return
        }

        let panel = NSSavePanel()
        panel.title = "保存文件"
        panel.prompt = "保存"
        panel.canCreateDirectories = true
        panel.allowsOtherFileTypes = true
        panel.nameFieldStringValue = filename

        nativeFilePanelOpen = true
        panel.beginSheetModal(for: window) { [weak self] response in
            guard let self else {
                completionHandler(nil)
                return
            }
            self.nativeFilePanelOpen = false
            guard response == .OK, let finalURL = panel.url else {
                context.userCanceled = true
                self.dispatchNativeDownloadEvent(status: "canceled", filename: filename, suggestedFilename: filename)
                completionHandler(nil)
                return
            }
            do {
                let stagingDir = FileManager.default.temporaryDirectory
                    .appendingPathComponent("ladybox-download-\(UUID().uuidString)", isDirectory: true)
                try CageUpdateFiles.privateDirectory(stagingDir)
                let stagingURL = stagingDir.appendingPathComponent(finalURL.lastPathComponent)
                context.finalURL = finalURL
                context.stagingDir = stagingDir
                context.stagingURL = stagingURL
                completionHandler(stagingURL)
            } catch {
                CageDiagnostics.record("Download staging creation failed: \(error)")
                self.dispatchNativeDownloadEvent(status: "failed", filename: filename, suggestedFilename: filename, error: "无法创建临时下载目录，请检查磁盘空间后重试")
                completionHandler(nil)
            }
        }
    }

    func download(
        _ download: WKDownload,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        decisionHandler: @escaping (WKDownload.RedirectPolicy) -> Void
    ) {
        if CageShellPolicy.isAllowedDownloadRedirectURL(request.url, expectedPort: expectedPort, expectedIdePort: expectedIdePort) {
            decisionHandler(.allow)
        } else {
            decisionHandler(.cancel)
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        let key = ObjectIdentifier(download)
        guard let context = activeDownloads.removeValue(forKey: key) else { return }
        let stagingDir = context.stagingDir
        let suggestedFilename = context.suggestedFilename
        guard let stagingURL = context.stagingURL, let finalURL = context.finalURL else {
            if let stagingDir {
                DispatchQueue.global(qos: .utility).async {
                    try? FileManager().removeItem(at: stagingDir)
                }
            }
            return
        }
        let savedName = finalURL.lastPathComponent
        finalizingDownloadCount += 1
        CageShellPolicy.finalizeDownloadedFileAsync(from: stagingURL, to: finalURL, stagingDir: stagingDir) { [weak self] error in
            guard let self else { return }
            self.finalizingDownloadCount = max(0, self.finalizingDownloadCount - 1)
            if let error {
                CageDiagnostics.record("Download finalization failed: \(error)")
                let reason = "文件写入目标位置失败，请检查目录权限或磁盘空间。"
                self.dispatchNativeDownloadEvent(
                    status: "failed",
                    filename: savedName,
                    suggestedFilename: suggestedFilename,
                    error: reason
                )
                if self.canPresentWindowSheet, let window = self.window {
                    let alert = NSAlert()
                    alert.alertStyle = .warning
                    alert.messageText = "未能保存文件"
                    alert.informativeText = reason
                    alert.addButton(withTitle: "好")
                    alert.beginSheetModal(for: window, completionHandler: nil)
                }
                return
            }
            self.dispatchNativeDownloadEvent(
                status: "saved",
                filename: savedName,
                suggestedFilename: suggestedFilename
            )
            if self.canPresentWindowSheet, let window = self.window {
                let alert = NSAlert()
                alert.alertStyle = .informational
                alert.messageText = "文件已保存"
                alert.informativeText = "已保存到 \(savedName)。"
                alert.addButton(withTitle: "在访达中显示")
                alert.addButton(withTitle: "好")
                alert.beginSheetModal(for: window) { choice in
                    if choice == .alertFirstButtonReturn {
                        NSWorkspace.shared.activateFileViewerSelecting([finalURL])
                    }
                }
            }
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        let key = ObjectIdentifier(download)
        guard let context = activeDownloads.removeValue(forKey: key) else { return }
        if let stagingDir = context.stagingDir {
            DispatchQueue.global(qos: .utility).async {
                try? FileManager().removeItem(at: stagingDir)
            }
        }
        let nsError = error as NSError
        if context.userCanceled || (nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled) {
            return
        }
        CageDiagnostics.record("WKDownload failed for \(context.suggestedFilename): \(error)")
        let reason = "未能保存「\(context.suggestedFilename)」，请重试或检查目标目录权限。"
        dispatchNativeDownloadEvent(
            status: "failed",
            filename: context.suggestedFilename,
            suggestedFilename: context.suggestedFilename,
            error: reason
        )
        if canPresentWindowSheet, let window {
            let alert = NSAlert()
            alert.alertStyle = .warning
            alert.messageText = "文件下载失败"
            alert.informativeText = reason
            alert.addButton(withTitle: "好")
            alert.beginSheetModal(for: window, completionHandler: nil)
        }
    }

    // MARK: - WKScriptMessageHandlerWithReply (Native Bridge Contract)

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping (Any?, String?) -> Void) {
        let origin = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame,
              origin.protocol == "http",
              origin.host == "localhost",
              origin.port == expectedPort,
              let body = message.body as? [String: Any],
              let action = body["action"] as? String else {
            replyHandler(nil, "请求来源无效")
            return
        }
        if let validated = CageShellPolicy.validatedConnectionID(body["connection_id"] as? String) {
            activeConnectionId = validated
        }
        switch action {
        case "remoteInput":
            replyHandler(nativeInput.handle(body), nil)
        case "exportDiagnostics":
            guard canPresentFilePanel else { replyHandler(nil, "请先完成当前文件窗口"); return }
            let panel = NSSavePanel()
            panel.title = "导出诊断包"
            panel.nameFieldStringValue = "ladybox-diagnostics.zip"
            panel.allowedContentTypes = [.zip]
            nativeFilePanelOpen = true
            panel.beginSheetModal(for: window) { response in
                self.nativeFilePanelOpen = false
                guard response == .OK, let url = panel.url else { replyHandler(["canceled": true], nil); return }
                let connection = CageShellPolicy.sanitizedConnectionID((body["connection_id"] as? String) ?? self.activeConnectionId)
                self.fileCommand(["diagnostics", "--json", "--connection", connection, url.path], reply: replyHandler)
            }
        case "workbenchReady":
            guard !controllerNeedsUpdate else { replyHandler(nil, "后台版本尚未同步，更新未完成"); return }
            workbenchReadyReceived = true
            webContentCrashCount = 0
            appUpdater?.markLaunchReady()
            revealWebViewIfNeeded()
            if let pendingPath = pendingOpenProjectPath {
                pendingOpenProjectPath = nil
                DispatchQueue.main.async { self.dispatchOpenProjectPath(pendingPath) }
            }
            replyHandler(true, nil)
        case "appReference":
            let path: String
            switch body["kind"] as? String {
            case "source": path = "commits/main"
            case "releases": path = "releases"
            default: replyHandler(nil, "未知的项目页面"); return
            }
            let opened = NSWorkspace.shared.open(URL(string: "https://github.com/realchendahuang/LadyBox/" + path)!)
            replyHandler(opened ? true : nil, opened ? nil : "无法打开项目页面，请检查默认浏览器")
        case "appUpdate":
            guard let operation = body["operation"] as? String, ["status", "check", "install", "cancel"].contains(operation) else {
                replyHandler(nil, "更新操作无效")
                return
            }
            replyHandler(appUpdater.handle(operation), nil)
        case "appearance":
            guard let mode = body["mode"] as? String, ["system", "light", "dark"].contains(mode),
                  let background = body["background"] as? String,
                  background.range(of: "^#[0-9a-fA-F]{6}$", options: .regularExpression) != nil else {
                replyHandler(nil, "外观参数无效")
                return
            }
            var stored = UserDefaults.standard.dictionary(forKey: Self.appearanceDefaultsKey) ?? [:]
            let translucent = body["translucent"] as? Bool ?? false
            let explicitVariant = body["variant"] as? String
            let inferredDark = Self.parseHexColor(background)?.isDark
                ?? ((NSApp.appearance ?? NSApp.effectiveAppearance).bestMatch(from: [.darkAqua, .aqua]) == .darkAqua)
            let variant = (explicitVariant == "dark" || explicitVariant == "light")
                ? explicitVariant!
                : (mode == "dark" ? "dark" : (mode == "light" ? "light" : (inferredDark ? "dark" : "light")))

            stored["mode"] = mode
            stored["background"] = background
            stored["translucent"] = translucent
            if variant == "dark" {
                stored["darkBackground"] = background
                if stored["lightBackground"] == nil { stored["lightBackground"] = Self.defaultCanvasLightHex }
            } else {
                stored["lightBackground"] = background
                if stored["darkBackground"] == nil { stored["darkBackground"] = Self.defaultCanvasDarkHex }
            }
            UserDefaults.standard.set(stored, forKey: Self.appearanceDefaultsKey)
            applyAppearance(stored)
            if !hasRevealedWebView && expectedPort > 0 {
                scheduleWebViewReveal(delay: 0.04)
            }
            replyHandler(true, nil)
        case "clipboardRead":
            replyHandler(NSPasteboard.general.string(forType: .string) ?? "", nil)
        case "clipboardRevision":
            watchClipboardCaches()
            replyHandler(NSPasteboard.general.changeCount, nil)
        case "clipboardSyncCancel":
            clipboardGeneration += 1
            replyHandler(true, nil)
        case "clipboardSyncRelease":
            guard let id = body["files"] as? String, UUID(uuidString: id) != nil else { replyHandler(nil, "剪贴板文件标识无效"); return }
            let connection = CageShellPolicy.sanitizedConnectionID((body["connection_id"] as? String) ?? activeConnectionId)
            fileCommand(["clipboard-files", "--json", "--connection", connection, "release", id], reply: replyHandler)
        case "clipboardSyncRead":
            watchClipboardCaches()
            let board = NSPasteboard.general
            let revision = board.changeCount
            if let urls = board.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL], !urls.isEmpty {
                let reader = UUID()
                let generation = clipboardGeneration
                let connection = CageShellPolicy.sanitizedConnectionID((body["connection_id"] as? String) ?? activeConnectionId)
                clipboardReaders[reader] = urls.map(\.path)
                fileCommand(["clipboard-files", "--json", "--connection", connection, "send"] + urls.map(\.path)) { result, error in
                    defer { self.clipboardReaders.removeValue(forKey: reader); self.collectClipboardCaches() }
                    guard error == nil, var payload = result as? [String: Any] else { replyHandler(nil, error ?? "剪贴板文件传递失败"); return }
                    if generation != self.clipboardGeneration || board.changeCount != revision, let id = payload["files"] as? String {
                        self.fileCommand(["clipboard-files", "--json", "--connection", connection, "release", id]) { _, _ in }
                    }
                    payload["revision"] = revision
                    replyHandler(payload, nil)
                }
            } else if let image = NSImage(pasteboard: board), let tiff = image.tiffRepresentation, let bitmap = NSBitmapImageRep(data: tiff) {
                guard bitmap.pixelsWide > 0, bitmap.pixelsHigh > 0, bitmap.pixelsWide <= 40_000_000 / bitmap.pixelsHigh,
                      let png = bitmap.representation(using: .png, properties: [:]), png.count <= 20 * 1024 * 1024 else {
                    replyHandler(nil, "图片不能超过 20 MB 或 4000 万像素")
                    return
                }
                replyHandler(["revision": revision, "png": png.base64EncodedString()], nil)
            } else {
                replyHandler(["revision": revision, "text": board.string(forType: .string) ?? ""], nil)
            }
        case "clipboardSyncWrite":
            watchClipboardCaches()
            let board = NSPasteboard.general
            let generation = clipboardGeneration
            let expected = body["revision"] as? Int
            let write: ([URL]?, String) -> Void = { urls, cache in
                guard generation == self.clipboardGeneration, expected == nil || board.changeCount == expected else {
                    self.clipboardPending.remove(cache)
                    self.releaseClipboardCache(cache) { replyHandler(["superseded": true, "revision": board.changeCount], nil) }
                    return
                }
                defer { self.clipboardPending.remove(cache); self.collectClipboardCaches() }
                var written = false
                if let urls {
                    board.clearContents()
                    written = board.writeObjects(urls as [NSURL])
                } else if let encoded = body["png"] as? String, let data = Data(base64Encoded: encoded), data.count <= 20 * 1024 * 1024,
                          let bitmap = NSBitmapImageRep(data: data), bitmap.pixelsHigh > 0, bitmap.pixelsWide > 0,
                          bitmap.pixelsWide <= 40_000_000 / bitmap.pixelsHigh {
                    let image = NSImage(size: bitmap.size)
                    image.addRepresentation(bitmap)
                    board.clearContents()
                    written = board.writeObjects([image])
                } else if let text = body["text"] as? String, text.utf8.count <= 2 * 1024 * 1024 {
                    board.clearContents()
                    written = board.setString(text, forType: .string)
                } else {
                    replyHandler(nil, "剪贴板内容格式或大小无效")
                    return
                }
                guard written else { replyHandler(nil, "剪贴板写入失败"); return }
                if !cache.isEmpty { self.clipboardCacheCommand("publish", id: cache) { _, _ in } }
                replyHandler(["revision": board.changeCount], nil)
            }
            if let id = body["files"] as? String, UUID(uuidString: id) != nil {
                let connection = CageShellPolicy.sanitizedConnectionID((body["connection_id"] as? String) ?? activeConnectionId)
                fileCommand(["clipboard-files", "--json", "--connection", connection, "receive", id]) { result, error in
                    guard error == nil, let paths = (result as? [String: Any])?["paths"] as? [String] else {
                        self.restoreClipboardCaches()
                        replyHandler(nil, error ?? "剪贴板文件读取失败")
                        return
                    }
                    let cache = (result as? [String: Any])?["cache_id"] as? String ?? ""
                    if !cache.isEmpty {
                        self.clipboardCopies[cache] = paths
                        self.clipboardPending.insert(cache)
                    }
                    write(paths.map { URL(fileURLWithPath: $0) }, cache)
                }
            } else {
                write(nil, "")
            }
        case "clipboardReadContent":
            let board = NSPasteboard.general
            if let urls = board.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL], !urls.isEmpty {
                do { replyHandler(try rememberFiles(urls), nil) }
                catch { replyHandler(nil, error.localizedDescription) }
            } else if let image = NSImage(pasteboard: board), let tiff = image.tiffRepresentation,
                      let bitmap = NSBitmapImageRep(data: tiff) {
                guard bitmap.pixelsWide > 0, bitmap.pixelsHigh > 0,
                      bitmap.pixelsWide <= 40_000_000 / bitmap.pixelsHigh,
                      let png = bitmap.representation(using: .png, properties: [:]), png.count <= 20 * 1024 * 1024 else {
                    replyHandler(nil, "图片不能超过 20 MB 或 4000 万像素")
                    return
                }
                replyHandler(["png": png.base64EncodedString()], nil)
            } else {
                replyHandler(["text": board.string(forType: .string) ?? ""], nil)
            }
        case "chooseUploadFiles":
            guard canPresentFilePanel else { replyHandler(nil, "请先完成当前文件窗口"); return }
            let panel = NSOpenPanel()
            panel.canChooseDirectories = false
            panel.canChooseFiles = true
            panel.allowsMultipleSelection = body["multiple"] as? Bool ?? false
            panel.title = "选择本机文件"
            panel.prompt = "选择"
            nativeFilePanelOpen = true
            panel.beginSheetModal(for: window) { response in
                self.nativeFilePanelOpen = false
                guard response == .OK else { replyHandler(["canceled": true], nil); return }
                do { replyHandler(try self.rememberFiles(panel.urls), nil) }
                catch { replyHandler(nil, error.localizedDescription) }
            }
        case "uploadHostFiles":
            guard let selection = body["selection"] as? String,
                  let target = body["target"] as? String, ["browser", "desktop", "terminal"].contains(target),
                  let id = body["id"] as? String,
                  (target == "terminal" ? id.range(of: "^[a-f0-9]{16}$", options: .regularExpression) != nil : UUID(uuidString: id) != nil),
                  let files = fileSelections.removeValue(forKey: selection), files.expires > Date() else {
                replyHandler(nil, "文件选择已过期，请重新复制或选择文件")
                return
            }
            let connection = CageShellPolicy.sanitizedConnectionID((body["connection_id"] as? String) ?? activeConnectionId)
            fileCommand(["upload-files", "--json", "--connection", connection, target, id] + files.paths, reply: replyHandler)
        case "clipboardWrite":
            guard let text = body["text"] as? String else { replyHandler(nil, "缺少文本"); return }
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string)
            replyHandler(true, nil)
        case "saveBrowserDownload":
            guard canPresentFilePanel, let id = body["id"] as? String, UUID(uuidString: id) != nil else {
                replyHandler(nil, "请先完成当前文件窗口")
                return
            }
            let panel = NSSavePanel()
            panel.canCreateDirectories = true
            panel.nameFieldStringValue = ((body["name"] as? String ?? "download") as NSString).lastPathComponent
            panel.prompt = "保存"
            panel.title = "将下载另存为到本机"
            nativeFilePanelOpen = true
            panel.beginSheetModal(for: window) { response in
                self.nativeFilePanelOpen = false
                guard response == .OK, let url = panel.url else { replyHandler(["canceled": true], nil); return }
                let connection = CageShellPolicy.sanitizedConnectionID((body["connection_id"] as? String) ?? self.activeConnectionId)
                self.browserFile("save", id: id, connection: connection, path: url.path, reply: replyHandler)
            }
        case "desktopFileAction":
            guard let id = body["id"] as? String, UUID(uuidString: id) != nil else { replyHandler(nil, "文件打开标识无效"); return }
            let connection = CageShellPolicy.sanitizedConnectionID((body["connection_id"] as? String) ?? activeConnectionId)
            fileCommand(["desktop-file", "--json", "--connection", connection, id], reply: replyHandler)
        case "browserDownloadAction":
            guard let id = body["id"] as? String, let operation = body["operation"] as? String, ["open", "reveal"].contains(operation) else {
                replyHandler(nil, "下载操作无效")
                return
            }
            let connection = CageShellPolicy.sanitizedConnectionID((body["connection_id"] as? String) ?? activeConnectionId)
            browserFile(operation, id: id, connection: connection, reply: replyHandler)
        case "importTheme":
            guard canPresentFilePanel else { replyHandler(nil, "请先完成当前文件窗口"); return }
            let panel = NSOpenPanel()
            panel.allowedContentTypes = [.json]
            panel.allowsMultipleSelection = false
            panel.canChooseDirectories = false
            panel.canChooseFiles = true
            panel.prompt = "导入主题"
            nativeFilePanelOpen = true
            panel.beginSheetModal(for: window) { response in
                self.nativeFilePanelOpen = false
                guard response == .OK, let url = panel.url else { replyHandler("", nil); return }
                do {
                    let handle = try FileHandle(forReadingFrom: url)
                    defer { try? handle.close() }
                    let data = try handle.read(upToCount: 256 * 1024 + 1) ?? Data()
                    guard data.count <= 256 * 1024, let text = String(data: data, encoding: .utf8) else {
                        replyHandler(nil, "请选择不超过 256 KB 的 UTF-8 JSON 主题文件")
                        return
                    }
                    replyHandler(text, nil)
                } catch {
                    replyHandler(nil, "无法读取主题文件，请检查文件权限")
                }
            }
        case "exportTheme":
            guard canPresentFilePanel else { replyHandler(nil, "请先完成当前文件窗口"); return }
            guard let text = body["text"] as? String, let data = text.data(using: .utf8), data.count <= 256 * 1024,
                  let document = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  document["format"] as? String == "cage-theme",
                  document["version"] as? Int == 1 else {
                replyHandler(nil, "主题文件格式无效")
                return
            }
            let panel = NSSavePanel()
            panel.allowedContentTypes = [.json]
            panel.canCreateDirectories = true
            let filename = (body["filename"] as? String ?? "LadyBox.ladybox-theme.json") as NSString
            panel.nameFieldStringValue = filename.lastPathComponent
            panel.prompt = "导出主题"
            nativeFilePanelOpen = true
            panel.beginSheetModal(for: window) { response in
                self.nativeFilePanelOpen = false
                guard response == .OK, let url = panel.url else { replyHandler(false, nil); return }
                do {
                    try data.write(to: url, options: .atomic)
                    replyHandler(true, nil)
                } catch {
                    replyHandler(nil, "主题未能导出，请检查保存位置的权限")
                }
            }
        case "chooseFolder":
            guard canPresentFilePanel else { replyHandler(nil, "请先完成当前文件窗口"); return }
            let panel = NSOpenPanel()
            panel.canChooseDirectories = true
            panel.canChooseFiles = false
            panel.canCreateDirectories = true
            panel.allowsMultipleSelection = false
            let storage = (body["purpose"] as? String) == "environmentStorage"
            panel.prompt = storage ? "选择文件夹" : "共享此项目"
            panel.message = storage ? "请选择用于保存镜像和虚拟磁盘的空文件夹。" : "仅此文件夹会与 LadyBox 共享。请选择具体项目。"
            nativeFilePanelOpen = true
            panel.beginSheetModal(for: window) { response in
                self.nativeFilePanelOpen = false
                replyHandler(response == .OK ? panel.url?.path : "", nil)
            }
        case "refreshSession":
            requestEntry(options: controllerNeedsUpdate ? ["--existing"] : []) { result in
                switch result {
                case .success(let entry):
                    if let url = entry.url { replyHandler(["url": url.absoluteString], nil) }
                    else { replyHandler(nil, entry.message) }
                case .failure:
                    replyHandler(nil, "工作台会话恢复失败，请重新连接后重试。")
                }
            }
        case "reconnect":
            replyHandler(true, nil)
            webContentCrashCount = 0
            bootstrap()
        case "quitNow":
            replyHandler(true, nil)
            if quitDispatchGate.resolve(.quitNow) {
                return
            }
            if currentQuitProtectionState.requiresNativeConfirmation && !nativeQuitConfirmed {
                DispatchQueue.main.async { [weak self] in
                    self?.presentNativeQuitConfirmation(timedOutWebView: false)
                }
                return
            }
            allowQuit = true
            NSApp.terminate(nil)
        case "notify":
            guard let rawId = body["id"] as? String,
                  let rawTitle = body["title"] as? String,
                  let rawBody = body["body"] as? String else {
                replyHandler(nil, "通知参数无效")
                return
            }
            let id = String(rawId.trimmingCharacters(in: .whitespacesAndNewlines).prefix(128))
            let title = String(rawTitle.trimmingCharacters(in: .whitespacesAndNewlines).prefix(256))
            let messageBody = String(rawBody.prefix(1024))
            guard !id.isEmpty, !title.isEmpty else {
                replyHandler(nil, "通知参数无效")
                return
            }
            var userInfo: [AnyHashable: Any] = [:]
            if let project = (body["project"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !project.isEmpty {
                userInfo["project"] = project
            }
            if let sessionId = (body["session_id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !sessionId.isEmpty {
                userInfo["session_id"] = sessionId
            }
            postNativeNotification(id: id, title: title, body: messageBody, userInfo: userInfo)
            replyHandler(true, nil)
        default:
            replyHandler(nil, "未知操作")
        }
    }

    // MARK: - WKUIDelegate

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url,
           isRoutableExternalLink(navigationAction: navigationAction, in: webView) {
            dispatchExternalURL(url)
        }
        return nil
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        guard isControlledFrame(frame), canPresentWindowSheet, let window else {
            completionHandler()
            return
        }
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "好")
        alert.beginSheetModal(for: window) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        guard isAllowedOpenPanelFrame(frame), canPresentFilePanel, let window else {
            completionHandler(nil)
            return
        }
        let panel = NSOpenPanel()
        let allowsDirectories = parameters.allowsDirectories
        panel.canChooseDirectories = allowsDirectories
        panel.canChooseFiles = !allowsDirectories
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.title = allowsDirectories ? "选择本机文件夹" : "选择本机文件"
        panel.prompt = "选择"
        nativeFilePanelOpen = true
        panel.beginSheetModal(for: window) { response in
            self.nativeFilePanelOpen = false
            completionHandler(response == .OK ? panel.urls : nil)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        guard isControlledFrame(frame), canPresentWindowSheet, let window else {
            completionHandler(false)
            return
        }
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        alert.beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn) }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptTextInputPanelWithPrompt prompt: String,
        defaultText: String?,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (String?) -> Void
    ) {
        guard isControlledFrame(frame), canPresentWindowSheet, let window else {
            completionHandler(nil)
            return
        }
        let alert = NSAlert()
        alert.messageText = prompt
        alert.addButton(withTitle: "确定")
        alert.addButton(withTitle: "取消")
        let input = NSTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
        input.stringValue = defaultText ?? ""
        input.isEditable = true
        input.isSelectable = true
        alert.accessoryView = input
        alert.window.initialFirstResponder = input
        alert.beginSheetModal(for: window) { response in
            completionHandler(response == .alertFirstButtonReturn ? input.stringValue : nil)
        }
    }

    // MARK: - Visibility, Deactivation, Fullscreen & System Wake

    private func syncWindowTitle(from webTitle: String? = nil) {
        guard let window, let webView else { return }
        guard !webView.isHidden || workbenchReadyReceived else { return }
        let candidate = webTitle ?? webView.title
        guard let resolved = CageShellPolicy.normalizedWindowTitle(
            webTitle: candidate,
            controllerNeedsUpdate: controllerNeedsUpdate
        ) else { return }
        if window.title != resolved {
            window.title = resolved
        }
    }

    private func startObservingWebViewTitle() {
        guard let webView else { return }
        webViewTitleObservation?.invalidate()
        webViewTitleObservation = webView.observe(\.title, options: [.new]) { [weak self] _, change in
            let nextTitle = change.newValue ?? nil
            DispatchQueue.main.async {
                self?.syncWindowTitle(from: nextTitle)
            }
        }
        syncWindowTitle()
    }

    private func stopObservingWebViewTitle() {
        webViewTitleObservation?.invalidate()
        webViewTitleObservation = nil
    }

    private func showMainWindow() {
        guard let window else { return }
        if webViewTitleObservation == nil {
            startObservingWebViewTitle()
        }
        if window.isMiniaturized { window.deminiaturize(nil) }
        ensureWindowOnScreen(window)
        window.makeKeyAndOrderFront(nil)
        NSApp.activate(ignoringOtherApps: true)
        publishWindowVisibility()
    }

    private func publishWindowVisibility(forceHidden: Bool = false) {
        guard window != nil, webView != nil else { return }
        let visible = !forceHidden && window.isVisible && !window.isMiniaturized && window.occlusionState.contains(.visible)
        webView.evaluateJavaScript("window.cageWindowVisible = \(visible ? "true" : "false"); window.dispatchEvent(new Event('cage-window-visibility'));", completionHandler: nil)
    }

    private func handleWindowDeactivated() {
        webView?.clearPendingTitlebarDragEvent()
        nativeInput?.handleWindowDeactivation()
        webView?.evaluateJavaScript("window.dispatchEvent(new Event('cage-window-deactivated'));", completionHandler: nil)
    }

    @objc private func handleSystemWake(_ notification: Notification) {
        wakeWorkItem?.cancel()
        let item = DispatchWorkItem { [weak self] in
            guard let self, self.webView != nil, !self.webView.isHidden else { return }
            CageDiagnostics.record("System woke from sleep; refreshing status and checking network if configured")
            self.publishWindowVisibility()
            self.webView.evaluateJavaScript(CageShellPolicy.systemWakeScript, completionHandler: nil)
        }
        wakeWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.0, execute: item)
    }

    func windowWillEnterFullScreen(_ notification: Notification) { syncTitlebarState(fullScreen: true) }
    func windowDidEnterFullScreen(_ notification: Notification) { syncTitlebarState(fullScreen: true) }
    func windowWillExitFullScreen(_ notification: Notification) { syncTitlebarState(fullScreen: false) }
    func windowDidExitFullScreen(_ notification: Notification) {
        syncTitlebarState(fullScreen: false)
        ensureWindowOnScreen(window)
    }
    func windowDidResignKey(_ notification: Notification) { handleWindowDeactivated() }
    func windowDidChangeOcclusionState(_ notification: Notification) { publishWindowVisibility() }
    func windowDidMiniaturize(_ notification: Notification) { publishWindowVisibility() }
    func windowDidDeminiaturize(_ notification: Notification) { publishWindowVisibility() }
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        canPresentWindowSheet && !nativeFilePanelOpen
    }
    func windowWillClose(_ notification: Notification) {
        stopObservingWebViewTitle()
        publishWindowVisibility(forceHidden: true)
    }

    func applicationDidResignActive(_ notification: Notification) { handleWindowDeactivated() }
    func applicationDidBecomeActive(_ notification: Notification) {
        collectClipboardCaches()
        publishWindowVisibility()
    }
    func applicationDidHide(_ notification: Notification) { publishWindowVisibility(forceHidden: true) }
    func applicationDidUnhide(_ notification: Notification) { publishWindowVisibility() }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showMainWindow()
        return true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    private func cleanupActiveNativeWorkForTermination() {
        quitDispatchGate.cancel()
        let downloads = Array(activeDownloads.values)
        activeDownloads.removeAll()
        for item in downloads {
            item.userCanceled = true
            let stagingDir = item.stagingDir
            item.download.cancel { _ in
                if let stagingDir {
                    try? FileManager.default.removeItem(at: stagingDir)
                }
            }
            if let stagingDir {
                try? FileManager.default.removeItem(at: stagingDir)
            }
        }
        _ = fileCommandTracker.terminateAll(markTerminated: true)
    }

    private func completePendingTermination() {
        cleanupActiveNativeWorkForTermination()
        if appUpdater?.prepareForTermination({ NSApp.reply(toApplicationShouldTerminate: true) }) == true {
            return
        }
        NSApp.reply(toApplicationShouldTerminate: true)
    }

    private func presentNativeQuitConfirmation(timedOutWebView: Bool) {
        guard !quitConfirmationInProgress else {
            showMainWindow()
            return
        }
        let state = currentQuitProtectionState
        guard state.requiresNativeConfirmation || timedOutWebView else {
            allowQuit = true
            NSApp.terminate(nil)
            return
        }
        quitConfirmationInProgress = true
        defer { quitConfirmationInProgress = false }
        showMainWindow()
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = "确认退出 LadyBox？"
        alert.informativeText = CageShellPolicy.nativeQuitConfirmationMessage(for: state, timedOutWebView: timedOutWebView)
        alert.addButton(withTitle: "继续保留")
        let forceButton = alert.addButton(withTitle: "中止并退出")
        forceButton.hasDestructiveAction = true
        let response = alert.runModal()
        if response == .alertSecondButtonReturn {
            if let window, let sheet = window.attachedSheet {
                window.endSheet(sheet, returnCode: .cancel)
            }
            nativeQuitConfirmed = true
            allowQuit = true
            NSApp.terminate(nil)
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        stopObservingWebViewTitle()
        wakeWorkItem?.cancel()
        pendingRevealWorkItem?.cancel()
        statusPillHideWorkItem?.cancel()
        clipboardCacheTimer?.invalidate()
        cleanupActiveNativeWorkForTermination()
        NSWorkspace.shared.notificationCenter.removeObserver(self)
        NotificationCenter.default.removeObserver(self)
        appUpdater?.cancelForTermination()
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if allowQuit {
            cleanupActiveNativeWorkForTermination()
            if appUpdater?.prepareForTermination({ NSApp.reply(toApplicationShouldTerminate: true) }) == true {
                return .terminateLater
            }
            return .terminateNow
        }
        if quitDispatchGate.isActive {
            return .terminateLater
        }
        if quitConfirmationInProgress {
            showMainWindow()
            return .terminateCancel
        }
        let protection = currentQuitProtectionState
        if CageShellPolicy.shouldPresentNativeQuitConfirmationBeforeDispatch(
            protection: protection,
            nativeQuitConfirmed: nativeQuitConfirmed
        ) {
            DispatchQueue.main.async { [weak self] in
                self?.presentNativeQuitConfirmation(timedOutWebView: false)
            }
            return .terminateCancel
        }
        if webView == nil || webView.isHidden || appUpdater?.awaitingInitialWorkbench == true {
            allowQuit = true
            cleanupActiveNativeWorkForTermination()
            if appUpdater?.prepareForTermination({ NSApp.reply(toApplicationShouldTerminate: true) }) == true {
                return .terminateLater
            }
            return .terminateNow
        }
        showMainWindow()
        quitDispatchGate.begin(timeout: CageShellPolicy.quitDispatchTimeoutSeconds) { [weak self] resolution in
            guard let self else {
                NSApp.reply(toApplicationShouldTerminate: true)
                return
            }
            switch resolution {
            case .handledByWorkbench:
                NSApp.reply(toApplicationShouldTerminate: false)
            case .quitNow:
                if self.currentQuitProtectionState.requiresNativeConfirmation && !self.nativeQuitConfirmed {
                    NSApp.reply(toApplicationShouldTerminate: false)
                    DispatchQueue.main.async { [weak self] in
                        self?.presentNativeQuitConfirmation(timedOutWebView: false)
                    }
                } else {
                    self.allowQuit = true
                    self.completePendingTermination()
                }
            case .fallbackToNative, .timedOut:
                if resolution == .timedOut {
                    CageDiagnostics.record("Quit request to workbench timed out after \(Int(CageShellPolicy.quitDispatchTimeoutSeconds))s; falling back to native termination")
                }
                if CageShellPolicy.shouldPresentNativeQuitConfirmationOnFallback(
                    protection: self.currentQuitProtectionState,
                    timedOut: resolution == .timedOut,
                    nativeQuitConfirmed: self.nativeQuitConfirmed
                ) {
                    NSApp.reply(toApplicationShouldTerminate: false)
                    DispatchQueue.main.async { [weak self] in
                        self?.presentNativeQuitConfirmation(timedOutWebView: resolution == .timedOut)
                    }
                } else {
                    self.allowQuit = true
                    self.completePendingTermination()
                }
            }
        }
        webView.callAsyncJavaScript(
            CageShellPolicy.quitDispatchScript,
            arguments: [:],
            in: nil,
            in: .page
        ) { [weak self] result in
            guard let self else { return }
            switch result {
            case .success(let value) where (value as? Bool) == true:
                self.quitDispatchGate.resolve(.handledByWorkbench)
            default:
                self.quitDispatchGate.resolve(.fallbackToNative)
            }
        }
        return .terminateLater
    }
}

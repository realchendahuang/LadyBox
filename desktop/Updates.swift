import Cocoa
import CryptoKit
import Security
import Darwin

let cageUpdateBundleID = "io.github.realchendahuang.ladybox"

enum CageProfile {
    static func configURL() -> URL {
        if let path = ProcessInfo.processInfo.environment["LADYBOX_CONFIG"], !path.isEmpty {
            return URL(fileURLWithPath: path).standardizedFileURL
        }
        return FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".ladybox/config.json")
    }

    // Every helper and relaunched app inherits the same absolute profile, even
    // when its working directory differs from the original launch directory.
    static func pinEnvironment() { setenv("LADYBOX_CONFIG", configURL().path, 1) }
}

final class CageUpdateValidation {
    private let lock = NSLock()
    private let completion = DispatchGroup()
    private var cancelled = false
    private var process: Process?

    init() { completion.enter() }
    var isCancelled: Bool {
        lock.lock(); defer { lock.unlock() }
        return cancelled
    }
    func checkCancellation() throws {
        lock.lock(); defer { lock.unlock() }
        if cancelled { throw CageUpdateError("更新验证已取消") }
    }
    func start(_ value: Process) throws {
        lock.lock(); defer { lock.unlock() }
        if cancelled { throw CageUpdateError("更新验证已取消") }
        try value.run()
        process = value
    }
    func released(_ value: Process) {
        lock.lock(); defer { lock.unlock() }
        if process === value { process = nil }
    }
    func cancel() {
        lock.lock(); cancelled = true; let active = process; lock.unlock()
        if let active { CageUpdateFiles.stop(active) }
    }
    func finish() { completion.leave() }
    func wait() { completion.wait() }
}

struct CageUpdateError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
    init(_ message: String) { self.message = message }
}

struct CageUpdatePlan: Codable {
    let version: String
    let team: String
    let target: String
    let candidate: String
    let backup: String
    let parentPID: Int32
    let resultPath: String
}

enum CageUpdateVersion {
    private static func parts(_ text: String) -> ([Int], [String])? {
        guard text.range(of: "^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\\.[0-9A-Za-z-]+)*)?$", options: .regularExpression) != nil else { return nil }
        let sections = text.split(separator: "-", maxSplits: 1).map(String.init)
        let numbers = sections[0].split(separator: ".").compactMap { Int($0) }
        guard numbers.count == 3 else { return nil }
        let pre = sections.count == 2 ? sections[1].split(separator: ".").map(String.init) : []
        if pre.contains(where: { $0.count > 1 && $0.first == "0" && $0.allSatisfy(\.isNumber) }) { return nil }
        return (numbers, pre)
    }
    static func isValid(_ text: String) -> Bool {
        parts(text) != nil
    }
    static func isNewer(_ candidate: String, than current: String) -> Bool {
        guard let (a, ap) = parts(candidate), let (b, bp) = parts(current) else { return false }
        for i in 0..<3 where a[i] != b[i] { return a[i] > b[i] }
        if ap.isEmpty || bp.isEmpty { return ap.isEmpty && !bp.isEmpty }
        for i in 0..<min(ap.count, bp.count) where ap[i] != bp[i] {
            let x = ap[i], y = bp[i], xn = x.allSatisfy(\.isNumber), yn = y.allSatisfy(\.isNumber)
            if xn && yn { return x.count == y.count ? x > y : x.count > y.count }
            if xn != yn { return !xn }
            return x > y
        }
        return ap.count > bp.count
    }
}

enum CageUpdateFiles {
    static func restore(backup: URL, target: URL, manager: FileManager) throws {
        let copy = backup.deletingLastPathComponent().appendingPathComponent("restore-" + UUID().uuidString + ".app")
        try FileManager.default.copyItem(at: backup, to: copy)
        defer { try? FileManager.default.removeItem(at: copy) }
        if FileManager.default.fileExists(atPath: target.path) {
            _ = try manager.replaceItemAt(target, withItemAt: copy, backupItemName: nil, options: [.usingNewMetadataOnly])
        } else {
            try manager.moveItem(at: copy, to: target)
        }
    }
    static func replaceAndVerify(target: URL, candidate: URL, backup: URL, manager: FileManager, onReplace: () -> Void = {}, restoreOriginal: (() throws -> Void)? = nil, verify: (URL) throws -> Void) throws {
        do {
            _ = try manager.replaceItemAt(target, withItemAt: candidate, backupItemName: nil, options: [.usingNewMetadataOnly])
            onReplace()
            try verify(target)
        } catch {
            do {
                if let restoreOriginal { try restoreOriginal() }
                else { try restore(backup: backup, target: target, manager: manager) }
            }
            catch { throw CageUpdateError("安装与自动恢复均未完成，原应用备份已保留") }
            throw CageUpdateError("安装验证失败，已恢复原应用")
        }
    }
    static func privateDirectory(_ url: URL) throws {
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let values = try url.resourceValues(forKeys: [.isSymbolicLinkKey, .isDirectoryKey])
        guard values.isDirectory == true, values.isSymbolicLink != true else { throw CageUpdateError("更新目录无效") }
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: url.path)
    }
    static func write(_ data: Data, to url: URL) throws {
        try data.write(to: url, options: .atomic)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    }
    static func digest(_ url: URL, validation: CageUpdateValidation? = nil) throws -> String {
        let file = try FileHandle(forReadingFrom: url)
        defer { try? file.close() }
        var hash = SHA256()
        while let data = try file.read(upToCount: 1024 * 1024), !data.isEmpty { try validation?.checkCancellation(); hash.update(data: data) }
        return hash.finalize().map { String(format: "%02x", $0) }.joined()
    }
    static func stop(_ process: Process) {
        guard process.isRunning else { return }
        process.terminate()
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 2) {
            if process.isRunning { Darwin.kill(process.processIdentifier, SIGKILL) }
        }
    }
    static func run(_ executable: String, _ arguments: [String], timeout: TimeInterval = 90, validation: CageUpdateValidation? = nil) throws -> Data {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: executable)
        process.arguments = arguments
        let pipe = Pipe(); process.standardOutput = pipe; process.standardError = pipe
        let expiration = DispatchWorkItem { stop(process) }
        if let validation { try validation.start(process) } else { try process.run() }
        defer { validation?.released(process) }
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + timeout, execute: expiration)
        let data = pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit(); expiration.cancel()
        try validation?.checkCancellation()
        guard process.terminationStatus == 0, data.count <= 1024 * 1024 else { throw CageUpdateError("本机更新验证未完成，请重试") }
        return data
    }
    static func canonicalPlannedFilePath(_ rawPath: String) -> String? {
        guard !rawPath.isEmpty else { return nil }
        let url = URL(fileURLWithPath: rawPath).standardizedFileURL
        let leaf = url.lastPathComponent
        guard !leaf.isEmpty, leaf != ".", leaf != "..", leaf != "/" else { return nil }
        var st = stat()
        if lstat(url.path, &st) == 0 && (st.st_mode & S_IFMT) == S_IFLNK {
            return nil
        }
        let parent = url.deletingLastPathComponent().resolvingSymlinksInPath()
        return parent.appendingPathComponent(leaf).path
    }
    static func signingInfo(_ url: URL, bundle: Bool, expectedTeam: String? = nil) throws -> String {
        if let expectedTeam, expectedTeam.range(of: "^[A-Z0-9]{10}$", options: .regularExpression) == nil {
            throw CageUpdateError("更新应用的发布者标识无效")
        }
        var code: SecStaticCode?
        guard SecStaticCodeCreateWithPath(url as CFURL, [], &code) == errSecSuccess, let code else { throw CageUpdateError("无法读取应用签名") }
        var requirement: SecRequirement?
        let identity = bundle ? " and identifier \"\(cageUpdateBundleID)\"" : ""
        let team = expectedTeam.map { " and certificate leaf[subject.OU] = \"\($0)\"" } ?? ""
        let expression = "anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and certificate leaf[field.1.2.840.113635.100.6.1.13] exists\(identity)\(team)"
        guard SecRequirementCreateWithString(expression as CFString, [], &requirement) == errSecSuccess else { throw CageUpdateError("无法建立发布者签名要求") }
        let flags = SecCSFlags(rawValue: kSecCSStrictValidate | kSecCSCheckAllArchitectures | kSecCSCheckNestedCode)
        guard SecStaticCodeCheckValidity(code, flags, requirement) == errSecSuccess else { throw CageUpdateError("更新应用的 Apple 签名无效或发布者不匹配") }
        var information: CFDictionary?
        guard SecCodeCopySigningInformation(code, SecCSFlags(rawValue: kSecCSSigningInformation), &information) == errSecSuccess,
              let info = information as? [String: Any], let actual = info[kSecCodeInfoTeamIdentifier as String] as? String,
              actual.range(of: "^[A-Z0-9]{10}$", options: .regularExpression) != nil else { throw CageUpdateError("当前开发构建没有可验证的发布者，无法自动安装更新") }
        if let expectedTeam, actual != expectedTeam { throw CageUpdateError("更新应用的发布者不匹配") }
        return actual
    }
    private static let machOMagic64: UInt32 = 0xfeedfacf
    private static let fatMagic: UInt32 = 0xcafebabe
    private static let fatCigam: UInt32 = 0xbebafeca
    private static let fatMagic64: UInt32 = 0xcafebabf
    private static let fatCigam64: UInt32 = 0xbfbafeca
    private static let cpuTypeArm64: UInt32 = 0x0100000c
    private static let maxFatArches: UInt32 = 64

    private static func readUInt32(_ data: Data, at offset: Int, bigEndian: Bool) -> UInt32 {
        let b0 = UInt32(data[offset])
        let b1 = UInt32(data[offset + 1])
        let b2 = UInt32(data[offset + 2])
        let b3 = UInt32(data[offset + 3])
        if bigEndian {
            return (b0 << 24) | (b1 << 16) | (b2 << 8) | b3
        }
        return b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)
    }

    private static func readUInt64(_ data: Data, at offset: Int, bigEndian: Bool) -> UInt64 {
        let hi = UInt64(readUInt32(data, at: offset, bigEndian: bigEndian))
        let lo = UInt64(readUInt32(data, at: offset + 4, bigEndian: bigEndian))
        return bigEndian ? ((hi << 32) | lo) : ((lo << 32) | hi)
    }

    private static func isArm64MachO64Header(_ data: Data) -> Bool {
        guard data.count >= 32 else { return false }
        if readUInt32(data, at: 0, bigEndian: false) == machOMagic64 {
            return readUInt32(data, at: 4, bigEndian: false) == cpuTypeArm64
        }
        if readUInt32(data, at: 0, bigEndian: true) == machOMagic64 {
            return readUInt32(data, at: 4, bigEndian: true) == cpuTypeArm64
        }
        return false
    }

    static func verifyArchitecture(_ executable: URL, validation: CageUpdateValidation? = nil) throws {
        try validation?.checkCancellation()
        let values = try executable.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
        guard values.isRegularFile == true, let fileSize = values.fileSize, fileSize >= 32 else {
            throw CageUpdateError("更新包可执行文件架构无效（需要 Apple Silicon arm64）")
        }
        let handle = try FileHandle(forReadingFrom: executable)
        defer { try? handle.close() }
        guard let head = try handle.read(upToCount: 32), head.count >= 32 else {
            throw CageUpdateError("更新包可执行文件架构无效（需要 Apple Silicon arm64）")
        }
        if isArm64MachO64Header(head) {
            return
        }
        let magicBE = readUInt32(head, at: 0, bigEndian: true)
        let isFat32 = magicBE == fatMagic || magicBE == fatCigam
        let isFat64 = magicBE == fatMagic64 || magicBE == fatCigam64
        guard isFat32 || isFat64 else {
            throw CageUpdateError("更新包可执行文件架构无效（需要 Apple Silicon arm64）")
        }
        let isBigEndian = magicBE == fatMagic || magicBE == fatMagic64
        let nfatArch = readUInt32(head, at: 4, bigEndian: isBigEndian)
        guard nfatArch >= 1, nfatArch <= maxFatArches else {
            throw CageUpdateError("更新包可执行文件架构无效（需要 Apple Silicon arm64）")
        }
        let entrySize = isFat64 ? 32 : 20
        let tableEnd = 8 + Int(nfatArch) * entrySize
        guard tableEnd <= fileSize else {
            throw CageUpdateError("更新包可执行文件架构无效（需要 Apple Silicon arm64）")
        }
        try handle.seek(toOffset: 0)
        guard let table = try handle.read(upToCount: tableEnd), table.count == tableEnd else {
            throw CageUpdateError("更新包可执行文件架构无效（需要 Apple Silicon arm64）")
        }
        let totalSize = UInt64(fileSize)
        for i in 0..<Int(nfatArch) {
            try validation?.checkCancellation()
            let base = 8 + i * entrySize
            let cpuType = readUInt32(table, at: base, bigEndian: isBigEndian)
            let sliceOffset: UInt64
            let sliceSize: UInt64
            if isFat64 {
                sliceOffset = readUInt64(table, at: base + 8, bigEndian: isBigEndian)
                sliceSize = readUInt64(table, at: base + 16, bigEndian: isBigEndian)
            } else {
                sliceOffset = UInt64(readUInt32(table, at: base + 8, bigEndian: isBigEndian))
                sliceSize = UInt64(readUInt32(table, at: base + 12, bigEndian: isBigEndian))
            }
            guard sliceOffset >= UInt64(tableEnd), sliceSize >= 32,
                  sliceOffset <= totalSize, sliceSize <= totalSize - sliceOffset else {
                continue
            }
            if cpuType == cpuTypeArm64 {
                try handle.seek(toOffset: sliceOffset)
                if let sliceHead = try handle.read(upToCount: 32), isArm64MachO64Header(sliceHead) {
                    return
                }
            }
        }
        throw CageUpdateError("更新包可执行文件架构无效（需要 Apple Silicon arm64）")
    }
    static func verifyApp(_ url: URL, version: String, team: String, gatekeeper: Bool = true, validation: CageUpdateValidation? = nil) throws {
        try validation?.checkCancellation()
        let values = try url.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
        guard values.isDirectory == true, values.isSymbolicLink != true, url.pathExtension == "app" else { throw CageUpdateError("更新包中缺少有效的 LadyBox.app") }
        let plist = url.appendingPathComponent("Contents/Info.plist")
        guard let info = try PropertyListSerialization.propertyList(from: Data(contentsOf: plist), format: nil) as? [String: Any],
              info["CFBundleIdentifier"] as? String == cageUpdateBundleID,
              info["CageVersion"] as? String == version,
              info["CFBundleExecutable"] as? String == "Cage" else { throw CageUpdateError("更新包的应用身份或版本不匹配") }
        if let minimum = info["LSMinimumSystemVersion"] as? String {
            let parts = minimum.split(separator: ".").compactMap { Int($0) }
            guard minimum.range(of: "^[0-9]+(\\.[0-9]+){0,2}$", options: .regularExpression) != nil,
                  (1...3).contains(parts.count), ProcessInfo.processInfo.isOperatingSystemAtLeast(OperatingSystemVersion(majorVersion: parts[0], minorVersion: parts.count > 1 ? parts[1] : 0, patchVersion: parts.count > 2 ? parts[2] : 0)) else { throw CageUpdateError("此更新需要更高版本的 macOS") }
        }
        _ = try signingInfo(url, bundle: true, expectedTeam: team)
        try verifyArchitecture(url.appendingPathComponent("Contents/MacOS/Cage"), validation: validation)
        for name in ["cage", "mihomo", "CageUpdateInstaller"] {
            let nested = url.appendingPathComponent("Contents/Resources/\(name)")
            guard FileManager.default.fileExists(atPath: nested.path) else { throw CageUpdateError("更新包缺少必要的应用组件") }
            _ = try signingInfo(nested, bundle: false, expectedTeam: team)
        }
        let electronEntry = url.appendingPathComponent("Contents/Resources/app/src/main.mjs")
        let electronHelper = url.appendingPathComponent("Contents/Frameworks/LadyBox Helper.app/Contents/MacOS/LadyBox Helper")
        guard FileManager.default.fileExists(atPath: electronEntry.path),
              FileManager.default.isExecutableFile(atPath: electronHelper.path) else {
            throw CageUpdateError("更新包缺少桌面运行时组件")
        }
        if gatekeeper { _ = try run("/usr/sbin/spctl", ["--assess", "--type", "execute", "--verbose=2", url.path], validation: validation) }
        try validation?.checkCancellation()
    }
    static func validateTree(_ app: URL, validation: CageUpdateValidation? = nil) throws {
        var rootStat = stat()
        guard lstat(app.path, &rootStat) == 0, (rootStat.st_mode & S_IFMT) == S_IFDIR else {
            throw CageUpdateError("更新包中缺少有效的 LadyBox.app")
        }
        guard let basePtr = realpath(app.path, nil) else {
            throw CageUpdateError("无法检查更新包内容")
        }
        let baseRoot = String(cString: basePtr)
        free(basePtr)
        let base = baseRoot.hasSuffix("/") ? baseRoot : baseRoot + "/"
        guard let items = FileManager.default.enumerator(at: app, includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey, .isSymbolicLinkKey], options: []) else { throw CageUpdateError("无法检查更新包内容") }
        var total: Int64 = 0
        var count = 0
        for case let entry as URL in items {
            try validation?.checkCancellation()
            count += 1
            guard count <= 50000 else { throw CageUpdateError("更新包包含越界文件或过多文件") }
            var st = stat()
            guard lstat(entry.path, &st) == 0 else {
                throw CageUpdateError("更新包包含越界文件或过多文件")
            }
            if (st.st_mode & S_IFMT) == S_IFLNK {
                guard let resolvedPtr = realpath(entry.path, nil) else {
                    throw CageUpdateError("更新包包含越界文件或过多文件")
                }
                let resolved = String(cString: resolvedPtr)
                free(resolvedPtr)
                guard resolved == baseRoot || resolved.hasPrefix(base) else {
                    throw CageUpdateError("更新包包含越界文件或过多文件")
                }
                continue
            }
            guard let resolvedPtr = realpath(entry.path, nil) else {
                throw CageUpdateError("更新包包含越界文件或过多文件")
            }
            let resolved = String(cString: resolvedPtr)
            free(resolvedPtr)
            guard resolved.hasPrefix(base) else {
                throw CageUpdateError("更新包包含越界文件或过多文件")
            }
            if (st.st_mode & S_IFMT) == S_IFREG { total += Int64(st.st_size) }
            guard total <= 1024 * 1024 * 1024 else { throw CageUpdateError("解包后的应用超过 1 GiB") }
        }
    }
    static func withMountedImage<T>(archive: URL, directory: URL, validation: CageUpdateValidation? = nil, body: (URL) throws -> T) throws -> T {
        let mount = directory.appendingPathComponent("mount", isDirectory: true)
        try privateDirectory(mount)
        defer {
            if (try? run("/usr/bin/hdiutil", ["detach", mount.path], timeout: 30)) == nil {
                _ = try? run("/usr/bin/hdiutil", ["detach", "-force", mount.path], timeout: 30)
            }
        }
        _ = try run("/usr/bin/hdiutil", ["attach", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mount.path, archive.path], validation: validation)
        try validation?.checkCancellation()
        return try body(mount)
    }
    static func staleVerifiedDirectories(in updatesRoot: URL, preservingPathHint: String? = nil) -> [URL] {
        guard let entries = try? FileManager.default.contentsOfDirectory(
            at: updatesRoot,
            includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey],
            options: []
        ) else {
            return []
        }
        let preservedDir: String? = {
            guard let hint = preservingPathHint,
                  let range = hint.range(of: "备份位置：") else { return nil }
            let rawPath = String(hint[range.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines)
            guard !rawPath.isEmpty else { return nil }
            return URL(fileURLWithPath: rawPath).deletingLastPathComponent().resolvingSymlinksInPath().standardizedFileURL.path
        }()
        var stale: [URL] = []
        for entry in entries {
            guard entry.lastPathComponent.hasPrefix("verified-") else { continue }
            guard let values = try? entry.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]),
                  values.isDirectory == true,
                  values.isSymbolicLink != true else { continue }
            if let preservedDir, entry.resolvingSymlinksInPath().standardizedFileURL.path == preservedDir {
                continue
            }
            stale.append(entry)
        }
        return stale
    }

    static func cleanupStaleVerifiedDirectories(in updatesRoot: URL, preservingPathHint: String? = nil) {
        for directory in staleVerifiedDirectories(in: updatesRoot, preservingPathHint: preservingPathHint) {
            try? FileManager.default.removeItem(at: directory)
        }
    }

    static func extract(archive: URL, hash: String, version: String, team: String, directory: URL, validation: CageUpdateValidation? = nil) throws -> URL {
        guard try digest(archive, validation: validation) == hash else { throw CageUpdateError("安装包下载后发生变化，请重新下载") }
        return try withMountedImage(archive: archive, directory: directory, validation: validation) { mount in
            let source = mount.appendingPathComponent("LadyBox.app", isDirectory: true)
            try validateTree(source, validation: validation)
            try verifyApp(source, version: version, team: team, validation: validation)
            let target = directory.appendingPathComponent("LadyBox.app", isDirectory: true)
            _ = try run("/usr/bin/ditto", [source.path, target.path], validation: validation)
            try validateTree(target, validation: validation)
            try verifyApp(target, version: version, team: team, validation: validation)
            return target
        }
    }
}

/// Owns update state for one native window. All state transitions run on main.
final class CageAppUpdater {
    private let bundleURL: URL
    private let root: URL
    private let onChange: ([String: Any]) -> Void
    private let quit: () -> Void
    private let reconnect: () -> Void
    private let confirmStop: (_ version: String, _ message: String, _ decision: @escaping (Bool) -> Void) -> Void
    private var state: [String: Any]
    private var worker: Process?
    private var validationTask: CageUpdateValidation?
    private var installer: Process?
    private var installerInput: Pipe?
    private var abortedInstallers: [Process] = []
    private var prepared: (directory: URL, app: URL, version: String, team: String)?
    private var generation = 0
    private var launchAcknowledged = false
    private var workbenchInitialized = false
    private var waitingForTermination = false
    private var installationCommitted = false
    private var awaitingStopConfirmation = false

    init(
        bundleURL: URL,
        onChange: @escaping ([String: Any]) -> Void,
        quit: @escaping () -> Void,
        reconnect: @escaping () -> Void,
        confirmStop: @escaping (_ version: String, _ message: String, _ decision: @escaping (Bool) -> Void) -> Void = { _, _, decision in decision(true) }
    ) {
        self.bundleURL = bundleURL.resolvingSymlinksInPath()
        self.onChange = onChange; self.quit = quit; self.reconnect = reconnect; self.confirmStop = confirmStop
        root = CageProfile.configURL().deletingLastPathComponent().appendingPathComponent("updates", isDirectory: true)
        let version = Bundle(url: bundleURL)?.object(forInfoDictionaryKey: "CageVersion") as? String ?? "开发版本"
        state = ["phase": "idle", "currentVersion": version, "message": ""]
        var preservingHint: String?
        if let data = try? Data(contentsOf: root.appendingPathComponent("last-result.json")), data.count < 16384,
           let result = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            let resultMessage = result["message"] as? String ?? ""
            let resultVersion = (result["version"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if result["success"] as? Bool == false {
                let isStaleFailure =
                    CageUpdateVersion.isValid(resultVersion) &&
                    CageUpdateVersion.isValid(version) &&
                    !CageUpdateVersion.isNewer(resultVersion, than: version)
                if !isStaleFailure {
                    state["message"] = resultMessage
                    state["phase"] = "failed"
                    state["retryable"] = true
                    preservingHint = resultMessage
                }
            } else {
                state["message"] = resultMessage
            }
        }
        let hasUpdateConfirmation = ProcessInfo.processInfo.environment["CAGE_UPDATE_CONFIRMATION"].flatMap(UUID.init(uuidString:)) != nil
        if !hasUpdateConfirmation {
            let staleVerified = CageUpdateFiles.staleVerifiedDirectories(in: root, preservingPathHint: preservingHint)
            if !staleVerified.isEmpty {
                DispatchQueue.global(qos: .utility).async {
                    for dir in staleVerified {
                        try? FileManager.default.removeItem(at: dir)
                    }
                }
            }
        }
    }

    private static let activePhases: Set<String> = ["checking", "downloading", "downloaded", "verifying", "installing"]

    var currentState: [String: Any] { state }
    var isBusy: Bool {
        Self.activePhases.contains(state["phase"] as? String ?? "")
    }
    var hasPreparedUpdate: Bool { prepared != nil }

    internal func setPreparedForTesting(directory: URL, app: URL, version: String, team: String, phase: String = "failed", message: String = "安装未完成") {
        prepared = (directory, app, version, team)
        state["phase"] = phase
        state["message"] = message
        state["latestVersion"] = version
        state["retryable"] = true
    }

    internal var hasActiveInstallerForTesting: Bool { installer != nil }
    internal var hasActiveWorkerForTesting: Bool { worker != nil }

    internal func seedInstallerForTesting(_ process: Process, input: Pipe? = nil) {
        installer = process
        installerInput = input
    }

    internal func triggerPrepareEnvironmentForTesting(stop: Bool) {
        prepareEnvironment(stop: stop)
    }

    internal var verifyArchiveForTesting: ((_ archive: URL, _ hash: String, _ version: String, _ directory: URL, _ validation: CageUpdateValidation) throws -> (app: URL, team: String))?

    internal func triggerVerifyDownloadForTesting(_ result: [String: Any]) {
        generation += 1
        verifyDownload(result, operation: generation)
    }

    private func clearPrepared() {
        guard let dir = prepared?.directory else { return }
        prepared = nil
        DispatchQueue.global(qos: .utility).async {
            try? FileManager.default.removeItem(at: dir)
        }
    }

    func handle(_ operation: String, manual: Bool = false) -> [String: Any] {
        let busy = isBusy
        if ["check", "install"].contains(operation), !manual, let value = state["retryAt"] as? String,
           let date = ISO8601DateFormatter().date(from: value), date > Date() { return state }
        switch operation {
        case "status": break
        case "check":
            if !busy && !awaitingStopConfirmation && worker == nil && validationTask == nil && installer == nil {
                if let existing = prepared {
                    if !FileManager.default.fileExists(atPath: existing.app.path) {
                        clearPrepared()
                        startDownload(checkOnly: true, manual: manual)
                    } else if manual {
                        startDownload(checkOnly: true, manual: true)
                    }
                } else {
                    startDownload(checkOnly: true, manual: manual)
                }
            }
        case "install":
            if !busy && !awaitingStopConfirmation && worker == nil && validationTask == nil && installer == nil {
                if let existing = prepared {
                    if FileManager.default.fileExists(atPath: existing.app.path) {
                        beginInstallation()
                    } else {
                        clearPrepared()
                        startDownload(checkOnly: true, manual: true)
                    }
                } else {
                    startDownload(checkOnly: false, manual: true)
                }
            }
        case "cancel":
            if installer == nil && !awaitingStopConfirmation && state["phase"] as? String != "installing" {
                generation += 1
                if let worker { CageUpdateFiles.stop(worker) }
                validationTask?.cancel()
                let nextPhase = prepared != nil ? "ready" : ((state["latestVersion"] as? String)?.isEmpty == false ? "available" : "idle")
                change(["phase": nextPhase, "message": "更新已取消，可稍后继续", "retryable": true])
            }
        default: break
        }
        return state
    }
    func cancelForTermination() {
        generation += 1
        awaitingStopConfirmation = false
        if let worker { CageUpdateFiles.stop(worker) }
        validationTask?.cancel()
        try? installerInput?.fileHandleForWriting.close()
        installerInput = nil
        if !installationCommitted, let helper = installer {
            installer = nil
            abortedInstallers.append(helper)
            CageUpdateFiles.stop(helper)
        }
    }
    func prepareForTermination(_ completion: @escaping () -> Void) -> Bool {
        if installationCommitted { return false }
        if waitingForTermination { return true }
        let download = worker, validation = validationTask, helper = installer
        let exitingHelpers = abortedInstallers
        let directory = prepared?.directory
        cancelForTermination()
        guard download != nil || validation != nil || helper != nil || !exitingHelpers.isEmpty || directory != nil else { return false }
        waitingForTermination = true
        change(["message": "正在取消更新并清理临时文件…"])
        DispatchQueue.global(qos: .utility).async {
            download?.waitUntilExit()
            validation?.wait()
            helper?.waitUntilExit()
            for exiting in exitingHelpers where exiting !== helper { exiting.waitUntilExit() }
            if let directory { try? FileManager.default.removeItem(at: directory) }
            DispatchQueue.main.async { self.waitingForTermination = false; completion() }
        }
        return true
    }
    var awaitingInitialWorkbench: Bool {
        guard let token = ProcessInfo.processInfo.environment["CAGE_UPDATE_CONFIRMATION"], UUID(uuidString: token) != nil else { return false }
        return !workbenchInitialized
    }
    func markLaunchReady() {
        workbenchInitialized = true
        guard !launchAcknowledged, let token = ProcessInfo.processInfo.environment["CAGE_UPDATE_CONFIRMATION"], UUID(uuidString: token) != nil,
              let data = try? JSONSerialization.data(withJSONObject: ["version": state["currentVersion"] as? String ?? ""]) else { return }
        do {
            try CageUpdateFiles.privateDirectory(root)
            try CageUpdateFiles.write(data, to: root.appendingPathComponent("launch-\(token).json"))
            launchAcknowledged = true
            change(["phase": "current", "message": "LadyBox 已更新至 \(state["currentVersion"] as? String ?? "")"])
        } catch { failure("更新已安装，但启动确认未能保存") }
    }
    private func change(_ values: [String: Any], clearCandidate: Bool = false) {
        if clearCandidate || values["phase"] as? String == "current" {
            state.removeValue(forKey: "latestVersion")
            state.removeValue(forKey: "prerelease")
        }
        for (key, value) in values { state[key] = value }
        onChange(state)
    }
    private func failure(_ message: String, retryAt: String = "") { change(["phase": "failed", "message": message, "retryable": true, "retryAt": retryAt]) }
    private var cage: URL { bundleURL.appendingPathComponent("Contents/Resources/cage") }
    private func startDownload(checkOnly: Bool, manual: Bool = false) {
        if !checkOnly {
            // Verify Developer ID signature of the running bundle BEFORE downloading
            // a multi-hundred-MB DMG so unsigned/ad-hoc/tampered bundles fail fast.
            do {
                _ = try CageUpdateFiles.signingInfo(self.bundleURL, bundle: true)
            } catch {
                failure(error.localizedDescription)
                return
            }
        }
        generation += 1; let operation = generation
        change(["phase": "checking", "message": "正在检查更新，优先使用主机网络", "receivedBytes": 0, "totalBytes": 0, "retryable": false, "retryAt": ""], clearCandidate: checkOnly && prepared == nil)
        let process = Process(); process.executableURL = cage
        var arguments = ["app-update", checkOnly ? "check" : "download"]
        if manual { arguments.append("--manual") }
        process.arguments = arguments
        let pipe = Pipe(); process.standardOutput = pipe; process.standardError = FileHandle.nullDevice
        worker = process
        do { try process.run() } catch { worker = nil; failure("无法启动更新检查，请确认应用组件完整"); return }
        DispatchQueue.global(qos: .utility).async {
            var pending = Data(); var last: [String: Any]?; var pendingTerminal: [String: Any]?
            while true {
                let chunk = pipe.fileHandleForReading.availableData
                if chunk.isEmpty { break }
                pending.append(chunk)
                if pending.count > 65536 { process.terminate(); break }
                while let end = pending.firstIndex(of: 10) {
                    let line = pending.prefix(upTo: end); pending.removeSubrange(...end)
                    guard let value = try? JSONSerialization.jsonObject(with: line) as? [String: Any] else { continue }
                    last = value
                    var visible = value; visible.removeValue(forKey: "archivePath"); visible.removeValue(forKey: "sha256")
                    let phase = visible["phase"] as? String ?? ""
                    if phase == "available" || phase == "downloading" || phase == "downloaded" {
                        visible["prerelease"] = (visible["prerelease"] as? Bool) ?? false
                    }
                    if Self.activePhases.contains(phase) {
                        pendingTerminal = nil
                        DispatchQueue.main.async { if self.generation == operation { self.change(visible) } }
                    } else {
                        pendingTerminal = visible
                    }
                }
            }
            process.waitUntilExit()
            let result = last
            let terminal = pendingTerminal
            DispatchQueue.main.async {
                if self.worker === process { self.worker = nil }
                guard self.generation == operation else { return }
                if process.terminationStatus != 0 {
                    var failed = terminal ?? [:]
                    failed["phase"] = "failed"
                    failed["message"] = result?["message"] as? String ?? "更新请求未完成，请重试"
                    failed["retryable"] = true
                    failed["retryAt"] = result?["retryAt"] as? String ?? ""
                    let shouldClear = checkOnly && self.prepared == nil
                    if shouldClear {
                        failed.removeValue(forKey: "latestVersion")
                        failed.removeValue(forKey: "prerelease")
                    }
                    self.change(failed, clearCandidate: shouldClear)
                } else if !checkOnly, let result, result["phase"] as? String == "downloaded" {
                    self.verifyDownload(result, operation: operation)
                } else {
                    if var terminal {
                        let phase = terminal["phase"] as? String ?? ""
                        if phase == "available" {
                            terminal["prerelease"] = (terminal["prerelease"] as? Bool) ?? false
                        }
                        if checkOnly, let existing = self.prepared {
                            if phase == "current" {
                                self.clearPrepared()
                                self.change(terminal)
                            } else if phase == "available" {
                                let nextVersion = (terminal["latestVersion"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                                if !nextVersion.isEmpty && nextVersion == existing.version && FileManager.default.fileExists(atPath: existing.app.path) {
                                    terminal["phase"] = "ready"
                                    terminal["latestVersion"] = existing.version
                                    terminal["message"] = "更新已下载并验证"
                                    terminal["retryable"] = true
                                    terminal["retryAt"] = ""
                                    self.change(terminal)
                                } else {
                                    self.clearPrepared()
                                    self.change(terminal)
                                }
                            } else {
                                self.change(terminal)
                            }
                        } else {
                            let shouldClear = checkOnly && phase == "waiting" && self.prepared == nil
                            if shouldClear {
                                terminal.removeValue(forKey: "latestVersion")
                                terminal.removeValue(forKey: "prerelease")
                            }
                            self.change(terminal, clearCandidate: shouldClear)
                        }
                    }
                    if checkOnly, self.state["phase"] as? String == "checking" {
                        if self.prepared != nil { self.clearPrepared() }
                        self.change(["phase": "current", "message": "当前已是最新版本"])
                    }
                }
            }
        }
    }
    private func verifyDownload(_ result: [String: Any], operation: Int) {
        guard let path = result["archivePath"] as? String, let hash = result["sha256"] as? String,
              let version = result["latestVersion"] as? String, hash.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil else { failure("下载进程返回了无效安装包"); return }
        let archive = URL(fileURLWithPath: path).resolvingSymlinksInPath()
        guard archive.path.hasPrefix(root.resolvingSymlinksInPath().path + "/download-"), archive.lastPathComponent == "LadyBox.dmg" else { failure("安装包路径不属于本次私有下载"); return }
        change(["phase": "verifying", "message": "正在验证 Apple 签名和应用内容", "retryable": false])
        let task = CageUpdateValidation()
        validationTask = task
        DispatchQueue.global(qos: .userInitiated).async {
            defer {
                task.finish()
                DispatchQueue.main.async { if self.validationTask === task { self.validationTask = nil } }
            }
            let directory = self.root.appendingPathComponent("verified-" + UUID().uuidString, isDirectory: true)
            do {
                try task.checkCancellation()
                let app: URL
                let team: String
                if let hook = self.verifyArchiveForTesting {
                    try CageUpdateFiles.privateDirectory(directory)
                    (app, team) = try hook(archive, hash, version, directory, task)
                } else {
                    team = try CageUpdateFiles.signingInfo(self.bundleURL, bundle: true)
                    try CageUpdateFiles.privateDirectory(directory)
                    app = try CageUpdateFiles.extract(archive: archive, hash: hash, version: version, team: team, directory: directory, validation: task)
                }
                try task.checkCancellation()
                DispatchQueue.main.async {
                    if self.generation != operation || task.isCancelled {
                        try? FileManager.default.removeItem(at: directory)
                        return
                    }
                    try? FileManager.default.removeItem(at: archive.deletingLastPathComponent())
                    self.prepared = (directory, app, version, team)
                    self.change(["phase": "ready", "message": "更新已下载并验证", "retryable": true])
                    self.beginInstallation()
                }
            } catch {
                try? FileManager.default.removeItem(at: directory)
                if !task.isCancelled {
                    try? FileManager.default.removeItem(at: archive.deletingLastPathComponent())
                }
                DispatchQueue.main.async { if self.generation == operation { self.failure(error.localizedDescription) } }
            }
        }
    }
    private func beginInstallation() {
        guard let prepared, installer == nil else { return }
        guard FileManager.default.fileExists(atPath: prepared.app.path) else {
            clearPrepared()
            startDownload(checkOnly: true)
            return
        }
        change(["phase": "installing", "message": "正在准备安装更新", "retryable": false])
        let operation = generation
        let task = CageUpdateValidation()
        validationTask = task
        DispatchQueue.global(qos: .userInitiated).async {
            defer {
                task.finish()
                DispatchQueue.main.async { if self.validationTask === task { self.validationTask = nil } }
            }
            var preparedInvalid = false
            do {
                guard !self.bundleURL.path.hasPrefix("/Volumes/"), self.bundleURL.pathExtension == "app" else { throw CageUpdateError("请先将 LadyBox 安装到应用程序目录，再自动更新") }
                preparedInvalid = true
                try CageUpdateFiles.verifyApp(prepared.app, version: prepared.version, team: prepared.team, validation: task)
                preparedInvalid = false
                let helper = prepared.directory.appendingPathComponent("CageUpdateInstaller")
                let originalHelper = self.bundleURL.appendingPathComponent("Contents/Resources/CageUpdateInstaller")
                try? FileManager.default.removeItem(at: helper)
                try FileManager.default.copyItem(at: originalHelper, to: helper)
                _ = try CageUpdateFiles.signingInfo(helper, bundle: false, expectedTeam: prepared.team)
                let plan = CageUpdatePlan(version: prepared.version, team: prepared.team, target: self.bundleURL.path, candidate: prepared.app.path,
                    backup: prepared.directory.appendingPathComponent("previous.app").path, parentPID: ProcessInfo.processInfo.processIdentifier, resultPath: self.root.appendingPathComponent("last-result.json").path)
                let planURL = prepared.directory.appendingPathComponent("install.json")
                try CageUpdateFiles.write(JSONEncoder().encode(plan), to: planURL)
                try task.checkCancellation()
                DispatchQueue.main.async { if self.generation == operation { self.launchInstaller(helper: helper, plan: planURL) } }
            } catch {
                let shouldInvalidateAndRecheck = preparedInvalid
                DispatchQueue.main.async {
                    if self.validationTask === task { self.validationTask = nil }
                    guard self.generation == operation else { return }
                    if shouldInvalidateAndRecheck {
                        self.clearPrepared()
                        self.startDownload(checkOnly: true)
                    } else {
                        self.failure(error.localizedDescription)
                    }
                }
            }
        }
    }
    private func launchInstaller(helper: URL, plan: URL) {
        let process = Process(); process.executableURL = helper; process.arguments = [plan.path]
        let input = Pipe(), output = Pipe(); process.standardInput = input; process.standardOutput = output; process.standardError = FileHandle.nullDevice
        installer = process; installerInput = input
        do { try process.run() } catch { installer = nil; installerInput = nil; failure("无法启动安全安装程序"); return }
        DispatchQueue.global(qos: .userInitiated).async {
            var data = Data()
            while data.count < 16384 {
                let byte = output.fileHandleForReading.readData(ofLength: 1)
                if byte.isEmpty || byte == Data([10]) { break }
                data.append(byte)
            }
            let response = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            DispatchQueue.main.async {
                guard self.installer === process, !self.waitingForTermination else { return }
                if response?["status"] as? String == "ready" { self.prepareEnvironment(stop: false) }
                else { self.abortInstaller(); self.failure(response?["message"] as? String ?? "安全安装准备失败，原应用已保留") }
            }
        }
    }
    private func abortInstaller() {
        try? installerInput?.fileHandleForWriting.close()
        installerInput = nil
        // Detach self.installer synchronously on main so an immediate retry
        // (`beginInstallation()` or `handle("install")`) is never dropped while the
        // old helper process finishes exiting in the background.
        guard let helper = installer else { return }
        installer = nil
        abortedInstallers.append(helper)
        CageUpdateFiles.stop(helper)
        DispatchQueue.global(qos: .utility).async { [weak self] in
            helper.waitUntilExit()
            DispatchQueue.main.async {
                self?.abortedInstallers.removeAll { $0 === helper }
            }
        }
    }
    private func prepareEnvironment(stop: Bool) {
        guard !waitingForTermination else { return }
        let operation = generation
        change(["phase": "installing", "message": stop ? "正在停止环境，准备安装" : "正在检查环境是否可安全更新"])
        if let existing = worker {
            CageUpdateFiles.stop(existing)
        }
        let arguments = ["prepare-update"] + (stop ? ["--stop"] : []) + ["--json"]
        let process = Process()
        process.executableURL = cage
        process.arguments = arguments
        let output = Pipe()
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        worker = process
        do {
            try process.run()
        } catch {
            if worker === process { worker = nil }
            abortInstaller()
            failure(error.localizedDescription)
            return
        }
        DispatchQueue.global(qos: .userInitiated).async {
            let expiration = DispatchWorkItem { CageUpdateFiles.stop(process) }
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 180, execute: expiration)
            let data = output.fileHandleForReading.readDataToEndOfFile()
            process.waitUntilExit()
            expiration.cancel()
            let parsedResult: [String: Any]?
            let parseError: Error?
            if data.count <= 16384, let result = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                parsedResult = result
                parseError = nil
            } else {
                parsedResult = nil
                parseError = CageUpdateError("无法确认环境已停止")
            }
            DispatchQueue.main.async {
                if self.worker === process { self.worker = nil }
                guard !self.waitingForTermination, self.generation == operation else { return }
                if let parseError {
                    self.abortInstaller()
                    self.failure(parseError.localizedDescription)
                    return
                }
                guard let result = parsedResult else {
                    self.abortInstaller()
                    self.failure("无法确认环境已停止")
                    return
                }
                switch result["status"] as? String {
                case "prepared" where process.terminationStatus == 0:
                    guard self.installer?.isRunning == true else { self.abortInstaller(); self.failure("安装程序已退出，原应用已保留"); self.reconnect(); return }
                    do {
                        try self.installerInput?.fileHandleForWriting.write(contentsOf: Data("COMMIT\n".utf8))
                        try self.installerInput?.fileHandleForWriting.close()
                        self.installationCommitted = true
                        self.change(["phase": "installing", "message": "正在安装并重启 LadyBox"])
                        self.quit()
                    } catch { self.abortInstaller(); self.failure("无法开始安装，原应用已保留"); self.reconnect() }
                case "stop_required" where !stop:
                    let version = self.prepared?.version ?? (self.state["latestVersion"] as? String ?? "")
                    let detail = result["message"] as? String ?? "当前隔离环境正在运行，完成安装前需要先停止环境并重启应用。"
                    self.awaitingStopConfirmation = true
                    self.change(["phase": "ready", "message": "新版本已验证就绪，等待确认停止隔离环境", "retryable": true])
                    self.confirmStop(version, detail) { [weak self = self] confirmed in
                        DispatchQueue.main.async {
                            guard let self else { return }
                            self.awaitingStopConfirmation = false
                            guard !self.waitingForTermination, self.generation == operation else {
                                self.abortInstaller()
                                return
                            }
                            if confirmed {
                                if self.installer?.isRunning == true {
                                    self.prepareEnvironment(stop: true)
                                } else {
                                    self.abortInstaller()
                                    self.beginInstallation()
                                }
                            } else {
                                self.abortInstaller()
                                self.change(["phase": "ready", "message": "更新已准备就绪，可随时继续安装", "retryable": true])
                            }
                        }
                    }
                default:
                    self.abortInstaller(); self.failure(result["message"] as? String ?? "环境未能安全停止，更新未安装")
                }
            }
        }
    }
}

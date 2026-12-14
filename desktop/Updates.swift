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

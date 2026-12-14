import Cocoa

@main
enum UpdatesTests {
    static func expect(_ condition: @autoclosure () -> Bool, _ message: String) throws {
        if !condition() { throw CageUpdateError("TEST FAILED: " + message) }
    }
    static func rejects(_ message: String, _ body: () throws -> Void) throws {
        var rejected = false
        do { try body() } catch { rejected = true }
        try expect(rejected, message)
    }
    static func main() throws {
        try expect(CageUpdateVersion.isNewer("0.2.0-alpha.10", than: "0.2.0-alpha.9"), "numeric prerelease ordering")
        try expect(CageUpdateVersion.isNewer("0.2.0", than: "0.2.0-alpha.10"), "stable promotion")
        for invalid in ["0.2.0-alpha.01", "../0.3.0", "1.0", "1.0.0/../../"] {
            try expect(!CageUpdateVersion.isNewer(invalid, than: "0.1.0"), "invalid version rejected")
        }
        try expect(!CageUpdateVersion.isNewer("0.2.0", than: "0.2.0"), "same version rejected")
        try expect(!CageUpdateVersion.isNewer("0.1.0", than: "0.2.0"), "downgrade rejected")

        let root = FileManager.default.temporaryDirectory.appendingPathComponent("cage-updates-test-" + UUID().uuidString)
        try CageUpdateFiles.privateDirectory(root)
        defer { try? FileManager.default.removeItem(at: root) }
        do {
            let saved = ProcessInfo.processInfo.environment["LADYBOX_CONFIG"]
            let directory = FileManager.default.currentDirectoryPath
            defer {
                _ = FileManager.default.changeCurrentDirectoryPath(directory)
                if let saved { setenv("LADYBOX_CONFIG", saved, 1) } else { unsetenv("LADYBOX_CONFIG") }
            }
            setenv("LADYBOX_CONFIG", "", 1)
            try expect(CageProfile.configURL() == FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".ladybox/config.json"), "empty profile agrees with backend default")
            try expect(FileManager.default.changeCurrentDirectoryPath(root.path), "enter isolated launch directory")
            let launchDirectory = FileManager.default.currentDirectoryPath
            setenv("LADYBOX_CONFIG", "selected profile/config.json", 1)
            CageProfile.pinEnvironment()
            let pinned = CageProfile.configURL()
            try expect(pinned.path == launchDirectory + "/selected profile/config.json", "relative profile pinned at launch")
            try expect(FileManager.default.changeCurrentDirectoryPath(directory), "simulate helper working directory")
            try expect(CageProfile.configURL() == pinned, "helper keeps original profile after cwd changes")
            let inherited = try CageUpdateFiles.run("/bin/sh", ["-c", "printf '%s' \"$LADYBOX_CONFIG\""])
            try expect(String(data: inherited, encoding: .utf8) == pinned.path, "actual child process inherits absolute profile")
        }
        let personalFiles = [
            "desktop-keyring.json", "favorites.json", "projects.json", "appearance.json", "workbench.json",
            "state/lima/persistent/disk", "webview/data/Local Storage/leveldb/000001.log",
            "workspace/project.txt"
        ]
        let profile = root.appendingPathComponent("profile")
        var personalData: [String: Data] = [:]
        for name in personalFiles {
            let file = profile.appendingPathComponent(name)
            try CageUpdateFiles.privateDirectory(file.deletingLastPathComponent())
            let bytes = Data("Keep \(name): 历史、收藏和登录状态\n\0".utf8)
            try CageUpdateFiles.write(bytes, to: file)
            personalData[name] = bytes
        }
        func verifyPersonalData() throws {
            for (name, expected) in personalData {
                let actual = try Data(contentsOf: profile.appendingPathComponent(name))
                try expect(actual == expected, "application replacement or rollback changed personal data: \(name)")
            }
        }
        // Exercise native Mach-O header verification (without /usr/bin/lipo) on real and synthetic binaries.
        try CageUpdateFiles.verifyArchitecture(URL(fileURLWithPath: CommandLine.arguments[0]))
        let hashFile = root.appendingPathComponent("content")
        try CageUpdateFiles.write(Data("abc".utf8), to: hashFile)
        try rejects("non-Mach-O executable refused") { try CageUpdateFiles.verifyArchitecture(hashFile) }
        do {
            func appendU32(_ data: inout Data, _ value: UInt32, bigEndian: Bool) {
                var v = bigEndian ? value.bigEndian : value.littleEndian
                withUnsafeBytes(of: &v) { data.append(contentsOf: $0) }
            }
            func appendU64(_ data: inout Data, _ value: UInt64, bigEndian: Bool) {
                var v = bigEndian ? value.bigEndian : value.littleEndian
                withUnsafeBytes(of: &v) { data.append(contentsOf: $0) }
            }
            func makeThinMachO64(cpuType: UInt32) -> Data {
                var d = Data()
                appendU32(&d, 0xfeedfacf, bigEndian: false)
                appendU32(&d, cpuType, bigEndian: false)
                d.append(Data(repeating: 0, count: 24))
                return d
            }
            let thinArm64 = root.appendingPathComponent("thin-arm64")
            try makeThinMachO64(cpuType: 0x0100000c).write(to: thinArm64)
            try CageUpdateFiles.verifyArchitecture(thinArm64)

            let thinX86 = root.appendingPathComponent("thin-x86_64")
            try makeThinMachO64(cpuType: 0x01000007).write(to: thinX86)
            try rejects("thin x86_64 binary refused") { try CageUpdateFiles.verifyArchitecture(thinX86) }

            // Universal fat32 (x86_64 + arm64) accepted
            var fat32 = Data()
            appendU32(&fat32, 0xcafebabe, bigEndian: true)
            appendU32(&fat32, 2, bigEndian: true)
            let slice1Offset: UInt32 = 8 + 2 * 20
            let slice2Offset: UInt32 = slice1Offset + 32
            // x86_64 entry
            appendU32(&fat32, 0x01000007, bigEndian: true)
            appendU32(&fat32, 3, bigEndian: true)
            appendU32(&fat32, slice1Offset, bigEndian: true)
            appendU32(&fat32, 32, bigEndian: true)
            appendU32(&fat32, 12, bigEndian: true)
            // arm64 entry
            appendU32(&fat32, 0x0100000c, bigEndian: true)
            appendU32(&fat32, 0, bigEndian: true)
            appendU32(&fat32, slice2Offset, bigEndian: true)
            appendU32(&fat32, 32, bigEndian: true)
            appendU32(&fat32, 14, bigEndian: true)
            fat32.append(makeThinMachO64(cpuType: 0x01000007))
            fat32.append(makeThinMachO64(cpuType: 0x0100000c))
            let fat32URL = root.appendingPathComponent("universal-fat32")
            try fat32.write(to: fat32URL)
            try CageUpdateFiles.verifyArchitecture(fat32URL)

            // Universal fat64 (x86_64 + arm64) accepted
            var fat64 = Data()
            appendU32(&fat64, 0xcafebabf, bigEndian: true)
            appendU32(&fat64, 2, bigEndian: true)
            let f64Slice1: UInt64 = 8 + 2 * 32
            let f64Slice2: UInt64 = f64Slice1 + 32
            appendU32(&fat64, 0x01000007, bigEndian: true)
            appendU32(&fat64, 3, bigEndian: true)
            appendU64(&fat64, f64Slice1, bigEndian: true)
            appendU64(&fat64, 32, bigEndian: true)
            appendU32(&fat64, 12, bigEndian: true)
            appendU32(&fat64, 0, bigEndian: true)
            appendU32(&fat64, 0x0100000c, bigEndian: true)
            appendU32(&fat64, 0, bigEndian: true)
            appendU64(&fat64, f64Slice2, bigEndian: true)
            appendU64(&fat64, 32, bigEndian: true)
            appendU32(&fat64, 14, bigEndian: true)
            appendU32(&fat64, 0, bigEndian: true)
            fat64.append(makeThinMachO64(cpuType: 0x01000007))
            fat64.append(makeThinMachO64(cpuType: 0x0100000c))
            let fat64URL = root.appendingPathComponent("universal-fat64")
            try fat64.write(to: fat64URL)
            try CageUpdateFiles.verifyArchitecture(fat64URL)

            // Java .class file sharing 0xCAFEBABE magic must be rejected
            var javaClass = Data()
            appendU32(&javaClass, 0xcafebabe, bigEndian: true)
            appendU32(&javaClass, 0x0000003d, bigEndian: true) // Java 17 classfile version
            javaClass.append(Data(repeating: 0, count: 64))
            let javaURL = root.appendingPathComponent("Fake.class")
            try javaClass.write(to: javaURL)
            try rejects("Java class file sharing 0xCAFEBABE magic refused") { try CageUpdateFiles.verifyArchitecture(javaURL) }
        }
        let hash = try CageUpdateFiles.digest(hashFile)
        try expect(hash == "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", "stream digest")
        let permissions = try FileManager.default.attributesOfItem(atPath: hashFile.path)
        try expect((permissions[.posixPermissions] as? NSNumber)?.intValue == 0o600, "private file mode")
        let escaped = root.appendingPathComponent("escaped.app")
        try CageUpdateFiles.privateDirectory(escaped)
        try FileManager.default.createSymbolicLink(at: escaped.appendingPathComponent("outside"), withDestinationURL: hashFile)
        try rejects("app symlink escape") { try CageUpdateFiles.validateTree(escaped) }

        let dangling = root.appendingPathComponent("dangling.app")
        try CageUpdateFiles.privateDirectory(dangling)
        try FileManager.default.createSymbolicLink(atPath: dangling.appendingPathComponent("broken-link").path, withDestinationPath: "./does-not-exist")
        try rejects("dangling symlink rejected by validateTree") { try CageUpdateFiles.validateTree(dangling) }

        let internalLink = root.appendingPathComponent("internal-link.app")
        try CageUpdateFiles.privateDirectory(internalLink)
        try Data("ok".utf8).write(to: internalLink.appendingPathComponent("target.txt"))
        try FileManager.default.createSymbolicLink(atPath: internalLink.appendingPathComponent("alias.txt").path, withDestinationPath: "target.txt")
        try CageUpdateFiles.validateTree(internalLink)

        // Missing root and symlinked .app root must be rejected before realpath traversal.
        try rejects("missing app root rejected by validateTree") {
            try CageUpdateFiles.validateTree(root.appendingPathComponent("missing.app"))
        }
        let symlinkRoot = root.appendingPathComponent("symlink-root.app")
        try FileManager.default.createSymbolicLink(at: symlinkRoot, withDestinationURL: internalLink)
        try rejects("symlinked app root rejected by validateTree") {
            try CageUpdateFiles.validateTree(symlinkRoot)
        }

        // Symlinked config dir canonicalization for planned backup/resultPath
        let realCfgDir = root.appendingPathComponent("real-cfg-dir")
        let verifiedSub = realCfgDir.appendingPathComponent("updates/verified-1")
        try CageUpdateFiles.privateDirectory(verifiedSub)
        let linkCfgDir = root.appendingPathComponent("link-cfg-dir")
        try FileManager.default.createSymbolicLink(at: linkCfgDir, withDestinationURL: realCfgDir)
        let plannedBackup = linkCfgDir.appendingPathComponent("updates/verified-1/previous.app").path
        let plannedResult = linkCfgDir.appendingPathComponent("updates/last-result.json").path
        try expect(
            CageUpdateFiles.canonicalPlannedFilePath(plannedBackup) == verifiedSub.resolvingSymlinksInPath().appendingPathComponent("previous.app").path,
            "symlinked parent dir resolved for non-existent backup path"
        )
        try expect(
            CageUpdateFiles.canonicalPlannedFilePath(plannedResult) == realCfgDir.resolvingSymlinksInPath().appendingPathComponent("updates/last-result.json").path,
            "symlinked parent dir resolved for non-existent resultPath"
        )
        let leafSymlink = verifiedSub.appendingPathComponent("symlink-leaf")
        try FileManager.default.createSymbolicLink(atPath: leafSymlink.path, withDestinationPath: "/tmp/nowhere")
        try expect(CageUpdateFiles.canonicalPlannedFilePath(leafSymlink.path) == nil, "leaf symlink rejected")

        let old = root.appendingPathComponent("LadyBox.app"), next = root.appendingPathComponent("next.app"), backup = root.appendingPathComponent("backup.app")
        for location in [old, next, backup] { try CageUpdateFiles.privateDirectory(location) }
        try Data("old".utf8).write(to: old.appendingPathComponent("marker"))
        try Data("old".utf8).write(to: backup.appendingPathComponent("marker"))
        try Data("new".utf8).write(to: next.appendingPathComponent("marker"))
        try CageUpdateFiles.replaceAndVerify(target: old, candidate: next, backup: backup, manager: .default) {
            let marker = try String(contentsOf: $0.appendingPathComponent("marker"), encoding: .utf8)
            try expect(marker == "new", "new content reaches final install path")
        }
        try verifyPersonalData()
        try CageUpdateFiles.restore(backup: backup, target: old, manager: .default)
        try verifyPersonalData()
        let restored = try String(contentsOf: old.appendingPathComponent("marker"), encoding: .utf8)
        try expect(restored == "old", "launch failure can restore original")
        try CageUpdateFiles.privateDirectory(next)
        try Data("invalid".utf8).write(to: next.appendingPathComponent("marker"))
        try rejects("post-install validation must roll back") {
            try CageUpdateFiles.replaceAndVerify(target: old, candidate: next, backup: backup, manager: .default) { _ in throw CageUpdateError("verification failed") }
        }
        let rollback = try String(contentsOf: old.appendingPathComponent("marker"), encoding: .utf8)
        try expect(rollback == "old", "failed validation leaves original installed")
        try verifyPersonalData()
        try CageUpdateFiles.privateDirectory(next)
        try Data("invalid-after-replace".utf8).write(to: next.appendingPathComponent("marker"))
        var replaced = false
        try rejects("post-install and rollback failure must remain a changed transaction") {
            try CageUpdateFiles.replaceAndVerify(target: old, candidate: next, backup: backup, manager: .default,
                onReplace: { replaced = true }, restoreOriginal: { throw CageUpdateError("injected restore I/O failure") }) { _ in
                    throw CageUpdateError("injected validation failure")
                }
        }
        try expect(replaced, "replacement must be recorded before validation or rollback can fail")
        let failedTarget = try String(contentsOf: old.appendingPathComponent("marker"), encoding: .utf8)
        let retainedBackup = try String(contentsOf: backup.appendingPathComponent("marker"), encoding: .utf8)
        try expect(failedTarget == "invalid-after-replace" && retainedBackup == "old", "double failure must retain the original backup and report the changed target")
        try CageUpdateFiles.restore(backup: backup, target: old, manager: .default)
        try verifyPersonalData()
        try rejects("unsigned application refused") { _ = try CageUpdateFiles.signingInfo(old, bundle: true) }

        // A real child that ignores SIGTERM must not keep cancellation pending.
        let running = root.appendingPathComponent("validation-running")
        let task = CageUpdateValidation()
        DispatchQueue.global().async {
            defer { task.finish() }
            _ = try? CageUpdateFiles.run("/bin/sh", ["-c", "trap '' TERM; touch \"$1\"; exec /bin/sleep 30", "validation", running.path], validation: task)
        }
        let startedDeadline = Date().addingTimeInterval(5)
        while !FileManager.default.fileExists(atPath: running.path) && Date() < startedDeadline { Thread.sleep(forTimeInterval: 0.01) }
        try expect(FileManager.default.fileExists(atPath: running.path), "real validation child started")
        let cancelledAt = Date()
        task.cancel(); task.wait()
        try expect(Date().timeIntervalSince(cancelledAt) < 5, "unresponsive verification process is killed and joined")

        // Mount only this test's own tiny image. Cancellation inside the real
        // mount scope must still execute hdiutil detach before completion.
        let contents = root.appendingPathComponent("image-source")
        try CageUpdateFiles.privateDirectory(contents)
        try Data("fixture".utf8).write(to: contents.appendingPathComponent("marker"))
        let archive = root.appendingPathComponent("fixture.dmg")
        _ = try CageUpdateFiles.run("/usr/bin/hdiutil", ["create", "-size", "20m", "-fs", "HFS+", "-volname", "CageUpdateQA", "-srcfolder", contents.path, archive.path])
        let mountTask = CageUpdateValidation()
        try rejects("cancelled mounted verification") {
            try CageUpdateFiles.withMountedImage(archive: archive, directory: root.appendingPathComponent("verification"), validation: mountTask) { mount in
                try expect(FileManager.default.fileExists(atPath: mount.appendingPathComponent("marker").path), "test image mounted")
                mountTask.cancel()
                try mountTask.checkCancellation()
            }
        }
        mountTask.finish(); mountTask.wait()
        let mounts = try CageUpdateFiles.run("/usr/bin/hdiutil", ["info", "-plist"])
        let info = try PropertyListSerialization.propertyList(from: mounts, format: nil) as? [String: Any]
        let images = info?["images"] as? [[String: Any]] ?? []
        try expect(!images.contains(where: { $0["image-path"] as? String == archive.path }), "cancellation detached its own image")

        // Stale verified-* cleanup must remove abandoned directories while preserving a
        // recovery backup referenced by last-result.json.
        do {
            let cleanupUpdatesRoot = root.appendingPathComponent("cleanup-profile/updates", isDirectory: true)
            let staleA = cleanupUpdatesRoot.appendingPathComponent("verified-stale-a", isDirectory: true)
            let staleB = cleanupUpdatesRoot.appendingPathComponent("verified-stale-b", isDirectory: true)
            let rescueDir = cleanupUpdatesRoot.appendingPathComponent("verified-rescue", isDirectory: true)
            let rescueBackup = rescueDir.appendingPathComponent("previous.app", isDirectory: true)
            let resumeDir = cleanupUpdatesRoot.appendingPathComponent("download-resume", isDirectory: true)
            for dir in [staleA, staleB, rescueBackup, resumeDir] {
                try CageUpdateFiles.privateDirectory(dir)
            }
            CageUpdateFiles.cleanupStaleVerifiedDirectories(
                in: cleanupUpdatesRoot,
                preservingPathHint: "自动恢复未完成。备份位置：\(rescueBackup.path)"
            )
            try expect(!FileManager.default.fileExists(atPath: staleA.path), "stale verified-a removed")
            try expect(!FileManager.default.fileExists(atPath: staleB.path), "stale verified-b removed")
            try expect(FileManager.default.fileExists(atPath: rescueDir.path), "referenced rescue backup preserved")
            try expect(FileManager.default.fileExists(atPath: resumeDir.path), "download-resume untouched")
        }

        // CageUpdatePlan Codable round-trip matches the installer IPC contract.
        do {
            let plan = CageUpdatePlan(
                version: "0.2.0",
                team: "TESTTEAM01",
                target: "/Applications/LadyBox.app",
                candidate: "/tmp/verified-1/LadyBox.app",
                backup: "/tmp/verified-1/previous.app",
                parentPID: 4242,
                resultPath: "/tmp/last-result.json"
            )
            let encoded = try JSONEncoder().encode(plan)
            let decoded = try JSONDecoder().decode(CageUpdatePlan.self, from: encoded)
            try expect(
                decoded.version == plan.version &&
                decoded.team == plan.team &&
                decoded.target == plan.target &&
                decoded.candidate == plan.candidate &&
                decoded.backup == plan.backup &&
                decoded.parentPID == plan.parentPID &&
                decoded.resultPath == plan.resultPath,
                "CageUpdatePlan JSON round-trip preserves all fields"
            )
        }

        if CommandLine.arguments.count == 2 {
            let signed = URL(fileURLWithPath: CommandLine.arguments[1])
            let team = try CageUpdateFiles.signingInfo(signed, bundle: true)
            let version = Bundle(url: signed)?.object(forInfoDictionaryKey: "CageVersion") as? String ?? ""
            try CageUpdateFiles.verifyApp(signed, version: version, team: team, gatekeeper: false)
            try rejects("different publisher refused") { _ = try CageUpdateFiles.signingInfo(signed, bundle: true, expectedTeam: "AAAAAAAAAA") }
            let tampered = root.appendingPathComponent("tampered.app")
            try FileManager.default.copyItem(at: signed, to: tampered)
            let plist = tampered.appendingPathComponent("Contents/Info.plist")
            try Data("tampered".utf8).write(to: plist)
            try rejects("real signature tampering refused") { _ = try CageUpdateFiles.signingInfo(tampered, bundle: true, expectedTeam: team) }
            print("PASS: real App architecture and Developer ID signature, wrong publisher, and tampered App checks")
        }
        print("PASS: absolute profile inheritance, personal data preservation, versions, containment, replacement/double-failure rollback, process cancellation, and temporary image cleanup")
    }
}

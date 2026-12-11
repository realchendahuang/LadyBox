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

        // A just-installed instance can be rolled back natively until the
        // trusted workbench explicitly confirms its API initialization.
        // During this confirmation window, startup MUST preserve active verified-* rollback backups.
        let savedEnvironment = ProcessInfo.processInfo.environment
        let confirmation = UUID().uuidString
        setenv("LADYBOX_CONFIG", root.appendingPathComponent("profile/config.json").path, 1)
        defer {
            for key in ["CAGE_UPDATE_CONFIRMATION", "LADYBOX_CONFIG"] {
                if let value = savedEnvironment[key] { setenv(key, value, 1) } else { unsetenv(key) }
            }
        }
        do {
            let activeRollbackDir = root.appendingPathComponent("profile/updates/verified-active-rollback", isDirectory: true)
            let activeRollbackBackup = activeRollbackDir.appendingPathComponent("previous.app", isDirectory: true)
            try CageUpdateFiles.privateDirectory(activeRollbackBackup)
            setenv("CAGE_UPDATE_CONFIRMATION", confirmation, 1)
            defer { unsetenv("CAGE_UPDATE_CONFIRMATION") }
            let updater = CageAppUpdater(bundleURL: old, onChange: { _ in }, quit: {}, reconnect: {})
            Thread.sleep(forTimeInterval: 0.1)
            try expect(FileManager.default.fileExists(atPath: activeRollbackBackup.path), "active verified-* rollback backup preserved during CAGE_UPDATE_CONFIRMATION window")
            try expect(updater.awaitingInitialWorkbench, "newly installed uninitialized window permits native rollback termination")
            updater.markLaunchReady()
            try expect(!updater.awaitingInitialWorkbench, "initialized workbench keeps ordinary quit confirmation")
            try expect(FileManager.default.fileExists(atPath: root.appendingPathComponent("profile/updates/launch-\(confirmation).json").path), "explicit workbench readiness writes installer acknowledgement")
            try? FileManager.default.removeItem(at: activeRollbackDir)
        }

        let probeBundle = root.appendingPathComponent("retry-protocol.app")
        let resources = probeBundle.appendingPathComponent("Contents/Resources")
        try CageUpdateFiles.privateDirectory(resources)
        let countFile = root.appendingPathComponent("retry-invocations")
        let retryAt = ISO8601DateFormatter().string(from: Date().addingTimeInterval(3600))
        let script = "#!/bin/sh\nprintf x >> '\(countFile.path)'\nprintf '%s\\n' '{\"phase\":\"failed\",\"message\":\"limited\",\"retryable\":true,\"retryAt\":\"\(retryAt)\"}'\nexit 1\n"
        let probe = resources.appendingPathComponent("cage")
        try Data(script.utf8).write(to: probe)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: probe.path)
        var received: [String: Any] = [:]
        let limited = CageAppUpdater(bundleURL: probeBundle, onChange: { received = $0 }, quit: {}, reconnect: {})
        _ = limited.handle("check")
        let deadline = Date().addingTimeInterval(5)
        while (received["phase"] as? String != "failed" || limited.hasActiveWorkerForTesting) && Date() < deadline {
            _ = RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
        }
        try expect(!limited.hasActiveWorkerForTesting, "native process-exit handling cleared worker before failed state settled")
        try expect(limited.handle("status")["retryAt"] as? String == retryAt, "native process-exit handling retained server retry deadline")
        _ = limited.handle("check"); _ = limited.handle("install")
        let invocationData = try Data(contentsOf: countFile)
        try expect(String(data: invocationData, encoding: .utf8) == "x", "native menu or install bypassed cooldown")
        print("PASS: native update failure retained retry deadline and blocked early check/install")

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

            // CageAppUpdater.init cleans stale verified-* automatically on startup.
            let staleOnBoot = root.appendingPathComponent("profile/updates/verified-boot-orphan", isDirectory: true)
            try CageUpdateFiles.privateDirectory(staleOnBoot)
            _ = CageAppUpdater(bundleURL: old, onChange: { _ in }, quit: {}, reconnect: {})
            let cleanDeadline = Date().addingTimeInterval(5)
            while FileManager.default.fileExists(atPath: staleOnBoot.path) && Date() < cleanDeadline {
                Thread.sleep(forTimeInterval: 0.02)
            }
            try expect(!FileManager.default.fileExists(atPath: staleOnBoot.path), "updater init cleaned stale verified-* directory")
        }

        // Retry with invalidated prepared update must clear prepared and re-check instead of deadlocking.
        do {
            let recheckBundle = root.appendingPathComponent("recheck-prepared.app")
            let recheckResources = recheckBundle.appendingPathComponent("Contents/Resources")
            try CageUpdateFiles.privateDirectory(recheckResources)
            let argsFile = root.appendingPathComponent("recheck-args")
            let probeScript = """
            #!/bin/sh
            printf '%s\\n' "$*" >> '\(argsFile.path)'
            printf '%s\\n' '{"phase":"waiting","message":"主机网络无法连接更新源，LadyBox 代理也不可用：尚未配置代理","retryable":true}'
            exit 0
            """
            let recheckProbe = recheckResources.appendingPathComponent("cage")
            try Data(probeScript.utf8).write(to: recheckProbe)
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: recheckProbe.path)

            // Case 1: prepared.app missing on disk -> handle("install") clears prepared and runs check -> waiting
            var latestState: [String: Any] = [:]
            let recheckUpdater = CageAppUpdater(bundleURL: recheckBundle, onChange: { latestState = $0 }, quit: {}, reconnect: {})
            let missingDir = root.appendingPathComponent("profile/updates/verified-missing", isDirectory: true)
            recheckUpdater.setPreparedForTesting(
                directory: missingDir,
                app: missingDir.appendingPathComponent("LadyBox.app"),
                version: "9.9.9",
                team: "TESTTEAM01",
                phase: "failed",
                message: "上次安装失败"
            )
            try expect(recheckUpdater.hasPreparedUpdate, "prepared seeded before retry")
            _ = recheckUpdater.handle("install")
            let dl1 = Date().addingTimeInterval(5)
            while (latestState["phase"] as? String != "waiting" || recheckUpdater.hasActiveWorkerForTesting) && Date() < dl1 {
                _ = RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
            }
            try expect(!recheckUpdater.hasPreparedUpdate, "missing prepared update cleared on retry")
            try expect(latestState["phase"] as? String == "waiting", "waiting phase preserved from check probe")
            try expect(!recheckUpdater.hasActiveWorkerForTesting, "worker cleared before Case 2 starts")

            // Case 2: prepared.app exists on disk but fails verifyApp -> clears prepared and re-checks
            let corruptDir = root.appendingPathComponent("profile/updates/verified-corrupt", isDirectory: true)
            let corruptApp = corruptDir.appendingPathComponent("LadyBox.app", isDirectory: true)
            try CageUpdateFiles.privateDirectory(corruptApp)
            latestState = [:]
            recheckUpdater.setPreparedForTesting(
                directory: corruptDir,
                app: corruptApp,
                version: "9.9.9",
                team: "TESTTEAM01",
                phase: "failed",
                message: "验证失败"
            )
            _ = recheckUpdater.handle("install")
            let dl2 = Date().addingTimeInterval(5)
            while (recheckUpdater.hasPreparedUpdate || latestState["phase"] as? String != "waiting" || recheckUpdater.hasActiveWorkerForTesting) && Date() < dl2 {
                _ = RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
            }
            try expect(!recheckUpdater.hasActiveWorkerForTesting, "worker cleared after Case 2 check probe")
            try expect(!recheckUpdater.hasPreparedUpdate, "corrupt prepared update cleared after verifyApp failure")
            let recordedArgs = try String(contentsOf: argsFile, encoding: .utf8)
            try expect(recordedArgs.components(separatedBy: "app-update check").count >= 3, "both stale prepared retries fell back to app-update check")
            print("PASS: stale verified-* cleanup and invalidated prepared retry recovery")
        }

        // abortInstaller() must detach self.installer synchronously on main so both
        // confirmStop -> retry beginInstallation() and decline -> immediate handle("install")
        // are never silently dropped while an old helper exits in the background.
        do {
            let abortBundle = root.appendingPathComponent("abort-race.app")
            let abortResources = abortBundle.appendingPathComponent("Contents/Resources")
            try CageUpdateFiles.privateDirectory(abortResources)
            let abortProbeScript = """
            #!/bin/sh
            if [ "$1" = "prepare-update" ]; then
              printf '%s\\n' '{"status":"stop_required","message":"隔离环境正在运行"}'
              exit 0
            fi
            printf '%s\\n' '{"phase":"waiting","message":"stub","retryable":true}'
            exit 0
            """
            let abortProbe = abortResources.appendingPathComponent("cage")
            try Data(abortProbeScript.utf8).write(to: abortProbe)
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: abortProbe.path)

            // Case A: confirmStop returns true when installer already exited -> abortInstaller(); beginInstallation() runs immediately
            var observedPhasesA: [String] = []
            let updaterA = CageAppUpdater(
                bundleURL: abortBundle,
                onChange: { state in
                    if let phase = state["phase"] as? String { observedPhasesA.append(phase) }
                },
                quit: {},
                reconnect: {},
                confirmStop: { _, _, decision in decision(true) }
            )
            let prepDirA = root.appendingPathComponent("profile/updates/verified-abort-a", isDirectory: true)
            let prepAppA = prepDirA.appendingPathComponent("LadyBox.app", isDirectory: true)
            try CageUpdateFiles.privateDirectory(prepAppA)
            updaterA.setPreparedForTesting(directory: prepDirA, app: prepAppA, version: "9.9.9", team: "TESTTEAM01", phase: "ready", message: "就绪")
            let exitedHelper = Process()
            exitedHelper.executableURL = URL(fileURLWithPath: "/usr/bin/true")
            try exitedHelper.run()
            exitedHelper.waitUntilExit()
            updaterA.seedInstallerForTesting(exitedHelper)
            try expect(updaterA.hasActiveInstallerForTesting, "exited helper seeded before confirmStop")
            updaterA.triggerPrepareEnvironmentForTesting(stop: false)
            let dlA = Date().addingTimeInterval(5)
            while (!observedPhasesA.contains("waiting") || updaterA.hasPreparedUpdate || updaterA.hasActiveWorkerForTesting) && Date() < dlA {
                _ = RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
            }
            try expect(!updaterA.hasActiveWorkerForTesting, "worker cleared after confirmStop retry")
            try expect(!updaterA.hasActiveInstallerForTesting, "exited helper detached synchronously on confirmStop retry")
            // Expected phase sequence includes "installing" (from prepareEnvironment), "ready" (awaiting stop),
            // and a SECOND "installing" (from beginInstallation() immediately after abortInstaller()).
            let installingCountA = observedPhasesA.filter { $0 == "installing" }.count
            try expect(installingCountA >= 2, "confirmStop retry entered beginInstallation instead of being swallowed (phases=\(observedPhasesA))")

            // Case B: user declines stop ("稍后安装") while helper ignores SIGTERM -> immediate handle("install") succeeds
            var latestStateB: [String: Any] = [:]
            var promptDeclined = false
            let updaterB = CageAppUpdater(
                bundleURL: abortBundle,
                onChange: { latestStateB = $0 },
                quit: {},
                reconnect: {},
                confirmStop: { _, _, decision in
                    promptDeclined = true
                    decision(false)
                }
            )
            let prepDirB = root.appendingPathComponent("profile/updates/verified-abort-b", isDirectory: true)
            let prepAppB = prepDirB.appendingPathComponent("LadyBox.app", isDirectory: true)
            try CageUpdateFiles.privateDirectory(prepAppB)
            updaterB.setPreparedForTesting(directory: prepDirB, app: prepAppB, version: "9.9.9", team: "TESTTEAM01", phase: "ready", message: "就绪")
            let slowHelper = Process()
            slowHelper.executableURL = URL(fileURLWithPath: "/bin/sh")
            slowHelper.arguments = ["-c", "trap '' TERM; exec /bin/sleep 30"]
            try slowHelper.run()
            defer { if slowHelper.isRunning { Darwin.kill(slowHelper.processIdentifier, SIGKILL); slowHelper.waitUntilExit() } }
            updaterB.seedInstallerForTesting(slowHelper)
            updaterB.triggerPrepareEnvironmentForTesting(stop: false)
            let dlB = Date().addingTimeInterval(5)
            while (!promptDeclined || (latestStateB["message"] as? String) != "更新已准备就绪，可随时继续安装") && Date() < dlB {
                _ = RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
            }
            try expect(promptDeclined && (latestStateB["phase"] as? String) == "ready", "declined stop returned to ready")
            try expect(!updaterB.hasActiveInstallerForTesting, "slow-exiting helper detached synchronously on decline")
            let retryState = updaterB.handle("install")
            try expect(retryState["phase"] as? String == "installing", "immediate handle(\"install\") after decline entered installing without being blocked by slow helper exit")
            var terminatedB = false
            if updaterB.prepareForTermination({ terminatedB = true }) {
                let termDeadline = Date().addingTimeInterval(6)
                while !terminatedB && Date() < termDeadline {
                    _ = RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.02))
                }
                try expect(terminatedB, "prepareForTermination joined slow aborted helper cleanly")
            }
            print("PASS: abortInstaller synchronous detach unblocks confirmStop retry and immediate reinstall")
        }

        // prepare-update --stop must be tracked in self.worker and stopped/joined by
        // prepareForTermination so quitting mid-update never leaves an orphan stop process.
        do {
            let stopBundle = root.appendingPathComponent("prepare-stop-track.app")
            let stopResources = stopBundle.appendingPathComponent("Contents/Resources")
            try CageUpdateFiles.privateDirectory(stopResources)
            let pidFile = root.appendingPathComponent("prepare-stop.pid")
            let stopScript = """
            #!/bin/sh
            if [ "$1" = "prepare-update" ] && [ "$2" = "--stop" ]; then
              printf '%s' "$$" > "\(pidFile.path)"
              exec /bin/sleep 30
            fi
            printf '%s\\n' '{"status":"prepared"}'
            exit 0
            """
            let stopCage = stopResources.appendingPathComponent("cage")
            try Data(stopScript.utf8).write(to: stopCage)
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: stopCage.path)

            var quitCalled = false
            let stopUpdater = CageAppUpdater(
                bundleURL: stopBundle,
                onChange: { _ in },
                quit: { quitCalled = true },
                reconnect: {}
            )
            stopUpdater.triggerPrepareEnvironmentForTesting(stop: true)
            try expect(stopUpdater.hasActiveWorkerForTesting, "prepare-update --stop tracked in self.worker")

            let startDeadline = Date().addingTimeInterval(3)
            var recordedPID: pid_t = 0
            while recordedPID == 0 && Date() < startDeadline {
                if let text = try? String(contentsOf: pidFile, encoding: .utf8),
                   let parsed = Int32(text.trimmingCharacters(in: .whitespacesAndNewlines)),
                   parsed > 0 {
                    recordedPID = parsed
                    break
                }
                _ = RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
            }
            try expect(recordedPID > 0, "prepare-update --stop subprocess started (pid=\(recordedPID))")
            defer {
                if recordedPID > 0 { _ = Darwin.kill(recordedPID, SIGKILL) }
            }

            var terminationFinished = false
            let deferred = stopUpdater.prepareForTermination { terminationFinished = true }
            try expect(deferred, "prepareForTermination returns true while prepare-update --stop is active")
            let termDeadline = Date().addingTimeInterval(5)
            while (!terminationFinished || stopUpdater.hasActiveWorkerForTesting) && Date() < termDeadline {
                _ = RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
            }
            try expect(terminationFinished, "prepareForTermination completed after stopping prepare-update --stop")
            try expect(Darwin.kill(recordedPID, 0) != 0, "prepare-update --stop process terminated with no orphan left behind")
            try expect(!stopUpdater.hasActiveWorkerForTesting, "worker cleared after prepare-update --stop exited")
            try expect(!quitCalled, "aborted prepare-update --stop never commits quit")
            print("PASS: prepare-update --stop tracked in worker and terminated by prepareForTermination")
        }

        // Cancelling during verification must clean only the extracted verified-* staging
        // directory while preserving the downloaded DMG in download-resume for retry;
        // genuine verification failures must still remove the untrusted download directory.
        do {
            let resumeDir = root.appendingPathComponent("profile/updates/download-resume", isDirectory: true)
            try CageUpdateFiles.privateDirectory(resumeDir)
            let resumeArchive = resumeDir.appendingPathComponent("LadyBox.dmg")
            let archiveBytes = Data("resumable-dmg-payload".utf8)
            try archiveBytes.write(to: resumeArchive)

            var cancelStates: [[String: Any]] = []
            let cancelUpdater = CageAppUpdater(
                bundleURL: old,
                onChange: { cancelStates.append($0) },
                quit: {},
                reconnect: {}
            )
            let entered = DispatchSemaphore(value: 0)
            var capturedStagingDir: URL?
            cancelUpdater.verifyArchiveForTesting = { _, _, _, directory, validation in
                capturedStagingDir = directory
                let partial = directory.appendingPathComponent("partial.tmp")
                try Data("staging-content".utf8).write(to: partial)
                entered.signal()
                while true {
                    try validation.checkCancellation()
                    Thread.sleep(forTimeInterval: 0.01)
                }
            }
            cancelUpdater.triggerVerifyDownloadForTesting([
                "archivePath": resumeArchive.path,
                "sha256": String(repeating: "a", count: 64),
                "latestVersion": "9.9.9",
            ])
            try expect(entered.wait(timeout: .now() + 5) == .success, "verification task entered staging hook")
            try expect(capturedStagingDir != nil && FileManager.default.fileExists(atPath: capturedStagingDir!.path), "staging directory exists during verification")
            _ = cancelUpdater.handle("cancel")
            let cleanDeadline = Date().addingTimeInterval(5)
            while (capturedStagingDir.map { FileManager.default.fileExists(atPath: $0.path) } ?? false) && Date() < cleanDeadline {
                _ = RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
            }
            _ = RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.1))
            try expect(capturedStagingDir.map { !FileManager.default.fileExists(atPath: $0.path) } ?? false, "cancelled verification removed verified-* staging directory")
            try expect(cancelStates.contains { ($0["phase"] as? String) == "verifying" }, "cancelled verification entered verifying phase")
            try expect(FileManager.default.fileExists(atPath: resumeArchive.path), "cancelled verification preserved download-resume archive")
            let preservedBytes = try Data(contentsOf: resumeArchive)
            try expect(preservedBytes == archiveBytes, "preserved download-resume archive contents remained intact")

            // Genuine verification failure (non-cancellation) removes both staging and corrupt download directory.
            let corruptDir = root.appendingPathComponent("profile/updates/download-corrupt", isDirectory: true)
            try CageUpdateFiles.privateDirectory(corruptDir)
            let corruptArchive = corruptDir.appendingPathComponent("LadyBox.dmg")
            try Data("tampered-dmg".utf8).write(to: corruptArchive)

            var failureState: [String: Any] = [:]
            let failUpdater = CageAppUpdater(
                bundleURL: old,
                onChange: { failureState = $0 },
                quit: {},
                reconnect: {}
            )
            var failedStagingDir: URL?
            failUpdater.verifyArchiveForTesting = { _, _, _, directory, _ in
                failedStagingDir = directory
                try Data("staging-bad".utf8).write(to: directory.appendingPathComponent("partial.tmp"))
                throw CageUpdateError("安装包下载后发生变化，请重新下载")
            }
            failUpdater.triggerVerifyDownloadForTesting([
                "archivePath": corruptArchive.path,
                "sha256": String(repeating: "b", count: 64),
                "latestVersion": "9.9.9",
            ])
            let failDeadline = Date().addingTimeInterval(5)
            while (failureState["phase"] as? String) != "failed" && Date() < failDeadline {
                _ = RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
            }
            try expect((failureState["phase"] as? String) == "failed", "corrupt verification entered failed phase")
            try expect(failedStagingDir.map { !FileManager.default.fileExists(atPath: $0.path) } ?? false, "failed verification removed staging directory")
            try expect(!FileManager.default.fileExists(atPath: corruptDir.path), "failed verification removed untrusted download directory")
            print("PASS: verification cancellation preserves download-resume archive while cleaning staging; genuine failure cleans both")
        }

        // Stale last-result.json failures with version <= current app version are ignored.
        do {
            let verApp = root.appendingPathComponent("versioned.app")
            try CageUpdateFiles.privateDirectory(verApp.appendingPathComponent("Contents"))
            let plistXML = """
            <?xml version="1.0" encoding="UTF-8"?>
            <plist version="1.0"><dict>
              <key>CFBundleIdentifier</key><string>io.github.realchendahuang.ladybox</string>
              <key>CageVersion</key><string>0.1.9</string>
            </dict></plist>
            """
            try Data(plistXML.utf8).write(to: verApp.appendingPathComponent("Contents/Info.plist"))
            let lastResURL = root.appendingPathComponent("profile/updates/last-result.json")
            try CageUpdateFiles.privateDirectory(lastResURL.deletingLastPathComponent())

            try Data("{\"success\":false,\"version\":\"0.1.8\",\"message\":\"old fail\"}".utf8).write(to: lastResURL)
            let updOld = CageAppUpdater(bundleURL: verApp, onChange: { _ in }, quit: {}, reconnect: {})
            try expect(updOld.currentState["phase"] as? String == "idle", "older failed version ignored on startup")

            try Data("{\"success\":false,\"version\":\"0.1.9\",\"message\":\"same fail\"}".utf8).write(to: lastResURL)
            let updSame = CageAppUpdater(bundleURL: verApp, onChange: { _ in }, quit: {}, reconnect: {})
            try expect(updSame.currentState["phase"] as? String == "idle", "equal failed version ignored on startup")

            try Data("{\"success\":false,\"version\":\"0.2.0\",\"message\":\"newer fail\"}".utf8).write(to: lastResURL)
            let updNewer = CageAppUpdater(bundleURL: verApp, onChange: { _ in }, quit: {}, reconnect: {})
            try expect(updNewer.currentState["phase"] as? String == "failed", "newer failed version preserved on startup")
            try? FileManager.default.removeItem(at: lastResURL)
        }

        // Manual check while prepared exists: same version retains ready; newer/current clears prepared and resets prerelease.
        do {
            let prepBundle = root.appendingPathComponent("prep-manual-check.app")
            let prepResources = prepBundle.appendingPathComponent("Contents/Resources")
            try CageUpdateFiles.privateDirectory(prepResources)
            let modeFile = root.appendingPathComponent("prep-check-mode")
            let probeScript = """
            #!/bin/sh
            mode="$(cat '\(modeFile.path)')"
            if [ "$mode" = "same" ]; then
              printf '%s\\n' '{"phase":"available","channel":"prerelease","latestVersion":"0.2.0-rc.1","prerelease":true,"message":"发现测试版"}'
            elif [ "$mode" = "newer" ]; then
              printf '%s\\n' '{"phase":"available","channel":"prerelease","latestVersion":"0.2.0","message":"发现正式版"}'
            else
              printf '%s\\n' '{"phase":"current","channel":"stable","message":"已是最新"}'
            fi
            exit 0
            """
            let prepCage = prepResources.appendingPathComponent("cage")
            try Data(probeScript.utf8).write(to: prepCage)
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: prepCage.path)

            var lastState: [String: Any] = [:]
            let prepUpdater = CageAppUpdater(bundleURL: prepBundle, onChange: { lastState = $0 }, quit: {}, reconnect: {})
            let staged1 = root.appendingPathComponent("profile/updates/verified-manual-1", isDirectory: true)
            let cand1 = staged1.appendingPathComponent("LadyBox.app", isDirectory: true)
            try CageUpdateFiles.privateDirectory(cand1)
            prepUpdater.setPreparedForTesting(directory: staged1, app: cand1, version: "0.2.0-rc.1", team: "TESTTEAM01", phase: "ready", message: "就绪")

            // 1. Same version keeps prepared and stays ready
            try Data("same".utf8).write(to: modeFile)
            _ = prepUpdater.handle("check", manual: true)
            let dlSame = Date().addingTimeInterval(5)
            while (lastState["phase"] as? String != "ready" || prepUpdater.hasActiveWorkerForTesting) && Date() < dlSame {
                _ = RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
            }
            try expect(prepUpdater.hasPreparedUpdate, "same-version manual check retains prepared")
            try expect(lastState["prerelease"] as? Bool == true, "same-version check retains prerelease flag")

            // 2. Newer stable version (omitting prerelease) clears prepared and resets prerelease to false
            try Data("newer".utf8).write(to: modeFile)
            _ = prepUpdater.handle("check", manual: true)
            let dlNewer = Date().addingTimeInterval(5)
            while (lastState["phase"] as? String != "available" || prepUpdater.hasActiveWorkerForTesting) && Date() < dlNewer {
                _ = RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
            }
            try expect(!prepUpdater.hasPreparedUpdate, "newer-version manual check clears prepared")
            try expect(lastState["latestVersion"] as? String == "0.2.0", "newer version surfaced")
            try expect(lastState["prerelease"] as? Bool == false, "omitted prerelease normalized to false")

            // 3. Re-seed prepared and switch to current -> clears prepared
            let staged2 = root.appendingPathComponent("profile/updates/verified-manual-2", isDirectory: true)
            let cand2 = staged2.appendingPathComponent("LadyBox.app", isDirectory: true)
            try CageUpdateFiles.privateDirectory(cand2)
            prepUpdater.setPreparedForTesting(directory: staged2, app: cand2, version: "0.2.1-rc.1", team: "TESTTEAM01", phase: "ready", message: "就绪")
            try Data("current".utf8).write(to: modeFile)
            _ = prepUpdater.handle("check", manual: true)
            let dlCur = Date().addingTimeInterval(5)
            while (lastState["phase"] as? String != "current" || prepUpdater.hasActiveWorkerForTesting) && Date() < dlCur {
                _ = RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
            }
            try expect(!prepUpdater.hasPreparedUpdate, "current manual check clears prepared")
            try expect(lastState["latestVersion"] == nil && lastState["prerelease"] == nil, "current state clears candidate fields")
            print("PASS: manual check with prepared update retains matching version and clears stale prepared/prerelease")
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

using System.Diagnostics;
using System.Globalization;
using System.Reflection;
using System.Security.Cryptography;
using System.Text.Json;

namespace Cage.Windows;

internal sealed class AppUpdater : IDisposable
{
    public static string Version => typeof(AppUpdater).Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion ?? "development";
    public static string Root => Path.Combine(Backend.Root, "updates");
    private readonly object sync = new();
    private readonly Action<Dictionary<string, object?>> changed;
    private readonly Action quit, reconnect;
    private readonly Func<string, string, bool>? confirmStop;
    private readonly Dictionary<string, object?> state = new() { ["phase"] = "idle", ["currentVersion"] = Version, ["message"] = "" };
    private CancellationTokenSource? cancellation;
    private InstallPlan? prepared;
    private bool active;
    private bool disposed;
    private bool committed;
    private bool awaitingStopConfirmation;
    private bool promptingStopConfirmation;

    public AppUpdater(
        Action<Dictionary<string, object?>> changed,
        Action quit,
        Action reconnect,
        Func<string, string, bool>? confirmStop = null)
    {
        this.changed = changed;
        this.quit = quit;
        this.reconnect = reconnect;
        this.confirmStop = confirmStop;
        try
        {
            var result = Path.Combine(Root, "last-result.json");
            if (File.Exists(result) && new FileInfo(result).Length <= 16384)
            {
                var value = JsonDocument.Parse(File.ReadAllText(result)).RootElement;
                state["message"] = value.Text("message");
                if (value.TryGetProperty("success", out var success) && !success.GetBoolean())
                {
                    state["phase"] = "failed";
                    state["retryable"] = true;
                }
            }
        }
        catch (Exception e) when (e is IOException or JsonException or UnauthorizedAccessException) { }
    }

    private Dictionary<string, object?> SnapshotLocked() => new(state);

    private void ClearMissingPrepared()
    {
        InstallPlan? plan;
        lock (sync) plan = prepared;
        if (plan == null || File.Exists(plan.Archive)) return;
        lock (sync)
        {
            if (ReferenceEquals(prepared, plan))
            {
                prepared = null;
                awaitingStopConfirmation = false;
                state.Remove("stopConfirmationRequired");
            }
        }
    }

    private CancellationTokenSource? AcquireCancellation(TimeSpan timeout)
    {
        lock (sync)
        {
            if (disposed) return null;
            var cts = new CancellationTokenSource(timeout);
            cancellation = cts;
            return cts;
        }
    }

    private void ResetTimeout(CancellationTokenSource cts, TimeSpan timeout)
    {
        lock (sync)
        {
            if (ReferenceEquals(cancellation, cts) && !disposed)
            {
                try { cts.CancelAfter(timeout); }
                catch (ObjectDisposedException) { }
            }
        }
    }

    private void ReleaseCancellation(CancellationTokenSource? cts, bool releaseActive)
    {
        lock (sync)
        {
            if (cts != null)
            {
                if (ReferenceEquals(cancellation, cts)) cancellation = null;
                cts.Dispose();
            }
            if (releaseActive) active = false;
        }
    }

    public Dictionary<string, object?> Handle(string operation)
    {
        if (Backend.ClientOnly)
        {
            bool notify;
            Dictionary<string, object?> manualSnapshot;
            lock (sync)
            {
                notify = state.GetValueOrDefault("phase") as string != "manual" || operation != "status";
                if (notify)
                {
                    state["phase"] = "manual";
                    state["message"] = "轻量客户端使用独立安装包更新；连接配置会保留，云端任务不受影响。";
                    state["retryable"] = false;
                    state["retryAt"] = "";
                    state.Remove("stopConfirmationRequired");
                }
                manualSnapshot = SnapshotLocked();
            }
            if (notify) changed(manualSnapshot);
            return manualSnapshot;
        }

        if (operation is "check" or "install")
        {
            ClearMissingPrepared();
        }

        var shouldRunCheck = false;
        var shouldRunDownload = false;
        var shouldInstall = false;
        var allowStopForInstall = false;
        var notifyCancel = false;
        Dictionary<string, object?> result;

        lock (sync)
        {
            if (operation is "check" or "install" &&
                DateTimeOffset.TryParse(state.GetValueOrDefault("retryAt") as string, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var retryAt) &&
                retryAt > DateTimeOffset.UtcNow)
            {
                return SnapshotLocked();
            }

            switch (operation)
            {
                case "status":
                    break;
                case "check":
                    if (!active && !disposed && !promptingStopConfirmation && prepared == null)
                    {
                        active = true;
                        shouldRunCheck = true;
                    }
                    break;
                case "install":
                    if (!active && !disposed && !promptingStopConfirmation)
                    {
                        active = true;
                        if (prepared != null)
                        {
                            shouldInstall = true;
                            allowStopForInstall = awaitingStopConfirmation;
                            awaitingStopConfirmation = false;
                            state.Remove("stopConfirmationRequired");
                        }
                        else
                        {
                            shouldRunDownload = true;
                        }
                    }
                    break;
                case "cancel":
                    if (!committed && !promptingStopConfirmation && state.GetValueOrDefault("phase") as string != "installing")
                    {
                        if (cancellation != null)
                        {
                            try { cancellation.Cancel(); }
                            catch (ObjectDisposedException) { }
                        }
                        else if (awaitingStopConfirmation)
                        {
                            awaitingStopConfirmation = false;
                            state["phase"] = prepared != null ? "ready" : "idle";
                            state["message"] = prepared != null ? "更新已准备就绪，可随时继续安装" : "更新已取消，可稍后重试";
                            state["retryable"] = true;
                            state.Remove("stopConfirmationRequired");
                            notifyCancel = true;
                        }
                    }
                    break;
                default:
                    throw new InvalidDataException("更新操作无效");
            }
            result = SnapshotLocked();
        }

        if (notifyCancel) changed(result);
        if (shouldRunCheck)
        {
            _ = Run(true);
            lock (sync) return SnapshotLocked();
        }
        if (shouldRunDownload)
        {
            _ = Run(false);
            lock (sync) return SnapshotLocked();
        }
        if (shouldInstall)
        {
            _ = Install(allowStopForInstall);
            lock (sync) return SnapshotLocked();
        }
        return result;
    }

    private void Change(string phase, string message, bool retryable = false, string retryAt = "", bool? stopConfirmationRequired = null)
    {
        Dictionary<string, object?> snapshot;
        lock (sync)
        {
            state["phase"] = phase;
            state["message"] = message;
            state["retryable"] = retryable;
            state["retryAt"] = retryAt;
            if (stopConfirmationRequired.HasValue)
            {
                if (stopConfirmationRequired.Value) state["stopConfirmationRequired"] = true;
                else state.Remove("stopConfirmationRequired");
            }
            snapshot = SnapshotLocked();
        }
        changed(snapshot);
    }

    public void MarkReady()
    {
        if (!Guid.TryParse(Environment.GetEnvironmentVariable("CAGE_UPDATE_CONFIRMATION"), out var token)) return;
        Directory.CreateDirectory(Root); UpdatePolicy.PlainPath(Root);
        File.WriteAllText(Path.Combine(Root, "launch-" + token + ".json"), JsonSerializer.Serialize(new { version = Version }));
        Change("current", "LadyBox 已更新至 " + Version, stopConfirmationRequired: false);
        Environment.SetEnvironmentVariable("CAGE_UPDATE_CONFIRMATION", null);
    }

    private async Task Run(bool checkOnly)
    {
        // The backend reports progress at least once per retry. Bound its silence
        // rather than the transfer, so a slow connection can still finish.
        var silence = TimeSpan.FromMinutes(10);
        var cts = AcquireCancellation(silence);
        if (cts == null)
        {
            ReleaseCancellation(null, releaseActive: true);
            return;
        }
        var token = cts.Token;
        Change("checking", "正在检查更新，优先使用主机网络", stopConfirmationRequired: false);
        string? archive = null;
        string retryAt = "";
        var canceled = false;
        var proceedToInstall = false;
        using var process = new Process { StartInfo = Backend.StartInfo(Backend.Executable, "app-update", checkOnly ? "check" : "download") };
        var started = false;
        try
        {
            if (!process.Start()) throw new IOException("无法启动更新检查");
            started = true;
            using var abort = token.Register(() => { try { if (!process.HasExited) process.Kill(); } catch (InvalidOperationException) { } });
            var errors = Backend.Drain(process.StandardError, token);
            JsonElement last = default;
            while (await process.StandardOutput.ReadLineAsync(token) is { } line)
            {
                if (line.Length > 65536) throw new IOException("更新响应超过允许大小");
                ResetTimeout(cts, silence);
                last = JsonDocument.Parse(line).RootElement.Clone();
                retryAt = last.Text("retryAt");
                Dictionary<string, object?> snapshot;
                lock (sync)
                {
                    foreach (var property in last.EnumerateObject())
                        if (property.Name is not ("archivePath" or "sha256"))
                            state[property.Name] = property.Value.ValueKind switch
                            {
                                JsonValueKind.String => property.Value.GetString(),
                                JsonValueKind.True => true,
                                JsonValueKind.False => false,
                                JsonValueKind.Number => property.Value.GetInt64(),
                                _ => property.Value.Clone(),
                            };
                    snapshot = SnapshotLocked();
                }
                changed(snapshot);
            }
            await process.WaitForExitAsync(token); await errors;
            if (process.ExitCode != 0) throw new IOException(last.ValueKind == JsonValueKind.Object && last.Text("message") is { Length: > 0 } error ? error : "更新请求未完成");
            if (checkOnly || last.Text("phase") != "downloaded") return;
            archive = UpdatePolicy.DownloadPath(last.Text("archivePath"), Root);
            var version = last.Text("latestVersion"); var digest = last.Text("sha256");
            if (!UpdatePolicy.IsNewer(version, Version)) throw new IOException("安装包版本无效或不高于当前版本");
            ResetTimeout(cts, TimeSpan.FromMinutes(25));
            Change("verifying", "正在验证 Windows 签名和安装包内容", stopConfirmationRequired: false);
            var publisher = await Task.Run(() => Authenticode.Publisher(Environment.ProcessPath!), token);
            await Task.Run(() => UpdateInstaller.VerifyArchive(archive, digest, version, publisher), token);
            token.ThrowIfCancellationRequested();
            var plan = new InstallPlan(archive, digest, version, publisher,
                AppContext.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar), Environment.ProcessId,
                Process.GetCurrentProcess().StartTime.ToUniversalTime().Ticks, Guid.NewGuid().ToString());
            lock (sync)
            {
                prepared = plan;
                awaitingStopConfirmation = false;
            }
            archive = null;
            proceedToInstall = true;
            Change("ready", "更新已下载并验证，可安装重启", true, stopConfirmationRequired: false);
        }
        catch (OperationCanceledException)
        {
            canceled = true;
            Change("failed", "更新已暂停，可稍后重试", true, stopConfirmationRequired: false);
        }
        catch (Exception error)
        {
            Change("failed", error.Message, true, retryAt, stopConfirmationRequired: false);
        }
        finally
        {
            if (started)
            {
                try { if (!process.HasExited) process.Kill(); }
                catch (InvalidOperationException) { }
            }
            // Preserve the resumed download archive when verification is canceled so
            // retries do not discard a completed download and start from zero.
            var preserveArchive = canceled || token.IsCancellationRequested;
            if (archive != null && !preserveArchive)
            {
                try { Directory.Delete(Path.GetDirectoryName(archive)!, true); }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
            }
            ReleaseCancellation(cts, releaseActive: !proceedToInstall);
        }
        if (proceedToInstall) await Install(allowStop: false);
    }

    private async Task Install(bool allowStop)
    {
        InstallPlan? plan;
        lock (sync) plan = prepared;
        if (plan == null || !File.Exists(plan.Archive))
        {
            var recheck = false;
            lock (sync)
            {
                if (ReferenceEquals(prepared, plan))
                {
                    prepared = null;
                    awaitingStopConfirmation = false;
                    state.Remove("stopConfirmationRequired");
                }
                if (!disposed) recheck = true;
                else active = false;
            }
            if (recheck) await Run(true);
            return;
        }

        var cts = AcquireCancellation(TimeSpan.FromMinutes(5));
        if (cts == null)
        {
            ReleaseCancellation(null, releaseActive: true);
            return;
        }
        var token = cts.Token;
        Process? helper = null;
        var helperPath = Path.Combine(Root, "helper-" + Guid.NewGuid() + ".exe");
        var isCommitted = false;
        Change("installing", "正在准备安装更新", stopConfirmationRequired: false);
        try
        {
            // Validate the destination before stopping a running environment.
            UpdatePolicy.PlainPath(plan.Target);
            Directory.CreateDirectory(Root); UpdatePolicy.PlainPath(Root);
            File.Copy(Environment.ProcessPath!, helperPath);
            await Task.Run(() => Authenticode.SamePublisher(helperPath, plan.Publisher), token);
            var start = Backend.StartInfo(helperPath, "--install-update");
            // A live process's working directory cannot be renamed on Windows.
            // The helper outlives this App and must not retain its install path.
            start.WorkingDirectory = Root;
            start.RedirectStandardInput = true;
            helper = new Process { StartInfo = start };
            if (!helper.Start()) throw new IOException("无法启动安全安装程序");
            await helper.StandardInput.WriteLineAsync(JsonSerializer.Serialize(plan));
            await helper.StandardInput.FlushAsync(token);
            var ready = await helper.StandardOutput.ReadLineAsync(token);
            if (ready != "READY") throw new IOException("安装程序准备失败，原应用已保留");
            var prepareArgs = allowStop ? new[] { "prepare-update", "--json", "--stop" } : new[] { "prepare-update", "--json" };
            var (exit, data) = await Backend.Json(prepareArgs, token);
            if (!allowStop && data.Text("status") == "stop_required")
            {
                var detail = data.Text("message") is { Length: > 0 } text
                    ? text
                    : "当前隔离环境正在运行，完成安装前需要先停止环境并重启应用。";
                if (confirmStop != null)
                {
                    lock (sync) promptingStopConfirmation = true;
                    ResetTimeout(cts, TimeSpan.FromMinutes(30));
                    Change("ready", "新版本已验证就绪，等待确认停止隔离环境", retryable: true, stopConfirmationRequired: true);
                    bool confirmed;
                    try
                    {
                        confirmed = confirmStop(plan.Version, detail);
                    }
                    finally
                    {
                        lock (sync) promptingStopConfirmation = false;
                    }
                    token.ThrowIfCancellationRequested();
                    if (!confirmed)
                    {
                        Change("ready", "更新已准备就绪，可随时继续安装", retryable: true, stopConfirmationRequired: false);
                        return;
                    }
                    ResetTimeout(cts, TimeSpan.FromMinutes(5));
                    Change("installing", "正在停止环境，准备安装", stopConfirmationRequired: false);
                    (exit, data) = await Backend.Json(["prepare-update", "--json", "--stop"], token);
                }
                else
                {
                    lock (sync)
                    {
                        if (ReferenceEquals(prepared, plan)) awaitingStopConfirmation = true;
                    }
                    var prompt = detail.TrimEnd('。', '.', ' ') + "。请先保存未保存的工作，再次点击更新按钮以停止环境并安装重启。";
                    Change("ready", prompt, retryable: true, stopConfirmationRequired: true);
                    return;
                }
            }
            if (exit != 0 || data.Text("status") != "prepared") throw new IOException(data.Text("message") is { Length: > 0 } detail ? detail : "环境未能安全停止");
            if (helper.HasExited) throw new IOException("安装程序已退出，原应用已保留");
            await helper.StandardInput.WriteLineAsync("COMMIT"); await helper.StandardInput.FlushAsync(token);
            helper.StandardInput.Close();
            lock (sync) committed = true;
            isCommitted = true;
            Change("installing", "正在安装并重启 LadyBox", stopConfirmationRequired: false);
            quit();
        }
        catch (Exception error)
        {
            lock (sync)
            {
                if (ReferenceEquals(prepared, plan))
                {
                    prepared = null;
                    awaitingStopConfirmation = false;
                }
            }
            Change("failed", error is OperationCanceledException ? "安装准备超时，原应用已保留" : error.Message, true, stopConfirmationRequired: false);
            reconnect();
        }
        finally
        {
            if (!isCommitted && helper != null)
            {
                try { helper.StandardInput.Close(); }
                catch (Exception e) when (e is ObjectDisposedException or IOException) { }
                try { await helper.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5)); }
                catch (TimeoutException)
                {
                    try { if (!helper.HasExited) helper.Kill(); }
                    catch (InvalidOperationException) { }
                }
            }
            helper?.Dispose();
            if (!isCommitted)
            {
                try { File.Delete(helperPath); }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
            }
            ReleaseCancellation(cts, releaseActive: true);
        }
    }

    public void Dispose()
    {
        lock (sync)
        {
            disposed = true;
            if (!committed && cancellation != null)
            {
                try { cancellation.Cancel(); }
                catch (ObjectDisposedException) { }
            }
        }
    }
}

internal sealed record InstallPlan(string Archive, string Digest, string Version, string Publisher,
    string Target, int ParentPid, long ParentStartTicks, string Confirmation);

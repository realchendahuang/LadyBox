import { app } from "electron";

/**
 * Lightweight app update state controller compatible with `appUpdate` native bridge actions.
 * Preserves the exact state machine schema consumed by ui/src/ and CageUpdateInstaller.
 */
export class AppUpdateController {
  constructor({ onChange = () => {} } = {}) {
    this.onChange = onChange;
    this.awaitingInitialWorkbench = true;
    this.hasPreparedUpdate = false;
    this.isBusy = false;
    this.currentState = {
      phase: "idle",
      currentVersion: app?.getVersion?.() || "dev",
      latestVersion: "",
      message: "",
      receivedBytes: 0,
      totalBytes: 0,
    };
  }

  markLaunchReady() {
    this.awaitingInitialWorkbench = false;
  }

  handle(operation) {
    switch (operation) {
      case "status":
        return { ...this.currentState };
      case "check":
        this.currentState = {
          ...this.currentState,
          phase: "current",
          message: `当前运行版本为 ${this.currentState.currentVersion}。如需升级，请前往 GitHub Releases 下载最新 .dmg 安装包（应用内自动更新将在后续版本接入）。`,
        };
        this.onChange({ ...this.currentState });
        return { ...this.currentState };
      case "cancel":
        this.isBusy = false;
        this.currentState = {
          ...this.currentState,
          phase: "idle",
          message: "",
        };
        this.onChange({ ...this.currentState });
        return { ...this.currentState };
      case "install":
        this.currentState = {
          ...this.currentState,
          phase: "current",
          message: "当前版本请通过 GitHub Releases 下载最新 .dmg 安装包升级（个人数据与虚拟磁盘会完整保留）。",
        };
        this.onChange({ ...this.currentState });
        return { ...this.currentState };
      default:
        return { ...this.currentState };
    }
  }

  cancelForTermination() {
    this.isBusy = false;
  }
}

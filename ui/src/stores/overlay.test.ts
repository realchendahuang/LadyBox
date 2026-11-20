import { beforeEach, describe, expect, it } from "vitest";
import { useOverlayStore } from "./overlay";

describe("overlay store", () => {
  beforeEach(() => {
    useOverlayStore.getState().reset();
  });

  it("resolves confirmation dialogs with sync or async submit handling", async () => {
    const store = useOverlayStore.getState();

    const simplePromise = store.confirm({
      title: "退出",
      body: "确认退出？",
      confirm: "退出",
      secondary: "保留",
    });
    expect(useOverlayStore.getState().dialog?.title).toBe("退出");
    await store.finishDialog("secondary");
    await expect(simplePromise).resolves.toBe("secondary");
    expect(useOverlayStore.getState().dialog).toBeNull();

    let shouldFail = true;
    const asyncPromise = store.confirm({
      title: "归档",
      body: "归档会话？",
      confirm: "归档",
      submit: async () => {
        if (shouldFail) throw new Error("网络异常");
      },
    });

    await store.finishDialog(true);
    expect(useOverlayStore.getState().dialog?.pending).toBe(false);
    expect(useOverlayStore.getState().dialog?.error).toBe("网络异常");

    shouldFail = false;
    await store.finishDialog(true);
    await expect(asyncPromise).resolves.toBe(true);
    expect(useOverlayStore.getState().dialog).toBeNull();
  });

  it("manages toast, projectDialog, rename, transfer, and terminal menu toggle", () => {
    const store = useOverlayStore.getState();
    store.notify("已保存");
    expect(useOverlayStore.getState().toast).toBe("已保存");
    store.clearToast();
    expect(useOverlayStore.getState().toast).toBe("");

    store.openProjectDialog("/repo");
    expect(useOverlayStore.getState().projectDialog).toEqual({ path: "/repo" });
    store.closeProjectDialog();
    expect(useOverlayStore.getState().projectDialog).toBeNull();

    store.openRename({ id: "t1", title: "Old" });
    store.updateRenameTitle("New");
    expect(useOverlayStore.getState().rename).toEqual({ id: "t1", title: "New" });
    store.closeRename();
    expect(useOverlayStore.getState().rename).toBeNull();

    const anchor = document.createElement("button");
    store.toggleTerminalChoice("/repo", anchor);
    expect(useOverlayStore.getState().terminalChoice).toEqual({ path: "/repo", anchor });
    store.toggleTerminalChoice("/repo", anchor);
    expect(useOverlayStore.getState().terminalChoice).toBeNull();
  });
});

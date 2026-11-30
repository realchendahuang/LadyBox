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

  it("manages toast, projectDialog, and transfer state", () => {
    const store = useOverlayStore.getState();
    store.notify("已保存");
    expect(useOverlayStore.getState().toast).toBe("已保存");
    store.clearToast();
    expect(useOverlayStore.getState().toast).toBe("");

    store.openProjectDialog("/repo");
    expect(useOverlayStore.getState().projectDialog).toEqual({ path: "/repo" });
    store.closeProjectDialog();
    expect(useOverlayStore.getState().projectDialog).toBeNull();

    store.openTransfer({ text: "hello", message: "copy" });
    store.updateTransferText("world");
    expect(useOverlayStore.getState().transfer).toEqual({ text: "world", message: "copy" });
    store.closeTransfer();
    expect(useOverlayStore.getState().transfer).toBeNull();
  });

  it("preserves danger flag on confirm dialog state", async () => {
    const store = useOverlayStore.getState();
    const promise = store.confirm({
      title: "删除快照",
      body: "删除后无法恢复。",
      confirm: "永久删除",
      danger: true,
    });
    expect(useOverlayStore.getState().dialog?.danger).toBe(true);
    await store.finishDialog(false);
    await expect(promise).resolves.toBe(false);
  });

  it("resolves superseded confirm promises with false on concurrent confirm() and reset()", async () => {
    const store = useOverlayStore.getState();

    const first = store.confirm({
      title: "第一个弹窗",
      body: "内容 1",
      confirm: "确定",
    });
    const second = store.confirm({
      title: "第二个弹窗",
      body: "内容 2",
      confirm: "确定",
    });

    await expect(first).resolves.toBe(false);
    expect(useOverlayStore.getState().dialog?.title).toBe("第二个弹窗");

    store.reset();
    await expect(second).resolves.toBe(false);
    expect(useOverlayStore.getState().dialog).toBeNull();
  });

  it("does not clear a newer confirm dialog when an older async submit finishes", async () => {
    const store = useOverlayStore.getState();
    let releaseSubmit!: () => void;
    const first = store.confirm({
      title: "慢提交弹窗",
      body: "正在提交",
      confirm: "确定",
      submit: () =>
        new Promise<void>((resolve) => {
          releaseSubmit = resolve;
        }),
    });

    const finishing = store.finishDialog(true);
    const second = store.confirm({
      title: "新弹窗",
      body: "覆盖旧弹窗",
      confirm: "确认",
    });
    await expect(first).resolves.toBe(false);

    releaseSubmit();
    await finishing;
    expect(useOverlayStore.getState().dialog?.title).toBe("新弹窗");

    await store.finishDialog(true);
    await expect(second).resolves.toBe(true);
  });
});

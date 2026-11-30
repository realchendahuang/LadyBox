import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppQueryClient } from "./api/query-client";
import { BrowserUploads } from "./browser-uploads";

const mockApi = vi.fn();
const mockNative = vi.fn();
const mockUploadFile = vi.fn();
let mockNativeFlag = false;

vi.mock("./api", () => ({
  api: (...args: unknown[]) => mockApi(...args),
  native: (...args: unknown[]) => mockNative(...args),
  nativeAvailable: () => mockNativeFlag,
  uploadFile: (...args: unknown[]) => mockUploadFile(...args),
}));

describe("BrowserUploads", () => {
  afterEach(() => {
    mockApi.mockReset();
    mockNative.mockReset();
    mockUploadFile.mockReset();
    mockNativeFlag = false;
  });

  it("closes the modal and resets progress after a web upload finishes", async () => {
    mockUploadFile.mockResolvedValue({});
    mockApi.mockResolvedValue({ ok: true });
    const onStatus = vi.fn();

    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <BrowserUploads
          requests={[{ id: "up-1", target: "browser", kind: "chooser" }]}
          onStatus={onStatus}
        />
      </QueryClientProvider>,
    );

    const input = screen.getByLabelText("选择本机文件") as HTMLInputElement;
    const file = new File(["hello"], "notes.txt", { type: "text/plain" });
    fireEvent.change(input, { target: { files: [file] } });

    await waitFor(() => {
      expect(mockApi).toHaveBeenCalledWith("/browser/upload-finish", { id: "up-1" });
    });
    expect(onStatus).toHaveBeenCalledWith("所选文件已交给应用，请在应用中确认上传结果");
    expect(screen.queryByRole("dialog", { name: "上传本机文件" })).not.toBeInTheDocument();
  });

  it("aborts native choose() safely if cancelled while file picker is open", async () => {
    mockNativeFlag = true;
    let resolvePicker!: (value: { canceled?: boolean; fileSelection?: string }) => void;
    mockNative.mockImplementation((action: string) => {
      if (action === "chooseUploadFiles") {
        return new Promise((resolve) => {
          resolvePicker = resolve;
        });
      }
      return Promise.resolve({});
    });
    mockApi.mockResolvedValue({});
    const onStatus = vi.fn();

    render(
      <QueryClientProvider client={createAppQueryClient()}>
        <BrowserUploads
          requests={[{ id: "up-2", target: "browser", kind: "chooser" }]}
          onStatus={onStatus}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "选择本机文件" }));
    fireEvent.click(screen.getByRole("button", { name: "取消上传" }));

    await act(async () => {
      resolvePicker({ fileSelection: "token-1" });
      await Promise.resolve();
    });

    expect(mockNative).toHaveBeenCalledTimes(1);
    expect(mockNative).toHaveBeenCalledWith("chooseUploadFiles", { multiple: undefined });
    expect(mockApi).not.toHaveBeenCalledWith("/browser/upload-finish", expect.anything());
    expect(onStatus).not.toHaveBeenCalled();
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { api, native, uploadFile } from "./api";
import { sendFiles, shellFilePaths } from "./file-transfer";

vi.mock("./api", () => ({
  api: vi.fn(),
  uploadFile: vi.fn(),
  native: vi.fn(),
}));

function makeFile(name: string, size: number): File {
  const file = new File(["x"], name);
  Object.defineProperty(file, "size", { value: size });
  return file;
}

describe("file-transfer", () => {
  const mockedApi = vi.mocked(api);
  const mockedUploadFile = vi.mocked(uploadFile);
  const mockedNative = vi.mocked(native);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("video and document files remain one ordered batch and bypass image conversion", async () => {
    const calls: Array<[string, unknown]> = [];
    mockedApi.mockImplementation(async (path, body) => {
      calls.push([path, body]);
      return { id: "upload-id" };
    });
    mockedUploadFile.mockImplementation(async (path, file) => {
      calls.push([path, file]);
      const name = (file as File).name;
      return { ok: true, path: `/home/cage/attachments/${name}` };
    });

    const files = [makeFile("原视频.mp4", 8 << 20), makeFile("中文.txt", 13)];
    const result = await sendFiles(
      { files, kind: "drop", x: 0.2, y: 0.8 },
      "browser",
      "original-tab",
    );
    expect((calls[0]?.[1] as { id?: string })?.id).toBe("original-tab");
    expect(calls[1]?.[1]).toBe(files[0]);
    expect(calls[2]?.[1]).toBe(files[1]);
    expect(calls.at(-1)?.[0]).toBe("/input/files/finish");
    expect(result.paths.length).toBe(2);
  });

  it("a failed file or switched target cancels a batch without delivering partial attachments", async () => {
    for (const options of [{ fail: "second.mp4" }, { switchAfterUpload: true }]) {
      const calls: Array<[string, unknown]> = [];
      let active = true;
      mockedApi.mockImplementation(async (path, body) => {
        calls.push([path, body]);
        return { id: "upload-id" };
      });
      mockedUploadFile.mockImplementation(async (path, file) => {
        calls.push([path, file]);
        const name = (file as File).name;
        if (options.fail === name) throw new Error("connection lost");
        if (options.switchAfterUpload) active = false;
        return { ok: true, path: `/home/cage/attachments/${name}` };
      });

      await expect(
        sendFiles(
          { files: [makeFile("first.txt", 1), makeFile("second.mp4", 2)] },
          "browser",
          "tab",
          { valid: () => active },
        ),
      ).rejects.toThrow();

      expect(calls.at(-1)?.[0]).toBe("/input/files/cancel");
      expect(calls.some(([path]) => path === "/input/files/finish")).toBe(false);
    }
  });

  it("native copied files consume an opaque selection handle for the original destination", async () => {
    const calls: Array<[string, unknown]> = [];
    mockedApi.mockImplementation(async (path, body) => {
      calls.push([path, body]);
      return { id: "upload-id" };
    });
    mockedNative.mockImplementation(async (action, body) => {
      calls.push([action, body]);
      return { ok: true, paths: ["/home/cage/attachments/video.mp4"] };
    });

    const result = await sendFiles(
      { fileSelection: "selected-files" },
      "terminal",
      "original-terminal",
    );
    expect(calls[1]?.[0]).toBe("uploadHostFiles");
    expect(calls[1]?.[1]).toMatchObject({
      selection: "selected-files",
      target: "terminal",
      id: "upload-id",
    });
    expect(result.paths[0]).toBe("/home/cage/attachments/video.mp4");
  });

  it("attachment paths preserve apostrophes in both PowerShell and POSIX shells", () => {
    expect(shellFilePaths(["C:\\Users\\Cage\\O'Brien.txt"])).toBe(
      "'C:\\Users\\Cage\\O''Brien.txt' ",
    );
    expect(shellFilePaths(["/home/cage/O'Brien.txt"])).toBe("'/home/cage/O'\\''Brien.txt' ");
  });
});

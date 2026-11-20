import { describe, expect, it } from "vitest";
import { type StopStatusSnapshot, stopAndExit, stopExitState } from "./quit";

describe("quit", () => {
  it("automatic exit waits for its own successful stop and confirmed VM shutdown", () => {
    const status: StopStatusSnapshot & {
      vm_running: boolean;
      job: { id: string; kind: string; running: boolean; error: string };
    } = {
      vm_running: true,
      job: { id: "old-stop", kind: "stop", running: false, error: "" },
    };
    expect(stopExitState(status, null)).toBe("waiting");
    expect(stopExitState(status, "new-stop")).toBe("waiting");
    status.job.id = "new-stop";
    status.job.running = true;
    expect(stopExitState(status, "new-stop")).toBe("waiting");
    status.job.running = false;
    expect(stopExitState(status, "new-stop")).toBe("waiting");
    status.vm_running = false;
    expect(stopExitState(status, "new-stop")).toBe("exit");
    status.job.error = "VM stop failed";
    expect(stopExitState(status, "new-stop")).toBe("failed");
  });

  it("exit completes without the page polling status, and ignores an old stop", async () => {
    let exits = 0;
    let reads = 0;
    const statuses: StopStatusSnapshot[] = [
      { vm_running: false, job: { id: "old", kind: "stop", running: false } },
      { vm_running: true, job: { id: "wanted", kind: "stop", running: true } },
      { vm_running: true, job: { id: "wanted", kind: "stop", running: false } },
      { vm_running: false, job: { id: "wanted", kind: "stop", running: false } },
    ];
    const result = await stopAndExit({
      stop: async () => ({ id: "wanted" }),
      readStatus: async () => {
        reads++;
        const next = statuses.shift();
        if (!next) throw new Error("unexpected status read");
        return next;
      },
      exit: async () => {
        exits++;
      },
      isCancelled: () => false,
      onStatus: () => {},
      delay: async () => {},
    });
    expect(result).toBe(true);
    expect(reads).toBe(4);
    expect(exits).toBe(1);
  });

  it("a failed stop leaves the app open and surfaces the error", async () => {
    await expect(
      stopAndExit({
        stop: async () => ({ id: "wanted" }),
        readStatus: async () => ({
          vm_running: true,
          job: {
            id: "wanted",
            kind: "stop",
            running: false,
            error: "stop failed",
          },
        }),
        exit: () => {
          throw new Error("must remain open");
        },
        isCancelled: () => false,
        onStatus: () => {},
      }),
    ).rejects.toThrow(/stop failed/);
  });

  it("cancelling automatic exit during a status request prevents app termination", async () => {
    let cancelled = false;
    const result = await stopAndExit({
      stop: async () => ({ id: "wanted" }),
      readStatus: async () => {
        cancelled = true;
        return {
          vm_running: false,
          job: { id: "wanted", kind: "stop", running: false },
        };
      },
      exit: () => {
        throw new Error("cancelled exit");
      },
      isCancelled: () => cancelled,
      onStatus: () => {
        throw new Error("cancelled update");
      },
    });
    expect(result).toBe(false);
  });
});

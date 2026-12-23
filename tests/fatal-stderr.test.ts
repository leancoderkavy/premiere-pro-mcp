import { afterEach, describe, expect, it, vi } from "vitest";
import { writeSync } from "node:fs";

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual, writeSync: vi.fn() };
});

const { writeStderrLineSync } = await import("../src/fatal-stderr.js");

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(writeSync).mockReset();
});

describe("writeStderrLineSync", () => {
  it("writes one newline-terminated line to file descriptor 2 synchronously", () => {
    const asyncWrite = vi.spyOn(process.stderr, "write");
    writeStderrLineSync("[premiere-pro-mcp] Fatal error: Error");
    expect(writeSync).toHaveBeenCalledWith(2, "[premiere-pro-mcp] Fatal error: Error\n");
    expect(asyncWrite).not.toHaveBeenCalled();

    writeStderrLineSync("already terminated\n");
    expect(writeSync).toHaveBeenLastCalledWith(2, "already terminated\n");
  });

  it("falls back to process.stderr when the synchronous write fails, and never throws", () => {
    vi.mocked(writeSync).mockImplementation(() => { throw Object.assign(new Error("EAGAIN"), { code: "EAGAIN" }); });
    const asyncWrite = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    writeStderrLineSync("reason");
    expect(asyncWrite).toHaveBeenCalledWith("reason\n");

    asyncWrite.mockImplementation(() => { throw new Error("closed"); });
    expect(() => writeStderrLineSync("reason")).not.toThrow();
  });
});

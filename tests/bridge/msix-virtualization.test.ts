import { describe, expect, it, vi } from "vitest";
import { describeMsixBridgeCopies, findMsixBridgeCopies, MSIX_BRIDGE_REPAIR } from "../../src/bridge/msix-virtualization.js";

const environment = {
  LOCALAPPDATA: "C:\\Users\\editor\\AppData\\Local",
  APPDATA: "C:\\Users\\editor\\AppData\\Roaming",
};
const packagesRoot = "C:\\Users\\editor\\AppData\\Local\\Packages";

function probe(copies: string[], packages = ["Claude_pzs8sxrjxfjjc", "Microsoft.WindowsTerminal_8wekyb3d8bbwe"]) {
  const exists = vi.fn((path: string) => copies.includes(path));
  const listDirectory = vi.fn(() => packages);
  return { platform: "win32" as const, environment, exists, listDirectory };
}

describe("MSIX bridge folder redirection (#1037)", () => {
  it("finds the packaged app's private copy of a bridge folder under LocalAppData", () => {
    const checks = probe([
      `${packagesRoot}\\Claude_pzs8sxrjxfjjc\\LocalCache\\Local\\Temp\\premiere-mcp-bridge`,
    ]);
    expect(findMsixBridgeCopies("C:\\Users\\editor\\AppData\\Local\\Temp\\premiere-mcp-bridge", checks))
      .toEqual(["Claude_pzs8sxrjxfjjc"]);
    expect(checks.listDirectory).toHaveBeenCalledWith(packagesRoot);
  });

  it("matches the folder case-insensitively and with forward slashes", () => {
    const checks = probe([
      `${packagesRoot}\\Claude_pzs8sxrjxfjjc\\LocalCache\\Local\\premiere-mcp-bridge`,
    ]);
    expect(findMsixBridgeCopies("c:/users/EDITOR/appdata/local/premiere-mcp-bridge", checks))
      .toEqual(["Claude_pzs8sxrjxfjjc"]);
  });

  it("maps a Roaming bridge folder to the package's LocalCache\\Roaming copy", () => {
    const checks = probe([
      `${packagesRoot}\\Claude_pzs8sxrjxfjjc\\LocalCache\\Roaming\\premiere-mcp-bridge`,
    ]);
    expect(findMsixBridgeCopies("C:\\Users\\editor\\AppData\\Roaming\\premiere-mcp-bridge", checks))
      .toEqual(["Claude_pzs8sxrjxfjjc"]);
  });

  it("reports nothing when no package holds a copy", () => {
    expect(findMsixBridgeCopies("C:\\Users\\editor\\AppData\\Local\\Temp\\premiere-mcp-bridge", probe([]))).toEqual([]);
  });

  it("skips folders outside AppData, inside a package, or on other platforms without scanning", () => {
    for (const dir of [
      "C:\\Users\\editor\\premiere-mcp-bridge",
      "D:\\bridge",
      `${packagesRoot}\\Claude_pzs8sxrjxfjjc\\LocalCache\\Local\\premiere-mcp-bridge`,
      "C:\\Users\\editor\\AppData\\Local",
    ]) {
      const checks = probe([]);
      expect(findMsixBridgeCopies(dir, checks)).toEqual([]);
      expect(checks.listDirectory).not.toHaveBeenCalled();
    }
    const mac = { ...probe([]), platform: "darwin" as const };
    expect(findMsixBridgeCopies("/tmp/premiere-mcp-bridge", mac)).toEqual([]);
    expect(mac.listDirectory).not.toHaveBeenCalled();
  });

  it("treats a missing LocalAppData, an unreadable Packages folder, or a failing stat as no evidence", () => {
    const dir = "C:\\Users\\editor\\AppData\\Local\\premiere-mcp-bridge";
    expect(findMsixBridgeCopies(dir, { ...probe([]), environment: {} })).toEqual([]);
    expect(findMsixBridgeCopies(dir, { ...probe([]), environment: { LOCALAPPDATA: "relative\\path" } })).toEqual([]);
    expect(findMsixBridgeCopies(dir, {
      ...probe([]),
      listDirectory: () => { throw new Error("EACCES"); },
    })).toEqual([]);
    expect(findMsixBridgeCopies(dir, {
      ...probe([]),
      exists: () => { throw new Error("EPERM"); },
    })).toEqual([]);
  });

  it("uses the real file system by default and finds nothing where Packages is missing", () => {
    expect(findMsixBridgeCopies("C:\\nowhere\\AppData\\Local\\premiere-mcp-bridge", {
      platform: "win32",
      environment: { LOCALAPPDATA: "C:\\nowhere\\AppData\\Local" },
    })).toEqual([]);
  });

  it("ignores Roaming when APPDATA is not set", () => {
    const checks = { ...probe([]), environment: { LOCALAPPDATA: environment.LOCALAPPDATA } };
    expect(findMsixBridgeCopies("C:\\Users\\editor\\AppData\\Roaming\\premiere-mcp-bridge", checks)).toEqual([]);
    expect(checks.listDirectory).not.toHaveBeenCalled();
  });

  it("names up to three packages and the host in one sentence", () => {
    expect(describeMsixBridgeCopies([])).toBeNull();
    expect(describeMsixBridgeCopies(["Claude_pzs8sxrjxfjjc"])).toBe(
      "Windows keeps a private copy of the bridge folder for the packaged app Claude_pzs8sxrjxfjjc (MSIX AppData redirection), " +
      "so commands the MCP server writes there never reach Premiere Pro even though the panel heartbeat looks healthy.",
    );
    expect(describeMsixBridgeCopies(["a", "b", "c", "d", "e"], "After Effects"))
      .toMatch(/packaged app a, b, c, and 2 more .*never reach After Effects/);
    expect(MSIX_BRIDGE_REPAIR).toContain("PREMIERE_TEMP_DIR");
    expect(MSIX_BRIDGE_REPAIR).toContain("outside AppData");
  });
});

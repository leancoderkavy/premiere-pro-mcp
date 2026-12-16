import { existsSync, readdirSync } from "node:fs";
import { win32 } from "node:path";

/**
 * Windows redirects files that an MSIX-packaged app (for example the Microsoft
 * Store build of Claude Desktop) and its child processes create under AppData
 * into the package's private LocalCache. The MCP server then writes commands
 * into a copy of the bridge directory that Premiere never sees, while it can
 * still read the panel's heartbeat from the real folder (#1037).
 *
 * This looks for that private copy. It only checks whether folders exist: it
 * never reads, writes or deletes anything in another package's data.
 */
export interface MsixVirtualizationProbe {
  platform?: NodeJS.Platform;
  environment?: NodeJS.ProcessEnv;
  listDirectory?: (dir: string) => string[];
  exists?: (path: string) => boolean;
}

/** Package folders scanned at most; a Windows profile rarely has more than a few hundred. */
const MAX_PACKAGE_FOLDERS = 2000;

export const MSIX_BRIDGE_REPAIR =
  "Set PREMIERE_TEMP_DIR in your AI client's MCP config to a folder outside AppData that only your account controls " +
  "(for example %USERPROFILE%\\premiere-mcp-bridge), save the same folder as the Bridge directory in the Premiere connector panel, " +
  "click Stop and then Start Bridge, and restart your AI client. Run verify_premiere_connection to check again.";

function underRoot(dir: string, root: string | undefined): string | null {
  if (!root || !win32.isAbsolute(root)) return null;
  const relative = win32.relative(win32.resolve(root), win32.resolve(dir));
  if (!relative || relative.startsWith("..") || win32.isAbsolute(relative)) return null;
  return relative;
}

/**
 * Names of MSIX package folders holding a private copy of the bridge directory,
 * or an empty list when there is none (always empty outside Windows).
 */
export function findMsixBridgeCopies(tempDir: string, probe: MsixVirtualizationProbe = {}): string[] {
  const platform = probe.platform ?? process.platform;
  if (platform !== "win32") return [];
  const environment = probe.environment ?? process.env;
  const listDirectory = probe.listDirectory ?? ((dir: string) => readdirSync(dir));
  const exists = probe.exists ?? existsSync;

  const localAppData = environment.LOCALAPPDATA;
  if (!localAppData || !win32.isAbsolute(localAppData)) return [];
  const packagesRoot = win32.join(localAppData, "Packages");
  // A bridge folder already inside a package's data is not redirected again.
  if (underRoot(tempDir, packagesRoot) !== null) return [];

  const localRelative = underRoot(tempDir, localAppData);
  const roamingRelative = localRelative === null ? underRoot(tempDir, environment.APPDATA) : null;
  const redirected = localRelative !== null
    ? win32.join("LocalCache", "Local", localRelative)
    : roamingRelative !== null
      ? win32.join("LocalCache", "Roaming", roamingRelative)
      : null;
  if (!redirected) return [];

  let packages: string[];
  try {
    packages = listDirectory(packagesRoot).slice(0, MAX_PACKAGE_FOLDERS);
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const name of packages) {
    try {
      if (exists(win32.join(packagesRoot, name, redirected))) found.push(name);
    } catch {
      // An unreadable package folder is not evidence either way.
    }
  }
  return found.sort();
}

/** One sentence naming the redirected copy, or null when none was found. */
export function describeMsixBridgeCopies(packages: string[], hostLabel = "Premiere Pro"): string | null {
  if (packages.length === 0) return null;
  const names = packages.slice(0, 3).join(", ") + (packages.length > 3 ? `, and ${packages.length - 3} more` : "");
  return `Windows keeps a private copy of the bridge folder for the packaged app ${names} (MSIX AppData redirection), ` +
    `so commands the MCP server writes there never reach ${hostLabel} even though the panel heartbeat looks healthy.`;
}

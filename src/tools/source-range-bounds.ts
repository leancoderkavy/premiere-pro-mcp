import { buildToolScript, escapeForExtendScript } from "../bridge/script-builder.js";
import { sendCommand, type BridgeOptions } from "../bridge/file-bridge.js";
import type { SourceRangeArgs } from "../bridge/source-range.js";
import { probeMediaDurationTicks } from "./media-evidence.js";

const TICKS_PER_SECOND = 254016000000;
// ffprobe floors the media end to whole ticks; allow one millisecond before calling a range an overrun.
const MEDIA_END_TOLERANCE_TICKS = TICKS_PER_SECOND / 1000;

export type MediaEndProbe = (mediaPath: string) => Promise<number | null>;

export interface SourceRangeTarget {
  /** ES3 expression that evaluates to the project item being placed. */
  expression: string;
  range: SourceRangeArgs;
  /** Prefix for the error, such as "clips[2]: ". */
  label?: string;
}

/** ES3 expression for a project item looked up by node ID or name. */
export function projectItemLookup(itemId: string): string {
  return `__findProjectItem("${escapeForExtendScript(itemId)}")`;
}

/**
 * Refuse a requested source Out past the end of the physical media file.
 * Premiere accepts such marks and places a clip whose tail has no media, and the
 * placed In/Out then reads back exactly as requested, so host readback cannot
 * catch the overrun. Items without a media path (sequences, synthetic items) and
 * media that ffprobe cannot read keep the existing host checks only.
 */
export async function sourceRangeMediaEndError(
  bridgeOptions: BridgeOptions,
  targets: SourceRangeTarget[],
  probe: MediaEndProbe = probeMediaDurationTicks,
): Promise<string | null> {
  const ranged = targets.filter((target) => typeof target.range.source_out_seconds === "number");
  if (!ranged.length) return null;
  const script = buildToolScript(`
    function __mediaPathOf(candidate) {
      if (!candidate || typeof candidate.getMediaPath !== "function") return "";
      try { return String(candidate.getMediaPath() || ""); } catch (mediaPathError) { return ""; }
    }
    var paths = [];
    ${ranged.map((target) => `paths.push(__mediaPathOf(${target.expression}));`).join("\n    ")}
    return __result({ paths: paths });
  `);
  const reply = await sendCommand(script, bridgeOptions);
  const paths = (reply as { data?: { paths?: unknown } } | undefined)?.data?.paths;
  if (!Array.isArray(paths)) return null;
  const endByPath = new Map<string, number | null>();
  for (let index = 0; index < ranged.length; index++) {
    const mediaPath = paths[index];
    if (typeof mediaPath !== "string" || !mediaPath) continue;
    if (!endByPath.has(mediaPath)) {
      let end: number | null = null;
      try { end = await probe(mediaPath); } catch { end = null; }
      endByPath.set(mediaPath, end);
    }
    const endTicks = endByPath.get(mediaPath);
    if (typeof endTicks !== "number" || !Number.isSafeInteger(endTicks) || endTicks <= 0) continue;
    const outSeconds = ranged[index].range.source_out_seconds as number;
    if (outSeconds * TICKS_PER_SECOND > endTicks + MEDIA_END_TOLERANCE_TICKS) {
      const mediaSeconds = (endTicks / TICKS_PER_SECOND).toFixed(3);
      return `${ranged[index].label ?? ""}source_out_seconds ${outSeconds} is past the end of the media (${mediaSeconds} s); nothing was placed. Choose a source range inside the media.`;
    }
  }
  return null;
}

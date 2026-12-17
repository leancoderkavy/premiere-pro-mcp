import { buildToolScript, escapeForExtendScript } from "../bridge/script-builder.js";
import { sendCommand, type BridgeOptions } from "../bridge/file-bridge.js";
import type { SourceRangeArgs } from "../bridge/source-range.js";
import { probeMediaDurationTicks } from "./media-evidence.js";

const TICKS_PER_SECOND = 254016000000;
// ffprobe floors the media end to whole ticks; allow one millisecond before calling a range an overrun.
const MEDIA_END_TOLERANCE_TICKS = TICKS_PER_SECOND / 1000;

export type MediaEndProbe = (mediaPath: string) => Promise<number | null>;

/** The project item a range check inspected, for binding a later placement to it. */
export interface InspectedSource {
  nodeId: string;
  mediaPath: string;
}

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
  inspected?: InspectedSource[],
): Promise<string | null> {
  const ranged = targets.filter((target) => typeof target.range.source_out_seconds === "number");
  if (!ranged.length) return null;
  const script = buildToolScript(`
    function __mediaPathOf(candidate) {
      if (!candidate || typeof candidate.getMediaPath !== "function") return "";
      try { return String(candidate.getMediaPath() || ""); } catch (mediaPathError) { return ""; }
    }
    function __nodeIdOf(candidate) {
      if (!candidate) return "";
      try { return String(candidate.nodeId || ""); } catch (nodeIdError) { return ""; }
    }
    var paths = [], ids = [], candidate;
    ${ranged.map((target) => `candidate = ${target.expression}; paths.push(__mediaPathOf(candidate)); ids.push(__nodeIdOf(candidate));`).join("\n    ")}
    return __result({ paths: paths, ids: ids });
  `);
  const reply = await sendCommand(script, bridgeOptions);
  const data = (reply as { success?: boolean; data?: { paths?: unknown; ids?: unknown } } | undefined);
  const paths = data?.data?.paths, ids = data?.data?.ids;
  // A failed or short reply cannot show the media end; skipping the check would
  // let Premiere place a blank tail that reads back as requested.
  const complete = (value: unknown): value is string[] =>
    Array.isArray(value) && value.length === ranged.length && value.every((entry) => typeof entry === "string");
  if (data?.success !== true || !complete(paths) || !complete(ids)) {
    return "Source media inspection failed. Nothing was placed. Inspect the requested items before retrying.";
  }
  if (inspected) for (let index = 0; index < ranged.length; index++) inspected.push({ nodeId: ids[index], mediaPath: paths[index] });
  const endByPath = new Map<string, number | null>();
  for (let index = 0; index < ranged.length; index++) {
    const mediaPath = paths[index];
    if (!mediaPath) continue;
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

/**
 * ES3 guard that refuses when the item about to be placed is not the one whose
 * media end was checked (the Source Monitor can switch items between the two
 * host calls). Empty when no range was checked.
 */
export function inspectedSourceGuard(itemVariable: string, inspected: InspectedSource[]): string {
  const bound = inspected[0];
  if (!bound) return "";
  return `
    var __boundMediaPath = "";
    try { __boundMediaPath = String(${itemVariable}.getMediaPath() || ""); } catch (__boundPathError) { __boundMediaPath = ""; }
    if (String(${itemVariable}.nodeId) !== "${escapeForExtendScript(bound.nodeId)}" || __boundMediaPath !== "${escapeForExtendScript(bound.mediaPath)}") {
      return __refuse("The Source Monitor item changed after its media length was checked. Nothing was placed. Inspect the Source Monitor and retry.");
    }`;
}

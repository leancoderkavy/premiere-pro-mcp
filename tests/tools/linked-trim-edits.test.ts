import { beforeEach, describe, expect, it, vi } from "vitest";
import { runInNewContext } from "node:vm";
import { getHelpersSource } from "../../src/bridge/script-builder.js";
import type { BridgeOptions } from "../../src/bridge/file-bridge.js";

vi.mock("../../src/tools/media-evidence.js", () => ({ probeMediaDurationTicks: vi.fn().mockResolvedValue(3600 * 254016000000) }));

vi.mock("../../src/bridge/file-bridge.js", () => ({
  sendCommand: vi.fn().mockResolvedValue({ success: true, data: { mediaPath: "/fixture/source.mp4" } }),
  sendRawCommand: vi.fn().mockResolvedValue({ success: true, data: {} }),
  getTempDir: vi.fn().mockReturnValue("/tmp/test"),
  cleanupTempDir: vi.fn(),
}));

import { probeMediaDurationTicks } from "../../src/tools/media-evidence.js";
import { sendCommand } from "../../src/bridge/file-bridge.js";
import { runWithUndoTracking } from "../../src/bridge/undo-tracking.js";
import { getAdvancedTools } from "../../src/tools/advanced.js";
import { getTimelineTools } from "../../src/tools/timeline.js";
import { mutationReceipt } from "../../src/workflows/mutation-receipt.js";

const mockedSendCommand = vi.mocked(sendCommand);
const TICKS = 254016000000;
const bridgeOptions: BridgeOptions = { tempDir: "/tmp/linked-trim", timeoutMs: 5000 };
const tools = getAdvancedTools(bridgeOptions);
type Result = { success: boolean; error?: string; data?: Record<string, unknown> };

beforeEach(() => { vi.clearAllMocks(); vi.mocked(probeMediaDurationTicks).mockResolvedValue(100 * 254016000000); });

const ticksOf = (value: unknown) => parseFloat(typeof value === "object" && value ? String((value as { ticks: string }).ticks) : String(value));
const secs = (t: number) => Math.round((t / TICKS) * 1000) / 1000;

function makeClip(id: string, start: number, end: number, inPoint: number, options: { rejectInPoint?: boolean } = {}) {
  let s = start * TICKS; let e = end * TICKS; let i = inPoint * TICKS; let o = (inPoint + end - start) * TICKS;
  const clip = {
    nodeId: id,
    name: "Interview A.mp4",
    group: null as unknown[] | null,
    get start() { return { ticks: String(Math.round(s)) }; }, set start(v: unknown) { s = ticksOf(v); },
    get end() { return { ticks: String(Math.round(e)) }; }, set end(v: unknown) { e = ticksOf(v); },
    get inPoint() { return { ticks: String(Math.round(i)) }; },
    set inPoint(v: unknown) { if (options.rejectInPoint) throw new Error("locked"); i = ticksOf(v); },
    get outPoint() { return { ticks: String(Math.round(o)) }; }, set outPoint(v: unknown) { o = ticksOf(v); },
    get duration() { return { ticks: String(Math.round(e - s)) }; },
    components: { numItems: 0 },
    projectItem: { getMediaPath: () => "/Users/me/Desktop/Interview A.mp4" },
    getSpeed: () => 1,
    isSpeedReversed: () => false,
    getLinkedItems() {
      if (!clip.group) return null;
      const list: Record<string | number, unknown> = { numItems: clip.group.length };
      clip.group.forEach((m, k) => { list[k] = m; });
      return list;
    },
    snapshot: () => [secs(s), secs(e), secs(i), secs(o)],
  };
  return clip;
}

/** Three linked shots on V1/A1: 0-10, 10-30, 30-60 (source time = timeline time). */
function host(options: { audioRejectsInPoint?: boolean; audioLocked?: boolean; frameTicks?: number } = {}) {
  const frameTicks = options.frameTicks ?? TICKS / 25;
  const frameSeconds = frameTicks / TICKS;
  const atFrame = (seconds: number) => Math.round(seconds / frameSeconds) * frameSeconds;
  const ranges: Array<[number, number]> = [[0, 10], [10, 30], [30, 60]].map(([start, end]) => [atFrame(start), atFrame(end)]);
  const video = ranges.map(([a, b], k) => makeClip(`v${k}`, a, b, a));
  const audio = ranges.map(([a, b], k) => makeClip(`a${k}`, a, b, a, { rejectInPoint: options.audioRejectsInPoint && k === 1 }));
  video.forEach((v, k) => { v.group = [v, audio[k]]; audio[k].group = [v, audio[k]]; });
  const collection = (list: unknown[]) => new Proxy({}, { get: (_t, key) => (key === "numItems" ? list.length : list[Number(key)]) });
  const seq = {
    sequenceID: "seq",
    timebase: String(frameTicks),
    videoTracks: { numTracks: 1, 0: { transitions: { numItems: 0 }, clips: collection(video), isLocked: () => false } },
    audioTracks: { numTracks: 1, 0: { transitions: { numItems: 0 }, clips: collection(audio), isLocked: () => options.audioLocked === true } },
  };
  const context = {
    app: { project: { documentID: "project", activeSequence: seq, sequences: { numSequences: 1, 0: seq } } },
    Time: function Time(this: { ticks: string }) { this.ticks = "0"; },
  };
  mockedSendCommand.mockImplementation(async (script: string) => JSON.parse(String(runInNewContext(`${getHelpersSource()}\n${script}`, context))));
  return { video, audio, seq, context };
}

describe("trim edits keep linked audio in sync", () => {
  it.each([23.976, 29.97, 25])("snaps slip, roll and slide 0.5 second offsets onto the %s fps sequence grid", async (fps) => {
    const frameTicks = TICKS * (fps === 23.976 ? 1001 / 24000 : fps === 29.97 ? 1001 / 30000 : 1 / 25);
    for (const operation of ["slip_edit", "roll_edit", "slide_edit"] as const) {
      const { video } = host({ frameTicks });
      const result = await tools[operation].handler({ node_id: "v1", offset_seconds: 0.5 }) as Result;
      expect(result.success, `${operation} at ${fps} fps: ${result.error ?? ""}`).toBe(true);
      for (const clip of video) {
        const start = ticksOf(clip.start), end = ticksOf(clip.end), sourceIn = ticksOf(clip.inPoint), sourceOut = ticksOf(clip.outPoint);
        expect(Math.abs(start / frameTicks - Math.round(start / frameTicks))).toBeLessThan(0.001);
        expect(Math.abs(end / frameTicks - Math.round(end / frameTicks))).toBeLessThan(0.001);
        if (operation === "slip_edit") expect(Math.abs((sourceIn - start) / frameTicks - Math.round((sourceIn - start) / frameTicks))).toBeLessThan(0.001);
        expect(sourceOut).toBeGreaterThan(sourceIn);
      }
      expect(result.data).toHaveProperty("requestedOffsetSeconds", 0.5);
      expect(result.data).toHaveProperty("appliedOffsetFrames");
    }
  });

  it("slip_edit slips the linked audio too", async () => {
    const { video, audio } = host();
    const result = await tools.slip_edit.handler({ node_id: "v1", offset_seconds: 1 }) as Result;
    expect(result.success).toBe(true);
    expect(result.data?.linkedPartnersEdited).toEqual([{ nodeId: "a1", trackType: "audio", trackIndex: 0, verified: true }]);
    expect(video[1].snapshot()).toEqual([10, 30, 11, 31]);
    expect(audio[1].snapshot()).toEqual(video[1].snapshot());
  });

  it("roll_edit rolls the linked audio cut too", async () => {
    const { video, audio } = host();
    await expect(tools.roll_edit.handler({ node_id: "v1", offset_seconds: 0.5 })).resolves.toMatchObject({ success: true });
    for (const list of [video, audio]) {
      expect(list[1].snapshot().slice(0, 2)).toEqual([10, 30.52]);
      expect(list[2].snapshot().slice(0, 3)).toEqual([30.52, 60, 30.52]);
    }
  });

  it("slide_edit trims both neighbours' source points so their pictures do not shift", async () => {
    const { video, audio } = host();
    await expect(tools.slide_edit.handler({ node_id: "v1", offset_seconds: -0.5 })).resolves.toMatchObject({ success: true });
    for (const list of [video, audio]) {
      expect(list[0].snapshot()).toEqual([0, 9.48, 0, 9.48]);
      expect(list[1].snapshot().slice(0, 3)).toEqual([9.48, 29.48, 10]);
      // Live Premiere 25.2 bug: the following clip kept in=30 and showed source 30.5 at 30.0.
      expect(list[2].snapshot().slice(0, 3)).toEqual([29.48, 60, 29.48]);
    }
  });

  it.each([25, 29.97, 23.976].flatMap((fps) => [0.5, -0.5, 1, -1].map((frames) => [fps, frames])))
    ("slide accepts %s fps / %s frame source-duration drift and reports it", async (fps, frames) => {
    const exactFrameTicks = fps === 23.976 ? TICKS * 1001 / 24000 : fps === 29.97 ? TICKS * 1001 / 30000 : TICKS / 25;
    const { video, seq } = host({ frameTicks: exactFrameTicks });
    const frameTicks = Number(seq.timebase);
    const originalOut = ticksOf(video[1].outPoint) - frames * frameTicks;
    video[1].outPoint = String(originalOut);
    const result = await tools.slide_edit.handler({ node_id: "v1", offset_seconds: 1 }) as Result;
    expect(result.success, result.error).toBe(true);
    expect(result.data?.durationDrifts).toContainEqual({ nodeId: "v1", timelineMinusSourceTicks: frames * frameTicks, timelineMinusSourceSeconds: frames * frameTicks / TICKS, timelineMinusSourceFrames: frames });
    expect(ticksOf(video[1].outPoint)).toBe(originalOut);
    expect(ticksOf(video[0].end)).toBe(ticksOf(video[1].start));
    expect(ticksOf(video[2].start)).toBe(ticksOf(video[1].end));
    expect(ticksOf(video[0].outPoint)).toBe(ticksOf(video[0].end));
    expect(ticksOf(video[2].inPoint)).toBe(ticksOf(video[2].start));
  });

  it.each([0.75, 1.1, 2, -2])("slide refuses real %s frame duration mismatch without changes", async (frames) => {
    const { video, audio, seq } = host();
    video[1].outPoint = String(ticksOf(video[1].outPoint) - frames * Number(seq.timebase));
    const before = [...video, ...audio].map((clip) => clip.snapshot());
    const result = await tools.slide_edit.handler({ node_id: "v1", offset_seconds: 1 }) as Result;
    expect(result.success).toBe(false);
    expect(result.error).toContain("inconsistent timeline/source duration");
    expect([...video, ...audio].map((clip) => clip.snapshot())).toEqual(before);
  });

  it("keeps roll duration checks strict and slide neighbour postconditions strict", async () => {
    let value = host();
    value.video[1].outPoint = String(ticksOf(value.video[1].outPoint) + Number(value.seq.timebase));
    await expect(tools.roll_edit.handler({ node_id: "v1", offset_seconds: 1 })).resolves.toMatchObject({ success: false });
    value = host();
    value.video[1].outPoint = String(ticksOf(value.video[1].outPoint) + Number(value.seq.timebase));
    const oldOut = value.video[0].outPoint;
    Object.defineProperty(value.video[0], "outPoint", { get: () => oldOut, set: () => {} });
    const result = await tools.slide_edit.handler({ node_id: "v1", offset_seconds: 1 }) as Result;
    expect(result.success).toBe(false);
    expect(result.error).toContain("neighbours' source points did not follow");
  });

  it("escapes a slide target ID containing quotes and script syntax", async () => {
    const { video } = host();
    const id = 'target"; throw new Error("injected"); //';
    video[1].nodeId = id;
    await expect(tools.slide_edit.handler({ node_id: id, offset_seconds: 1 })).resolves.toMatchObject({ success: true });
  });

  it("include_linked false edits only the given clip", async () => {
    const { video, audio } = host();
    await expect(tools.slip_edit.handler({ node_id: "v1", offset_seconds: 1, include_linked: false })).resolves.toMatchObject({ success: true, data: { linkedPartnersEdited: [] } });
    expect(video[1].snapshot()[2]).toBe(11);
    expect(audio[1].snapshot()[2]).toBe(10);
  });

  it("says the timeline changed when a partner that passed its check is then rejected by Premiere", async () => {
    host({ audioRejectsInPoint: true });
    const result = await tools.slip_edit.handler({ node_id: "v1", offset_seconds: 1 }) as Result;
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/slip failed for its linked audio clip on track 1/);
    expect(result.data).toMatchObject({ timelineChanged: true, failedPartner: { nodeId: "a1" } });
  });
});

describe("trim_clip and set_clip_duration move the visible edge and follow linked audio", () => {
  const timeline = getTimelineTools(bridgeOptions);

  it.each([23.976, 29.97, 25])("snaps move, trim and duration writes to the %s fps sequence grid", async (fps) => {
    const frameTicks = TICKS * (fps === 23.976 ? 1001 / 24000 : fps === 29.97 ? 1001 / 30000 : 1 / 25);
    const assertGrid = (tickValue: unknown) => expect(Math.abs(ticksOf(tickValue) / frameTicks - Math.round(ticksOf(tickValue) / frameTicks))).toBeLessThan(0.001);

    let h = host({ frameTicks });
    const moved = await timeline.move_clip.handler({ node_id: "v1", new_start_seconds: 70.5 }) as Result;
    expect(moved.success, moved.error).toBe(true);
    assertGrid(h.video[1].start);
    assertGrid(h.video[1].end);
    expect(moved.data).toHaveProperty("requestedStartSeconds", 70.5);
    expect(moved.data).toHaveProperty("appliedStartSeconds");

    h = host({ frameTicks });
    const oldIn = ticksOf(h.video[2].inPoint);
    const trimmed = await timeline.trim_clip.handler({ node_id: "v2", new_out_seconds: ticksOf(h.video[2].outPoint) / TICKS + 0.5 }) as Result;
    expect(trimmed.success, trimmed.error).toBe(true);
    assertGrid(h.video[2].end);
    expect(ticksOf(h.video[2].inPoint)).toBe(oldIn);
    expect(trimmed.data).toHaveProperty("requestedOutSeconds");
    expect(trimmed.data).toHaveProperty("appliedOutSeconds");

    h = host({ frameTicks });
    const duration = await timeline.set_clip_duration.handler({ node_id: "v2", duration_seconds: 30.5 }) as Result;
    expect(duration.success, duration.error).toBe(true);
    assertGrid(h.video[2].start);
    assertGrid(h.video[2].end);
    expect(duration.data).toHaveProperty("requestedSeconds", 30.5);
    expect(duration.data).toHaveProperty("appliedSeconds");
  });

  it("a head trim moves the clip start with its in point (Premiere 25.2 left the start in place)", async () => {
    const { video, audio } = host();
    const result = await timeline.trim_clip.handler({ node_id: "v1", new_in_seconds: 15 }) as Result;
    expect(result).toMatchObject({ success: true, data: { verified: true } });
    expect(video[1].snapshot()).toEqual([15, 30, 15, 30]);
    expect(audio[1].snapshot()).toEqual([15, 30, 15, 30]);
  });

  it("a tail trim moves the clip end with its out point", async () => {
    const { video, audio } = host();
    await expect(timeline.trim_clip.handler({ node_id: "v1", new_out_seconds: 25 })).resolves.toMatchObject({ success: true });
    expect(video[1].snapshot()).toEqual([10, 25, 10, 25]);
    expect(audio[1].snapshot()).toEqual([10, 25, 10, 25]);
  });

  it("set_clip_duration keeps the out point consistent with the new end", async () => {
    const { video, audio } = host();
    await expect(timeline.set_clip_duration.handler({ node_id: "v1", duration_seconds: 12 })).resolves.toMatchObject({ success: true });
    expect(video[1].snapshot()).toEqual([10, 22, 10, 22]);
    expect(audio[1].snapshot()).toEqual([10, 22, 10, 22]);
  });
});

describe("remove_from_timeline takes linked partners and verifies", () => {
  const timeline = getTimelineTools(bridgeOptions);
  const removable = (options: { stubborn?: string; audioLocked?: boolean } = {}) => {
    const { video, audio } = host({ audioLocked: options.audioLocked });
    for (const list of [video, audio]) {
      for (const clip of [...list]) {
        (clip as unknown as { remove: () => number }).remove = () => {
          if (clip.nodeId !== options.stubborn) list.splice(list.indexOf(clip), 1);
          return 0;
        };
      }
    }
    return { video, audio };
  };

  it("removes the shot's audio with it by default (live: plan remove left the audio behind)", async () => {
    const { video, audio } = removable();
    const result = await timeline.remove_from_timeline.handler({ node_id: "v1" }) as Result;
    expect(result).toMatchObject({ success: true, data: { removedClipIds: ["v1", "a1"], linkedPartnersRemoved: 1, verified: true } });
    expect(video.map((c) => c.nodeId)).toEqual(["v0", "v2"]);
    expect(audio.map((c) => c.nodeId)).toEqual(["a0", "a2"]);
  });

  it("keeps the partner when include_linked is false", async () => {
    const { audio } = removable();
    await expect(timeline.remove_from_timeline.handler({ node_id: "v1", include_linked: false })).resolves.toMatchObject({ success: true, data: { linkedPartnersRemoved: 0 } });
    expect(audio).toHaveLength(3);
  });

  it("fails, saying the timeline changed, when Premiere leaves a clip behind", async () => {
    removable({ stubborn: "a1" });
    await expect(timeline.remove_from_timeline.handler({ node_id: "v1" })).resolves.toMatchObject({ success: false, error: expect.stringMatching(/^The timeline changed: 1 clip\(s\) were removed, but Premiere did not remove/) });
  });

  it("removes nothing when a linked partner sits on a locked track", async () => {
    const { video, audio } = removable({ audioLocked: true });
    await expect(timeline.remove_from_timeline.handler({ node_id: "v1" })).resolves.toMatchObject({ success: false, error: expect.stringContaining("Nothing was changed") });
    expect(video.map((c) => c.nodeId)).toEqual(["v0", "v1", "v2"]);
    expect(audio.map((c) => c.nodeId)).toEqual(["a0", "a1", "a2"]);
  });

  it("routes ripple removal through the verified ripple delete, never remove(true, ...)", async () => {
    mockedSendCommand
      .mockResolvedValueOnce({ success: true, data: { totalMovers: 12, estimatedSeconds: 3 } })
      .mockResolvedValueOnce({ success: true, data: {} });
    await timeline.remove_from_timeline.handler({ node_id: "v1", ripple: true });
    expect(mockedSendCommand).toHaveBeenCalledTimes(2);
    const preflight = String(mockedSendCommand.mock.calls[0]?.[0]);
    expect(preflight).toContain("dryRun: true");
    const script = String(mockedSendCommand.mock.calls[1]?.[0]);
    expect(script).not.toMatch(/\.remove\(true/);
    expect(script).toContain("Ripple delete refused");
    expect(mockedSendCommand.mock.calls[1]?.[1]).toMatchObject({ timeoutMs: 34800, mutationOnTimeout: true });
  });

  it("does not shorten a configured timeout for ripple removal", async () => {
    mockedSendCommand.mockResolvedValueOnce({ success: true, data: { totalMovers: 1, estimatedSeconds: 1 } })
      .mockResolvedValueOnce({ success: true, data: {} });
    await getTimelineTools({ ...bridgeOptions, timeoutMs: 240_000 }).remove_from_timeline.handler({ node_id: "v1", ripple: true });
    expect(mockedSendCommand.mock.calls[1]?.[1]).toMatchObject({ timeoutMs: 240_000, mutationOnTimeout: true });
  });

  it("refuses a large ripple from the read-only preflight unless explicitly opted in", async () => {
    mockedSendCommand.mockResolvedValueOnce({ success: true, data: { totalMovers: 401, estimatedSeconds: 61 } });
    await expect(timeline.remove_from_timeline.handler({ node_id: "v1", ripple: true })).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("401 clips would move (estimated 61 seconds)"),
      data: { mutationOutcome: "not_applied", timelineChanged: false, largeRippleThreshold: 400 },
    });
    expect(mockedSendCommand).toHaveBeenCalledTimes(1);

    mockedSendCommand.mockReset();
    mockedSendCommand
      .mockResolvedValueOnce({ success: true, data: { totalMovers: 401, estimatedSeconds: 61 } })
      .mockResolvedValueOnce({ success: true, data: {} });
    await timeline.remove_from_timeline.handler({ node_id: "v1", ripple: true, allow_large_ripple: true });
    expect(mockedSendCommand).toHaveBeenCalledTimes(2);
    expect(mockedSendCommand.mock.calls[1]?.[1]).toMatchObject({ timeoutMs: 190400, mutationOnTimeout: true });
  });

  it("validates large-ripple threshold before issuing a ripple command", async () => {
    await expect(timeline.remove_from_timeline.handler({ node_id: "v1", ripple: true, large_ripple_threshold: 0 })).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("large_ripple_threshold must be an integer from 1 to 5000"),
    });
    expect(mockedSendCommand).not.toHaveBeenCalled();
  });
});

describe("slide_edit checks linked partners before changing anything", () => {
  it("refuses without moving the picture when the linked audio has a gap (live: video slid, audio refused)", async () => {
    const { video, audio } = host();
    audio[1].start = { ticks: String(10.5 * TICKS) };
    const before = video.map((clip) => clip.snapshot());
    const result = await tools.slide_edit.handler({ node_id: "v1", offset_seconds: 1 }) as Result;
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("Nothing was changed") });
    expect(video.map((clip) => clip.snapshot())).toEqual(before);
  });
});

describe("rename_clip", () => {
  it("renames through the clip itself, so a gap before it cannot misdirect the rename (live: QE index hit the gap)", async () => {
    const { video } = host();
    await expect(tools.rename_clip.handler({ node_id: "v1", new_name: "Speaker close-up" }))
      .resolves.toMatchObject({ success: true, data: { renamed: true, verified: true, newName: "Speaker close-up" } });
    expect(video[1].name).toBe("Speaker close-up");
  });
});

describe("linked edits check every partner before changing anything", () => {
  const timeline = getTimelineTools(bridgeOptions);
  const snap = (list: ReturnType<typeof host>["video"]) => list.map((clip) => clip.snapshot());

  it.each([
    ["trim_clip (partner is retimed)", (h: ReturnType<typeof host>) => {
      h.audio[1].outPoint = { ticks: String(50 * TICKS) };
      h.audio[1].getSpeed = () => 2;
    }, () => timeline.trim_clip.handler({ node_id: "v1", new_out_seconds: 29 })],
    ["set_clip_duration (partner would overlap its next clip)", (h: ReturnType<typeof host>) => {
      // The picture ends 2 s early (gap before V1's next shot); its audio does not.
      h.video[1].end = { ticks: String(28 * TICKS) };
      h.video[1].outPoint = { ticks: String(28 * TICKS) };
    }, () => timeline.set_clip_duration.handler({ node_id: "v1", duration_seconds: 19.5 })],
    ["roll_edit (partner has a gap at the cut)", (h: ReturnType<typeof host>) => {
      h.audio[1].end = { ticks: String(28 * TICKS) };
    }, () => tools.roll_edit.handler({ node_id: "v1", offset_seconds: 0.5 })],
  ])("%s refuses without touching the picture", async (_name, setup, call) => {
    const h = host();
    setup(h);
    const before = [snap(h.video), snap(h.audio)];
    const result = await runWithUndoTracking(true, call) as Result;
    expect(result).toMatchObject({
      success: false,
      error: expect.stringContaining("Nothing was changed"),
      data: { mutationOutcome: "not_applied", timelineChanged: false, refusedBeforeChange: true },
    });
    expect(mutationReceipt(false, result.data, { dispatched: true }, "trim_clip").outcome).toBe("not_applied");
    expect([snap(h.video), snap(h.audio)]).toEqual(before);
  });

  it("slip_edit refuses when the partner's source range cannot move", async () => {
    const { video, audio } = host();
    audio[1].inPoint = { ticks: "0" };
    const before = [snap(video), snap(audio)];
    const result = await runWithUndoTracking(true, () => tools.slip_edit.handler({ node_id: "v1", offset_seconds: -1 })) as Result;
    expect(result).toMatchObject({
      success: false,
      error: expect.stringContaining("Nothing was changed"),
      data: { mutationOutcome: "not_applied", timelineChanged: false, refusedBeforeChange: true },
    });
    expect(mutationReceipt(false, result.data, { dispatched: true }, "slip_edit").outcome).toBe("not_applied");
    expect([snap(video), snap(audio)]).toEqual(before);
  });

  it("does not report verified when a partner's result is committed_unverified", async () => {
    const { audio } = host();
    // Shortening keeps the partner's keyframe scan unreadable after the write.
    let reads = 0;
    Object.defineProperty(audio[1], "components", { get: () => { reads += 1; if (reads > 2) throw new Error("components unreadable"); return { numItems: 0 }; } });
    const result = await timeline.set_clip_duration.handler({ node_id: "v1", duration_seconds: 15 }) as Result;
    expect(result).toMatchObject({ success: true, data: { verified: false, outcome: "committed_unverified", linkedPartnersEdited: [{ nodeId: "a1", verified: false }] } });
  });
});

describe("trim_clip will not extend into a neighbour", () => {
  const timeline = getTimelineTools(bridgeOptions);

  it("refuses a tail extension that would overlap the next clip", async () => {
    const { video } = host();
    video[1].end = { ticks: String(25 * TICKS) };
    video[1].outPoint = { ticks: String(25 * TICKS) };
    const result = await runWithUndoTracking(true, () =>
      timeline.trim_clip.handler({ node_id: "v1", new_out_seconds: 32, include_linked: false }),
    ) as Result;
    expect(result).toMatchObject({
      success: false,
      error: expect.stringContaining("would overlap the next clip"),
      data: { mutationOutcome: "not_applied", timelineChanged: false, refusedBeforeChange: true },
    });
    expect(mutationReceipt(false, result.data, { dispatched: true }, "trim_clip").outcome).toBe("not_applied");
    expect(video[1].snapshot()).toEqual([10, 25, 10, 25]);
  });

  it("refuses a head extension that would overlap the previous clip", async () => {
    const { video } = host();
    const result = await runWithUndoTracking(true, () =>
      timeline.trim_clip.handler({ node_id: "v1", new_in_seconds: 8, include_linked: false }),
    ) as Result;
    expect(result).toMatchObject({
      success: false,
      error: expect.stringContaining("would overlap the previous clip"),
      data: { mutationOutcome: "not_applied", timelineChanged: false, refusedBeforeChange: true },
    });
    expect(mutationReceipt(false, result.data, { dispatched: true }, "trim_clip").outcome).toBe("not_applied");
    expect(video[1].snapshot()).toEqual([10, 30, 10, 30]);
  });

  it("extends into free space", async () => {
    const { video } = host();
    video[1].end = { ticks: String(25 * TICKS) };
    video[1].outPoint = { ticks: String(25 * TICKS) };
    await expect(timeline.trim_clip.handler({ node_id: "v1", new_out_seconds: 28, include_linked: false })).resolves.toMatchObject({ success: true });
    expect(video[1].snapshot()).toEqual([10, 28, 10, 28]);
  });
});

describe("linked partners get the clip's change as an offset (J/L cuts, slipped audio)", () => {
  const timeline = getTimelineTools(bridgeOptions);

  /** The middle shot's audio is slipped 2 s later in its source (in 12 instead of 10). */
  function slippedAudioHost() {
    const h = host();
    h.audio[1].inPoint = { ticks: String(12 * TICKS) };
    h.audio[1].outPoint = { ticks: String(32 * TICKS) };
    return h;
  }

  it("a head trim moves the partner's in point by the same amount, not to the same value", async () => {
    const { video, audio } = slippedAudioHost();
    await expect(timeline.trim_clip.handler({ node_id: "v1", new_in_seconds: 15 })).resolves.toMatchObject({ success: true });
    expect(video[1].snapshot()).toEqual([15, 30, 15, 30]);
    expect(audio[1].snapshot()).toEqual([15, 30, 17, 32]);
  });

  it("a tail trim moves the partner's out point by the same amount", async () => {
    const { audio } = slippedAudioHost();
    await expect(timeline.trim_clip.handler({ node_id: "v1", new_out_seconds: 25 })).resolves.toMatchObject({ success: true });
    expect(audio[1].snapshot()).toEqual([10, 25, 12, 27]);
  });

  it("set_clip_duration moves a partner that starts later by the same end offset", async () => {
    const { video, audio } = host();
    // L cut: the audio starts 1 s after the picture (11-30 on A1).
    audio[1].start = { ticks: String(11 * TICKS) };
    audio[1].inPoint = { ticks: String(11 * TICKS) };
    await expect(timeline.set_clip_duration.handler({ node_id: "v1", duration_seconds: 15 })).resolves.toMatchObject({ success: true });
    expect(video[1].snapshot().slice(0, 2)).toEqual([10, 25]);
    expect(audio[1].snapshot().slice(0, 2)).toEqual([11, 25]);
  });
});

describe("a partner Premiere moves while the main clip is written", () => {
  const timeline = getTimelineTools(bridgeOptions);

  it("is not given the offset a second time, and the result says the timeline changed", async () => {
    const { video, audio } = host();
    // Emulate a host that carries a linked partner along with the main clip's in-point write.
    const setIn = Object.getOwnPropertyDescriptor(video[1], "inPoint")!.set!;
    Object.defineProperty(video[1], "inPoint", {
      get: Object.getOwnPropertyDescriptor(video[1], "inPoint")!.get,
      set(value: unknown) {
        setIn.call(video[1], value);
        audio[1].inPoint = value;
        audio[1].start = { ticks: String(15 * TICKS) };
      },
    });
    const result = await timeline.trim_clip.handler({ node_id: "v1", new_in_seconds: 15 }) as Result;
    expect(result).toMatchObject({ success: false, data: { timelineChanged: true, failedPartner: { nodeId: "a1" } } });
    expect(result.error).toContain("Premiere moved it while the main clip was written");
    expect(audio[1].snapshot().slice(0, 3)).toEqual([15, 30, 15]);
  });

  it("names the real problem when a partner's in point would go below zero", async () => {
    const { video, audio } = host();
    // Leave room before the shot so only the partner's source limits the trim.
    for (const clip of [video[0], audio[0]]) { clip.end = { ticks: String(2 * TICKS) }; clip.outPoint = { ticks: String(2 * TICKS) }; }
    audio[1].inPoint = { ticks: String(3 * TICKS) };
    audio[1].outPoint = { ticks: String(23 * TICKS) };
    const result = await timeline.trim_clip.handler({ node_id: "v1", new_in_seconds: 5 }) as Result;
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("before the start of its media") });
  });
});


describe("physical source bounds fail before timeline mutation", () => {
  it.each([39, 10.02])("rejects source out %s beyond physical duration without frame tolerance and leaves linked clips unchanged", async newOut => {
    const { video, audio } = host();
    const before = [...video, ...audio].map(clip => clip.snapshot());
    const timeline = getTimelineTools(bridgeOptions, { probeMediaDurationSeconds: async () => 10 });
    const advanced = getAdvancedTools(bridgeOptions, { probeMediaDurationSeconds: async () => 10 });
    await expect(timeline.trim_clip.handler({ node_id: "v0", new_out_seconds: newOut })).resolves.toMatchObject({ success: false, error: expect.stringContaining("real media duration") });
    await expect(advanced.slip_edit.handler({ node_id: "v0", offset_seconds: 2 })).resolves.toMatchObject({ success: false, error: expect.stringContaining("real media duration") });
    expect([...video, ...audio].map(clip => clip.snapshot())).toEqual(before);
  });

  it("refuses different linked media before applying either clip", async () => {
    const { video, audio } = host();
    audio[1].projectItem.getMediaPath = () => "/unprobed/audio.wav";
    const before = [...video, ...audio].map(clip => clip.snapshot());
    const advanced = getAdvancedTools(bridgeOptions, { probeMediaDurationSeconds: async () => 3600 });
    await expect(advanced.slip_edit.handler({ node_id: "v1", offset_seconds: 1 })).resolves.toMatchObject({ success: false, error: expect.stringContaining("without the preflight duration evidence") });
    expect([...video, ...audio].map(clip => clip.snapshot())).toEqual(before);
  });

  it.each([null, NaN, Infinity, -1, 0])("refuses unknown or invalid physical duration %s without sending a mutation", async duration => {
    host();
    const advanced = getAdvancedTools(bridgeOptions, { probeMediaDurationSeconds: async () => duration });
    await expect(advanced.slip_edit.handler({ node_id: "v1", offset_seconds: 1 })).resolves.toMatchObject({ success: false, error: expect.stringContaining("Physical media duration") });
    expect(mockedSendCommand).toHaveBeenCalledTimes(1);
  });
});

describe("source end tick precision", () => {
  it.each([40000, 0.5 / TICKS])("refuses duration %s outside the exact positive tick range before mutation", async duration => {
    const { video, audio } = host();
    const before = [...video, ...audio].map(clip => clip.snapshot());
    const advanced = getAdvancedTools(bridgeOptions, { probeMediaDurationSeconds: async () => duration });
    const timeline = getTimelineTools(bridgeOptions, { probeMediaDurationSeconds: async () => duration });
    await expect(advanced.slip_edit.handler({ node_id: "v0", offset_seconds: 1 })).resolves.toMatchObject({ success: false, error: expect.stringContaining("exact tick range") });
    await expect(timeline.trim_clip.handler({ node_id: "v0", new_out_seconds: 9 })).resolves.toMatchObject({ success: false, error: expect.stringContaining("exact tick range") });
    expect([...video, ...audio].map(clip => clip.snapshot())).toEqual(before);
    expect(mockedSendCommand).toHaveBeenCalledTimes(2);
  });
});

describe("exact probed tick caps", () => {
  it("allows the exact source end and rejects one tick beyond it before changing either linked clip", async () => {
    const { video, audio } = host();
    const cap = 61 * TICKS;
    const timeline = getTimelineTools(bridgeOptions, { probeMediaDurationTicks: async () => cap });
    await expect(timeline.trim_clip.handler({ node_id: "v2", new_out_seconds: cap / TICKS })).resolves.toMatchObject({ success: true });
    const before = [...video, ...audio].map(clip => clip.snapshot());
    const beforeTicks = [...video, ...audio].map(clip => [clip.inPoint.ticks, clip.outPoint.ticks, clip.start.ticks, clip.end.ticks]);
    await expect(timeline.trim_clip.handler({ node_id: "v2", new_out_seconds: (cap + 1) / TICKS })).resolves.toMatchObject({ success: false, error: expect.stringContaining("real media duration") });
    expect([...video, ...audio].map(clip => clip.snapshot())).toEqual(before);
    expect([...video, ...audio].map(clip => [clip.inPoint.ticks, clip.outPoint.ticks, clip.start.ticks, clip.end.ticks])).toEqual(beforeTicks);
  });

  it("slip accepts the exact tick cap without subtracting a global epsilon", async () => {
    const { video, audio } = host();
    const advanced = getAdvancedTools(bridgeOptions, { probeMediaDurationTicks: async () => 31 * TICKS });
    await expect(advanced.slip_edit.handler({ node_id: "v1", offset_seconds: 1 })).resolves.toMatchObject({ success: true });
    expect(video[1].snapshot()).toEqual([10, 30, 11, 31]);
    expect(audio[1].snapshot()).toEqual([10, 30, 11, 31]);
  });
});


describe("physical evidence stays bound to project and sequence context", () => {
  it.each(["trim", "slip"])("%s refuses a copied project reusing clip and sequence IDs", async (operation) => {
    const { video, audio, context } = host();
    const before = [...video, ...audio].map((clip) => clip.snapshot());
    const writes = [...video, ...audio].flatMap((clip) => [vi.spyOn(clip, "inPoint", "set"), vi.spyOn(clip, "outPoint", "set"), vi.spyOn(clip, "start", "set"), vi.spyOn(clip, "end", "set")]);
    const probe = async () => {
      context.app.project = { ...context.app.project, documentID: "copied-project" };
      return 3600 * TICKS;
    };
    const result = operation === "trim"
      ? await getTimelineTools(bridgeOptions, { probeMediaDurationTicks: probe }).trim_clip.handler({ node_id: "v1", new_out_seconds: 29 })
      : await getAdvancedTools(bridgeOptions, { probeMediaDurationTicks: probe }).slip_edit.handler({ node_id: "v1", offset_seconds: 1 });
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("changed after media preflight") });
    expect([...video, ...audio].map((clip) => clip.snapshot())).toEqual(before);
    for (const write of writes) expect(write).not.toHaveBeenCalled();
  });

  it.each(["trim", "slip"])("%s refuses an active sequence switch reusing clip IDs and media", async (operation) => {
    const { video, audio, context } = host();
    const before = [...video, ...audio].map((clip) => clip.snapshot());
    const writes = [...video, ...audio].flatMap((clip) => [vi.spyOn(clip, "inPoint", "set"), vi.spyOn(clip, "outPoint", "set"), vi.spyOn(clip, "start", "set"), vi.spyOn(clip, "end", "set")]);
    const probe = async () => {
      context.app.project.activeSequence = { ...context.app.project.activeSequence, sequenceID: "copied-sequence" };
      return 3600 * TICKS;
    };
    const result = operation === "trim"
      ? await getTimelineTools(bridgeOptions, { probeMediaDurationTicks: probe }).trim_clip.handler({ node_id: "v1", new_out_seconds: 29 })
      : await getAdvancedTools(bridgeOptions, { probeMediaDurationTicks: probe }).slip_edit.handler({ node_id: "v1", offset_seconds: 1 });
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("changed after media preflight") });
    expect([...video, ...audio].map((clip) => clip.snapshot())).toEqual(before);
    for (const write of writes) expect(write).not.toHaveBeenCalled();
  });
});

describe("roll and slide do not strand a transition on a moved cut (live 26.5.2)", () => {
  const put = (track: { transitions: unknown }, start: number, end: number) => {
    const at = (seconds: number) => ({ ticks: String(Math.round(seconds * TICKS)) });
    track.transitions = { numItems: 1, 0: { start: at(start), end: at(end), nodeId: "t0" } };
  };
  const positions = (h: ReturnType<typeof host>) => [...h.video, ...h.audio].map((clip) => clip.snapshot());

  it.each([
    ["roll_edit", "video", -1, 29.8, 30.2],
    ["roll_edit", "audio", -1, 29.8, 30.2],
    ["roll_edit", "video", 2, 31, 31.4],
    ["slide_edit", "video", -0.8, 29.8, 30.2],
    ["slide_edit", "video", 0.8, 9.8, 10.2],
    ["slide_edit", "audio", 0.8, 9.8, 10.2],
  ] as const)("%s refuses a %s transition when moving %ss (transition %s-%s)", async (tool, type, offset, start, end) => {
    const h = host();
    put(type === "video" ? h.seq.videoTracks[0] : h.seq.audioTracks[0], start, end);
    const before = positions(h);
    await expect(tools[tool].handler({ node_id: "v1", offset_seconds: offset })).resolves.toMatchObject({
      success: false, error: expect.stringContaining("strand an attached transition"),
      data: { mutationOutcome: "not_applied", timelineChanged: false, transitionsAffected: [{ trackType: type, trackIndex: 0, index: 0 }] },
    });
    expect(positions(h)).toEqual(before);
  });

  it("roll_edit leaves a transition on the incoming cut alone", async () => {
    const h = host();
    put(h.seq.videoTracks[0], 9.8, 10.2);
    await expect(tools.roll_edit.handler({ node_id: "v1", offset_seconds: -1 })).resolves.toMatchObject({ success: true, data: { verified: true, transitionsAffected: [] } });
    expect(h.video[1].snapshot().slice(0, 2)).toEqual([10, 29]);
  });

  it("roll_edit refuses when the cut would land inside a transition on the incoming cut", async () => {
    const h = host();
    put(h.seq.videoTracks[0], 9.5, 11);
    const before = positions(h);
    await expect(tools.roll_edit.handler({ node_id: "v1", offset_seconds: -19.52 })).resolves.toMatchObject({ success: false, data: { mutationOutcome: "not_applied" } });
    expect(positions(h)).toEqual(before);
  });

  it.each(["roll_edit", "slide_edit"] as const)("%s refuses unreadable transitions before any write", async (tool) => {
    const h = host();
    h.seq.audioTracks[0].transitions = { numItems: NaN };
    const before = positions(h);
    await expect(tools[tool].handler({ node_id: "v1", offset_seconds: 0.52 })).resolves.toMatchObject({ success: false, data: { mutationOutcome: "not_applied" } });
    expect(positions(h)).toEqual(before);
  });

  it("ignores transitions on a linked partner's track when include_linked is false", async () => {
    const h = host();
    put(h.seq.audioTracks[0], 29.8, 30.2);
    await expect(tools.roll_edit.handler({ node_id: "v1", offset_seconds: -1, include_linked: false })).resolves.toMatchObject({ success: true });
  });
});

describe("slide edge write order (#719)", () => {
  it("extends the center end before moving its start past the old end", async () => {
    const { video, audio } = host();
    for (const list of [video, audio]) {
      list[1].end = { ticks: String(11 * TICKS) }; list[1].outPoint = { ticks: String(11 * TICKS) };
      list[2].start = { ticks: String(11 * TICKS) }; list[2].inPoint = { ticks: String(11 * TICKS) };
      const start = Object.getOwnPropertyDescriptor(list[1], "start")!;
      Object.defineProperty(list[1], "start", {
        get: start.get,
        set(value: unknown) { if (ticksOf(value) < ticksOf(list[1].end)) start.set!.call(list[1], value); },
      });
    }
    await expect(tools.slide_edit.handler({ node_id: "v1", offset_seconds: 3 })).resolves.toMatchObject({ success: true, data: { verified: true } });
    expect(video[1].snapshot()).toEqual([13, 14, 10, 11]);
    expect(audio[1].snapshot()).toEqual(video[1].snapshot());
  });
});

describe("slide failure receipts (#719)", () => {
  it("refuses a negative adjacent source in point before touching any clip", async () => {
    const { video, audio } = host();
    video[2].inPoint = { ticks: String(0.2 * TICKS) };
    video[2].outPoint = { ticks: String(30.2 * TICKS) };
    const before = [...video, ...audio].map((clip) => clip.snapshot());
    await expect(tools.slide_edit.handler({ node_id: "v1", offset_seconds: -0.5 })).resolves.toMatchObject({ success: false, error: expect.stringContaining("invalid adjacent source range") });
    expect([...video, ...audio].map((clip) => clip.snapshot())).toEqual(before);
  });

  it("reports partial mutation when the main clip ignores its new start", async () => {
    const { video, audio } = host();
    Object.defineProperty(video[1], "start", { get: () => ({ ticks: String(10 * TICKS) }), set: () => {} });
    const result = await tools.slide_edit.handler({ node_id: "v1", offset_seconds: 0.5 }) as Result;
    expect(result).toMatchObject({ success: false, data: { verified: false, outcome: "committed_unverified", timelineChanged: true, rollbackPerformed: false, linkedPartnersEdited: [] } });
    expect(result.error).toContain("Do not retry");
    expect(result.data?.affectedPlacements).toEqual(expect.arrayContaining([
      expect.objectContaining({ nodeId: "v0", before: expect.any(String), after: expect.any(String) }),
      expect.objectContaining({ nodeId: "v1" }), expect.objectContaining({ nodeId: "v2" }),
    ]));
    expect(video[0].snapshot()[1]).toBe(10.52);
    expect(audio[0].snapshot()[1]).toBe(10);
  });

  it("reports partial mutation if a source setter throws after edge writes", async () => {
    const { video } = host();
    Object.defineProperty(video[0], "outPoint", { get: () => ({ ticks: String(10 * TICKS) }), set: () => { throw new Error("rejected source write"); } });
    await expect(tools.slide_edit.handler({ node_id: "v1", offset_seconds: 0.5 })).resolves.toMatchObject({ success: false, error: expect.stringContaining("rejected source write"), data: { outcome: "committed_unverified", timelineChanged: true } });
  });

  it("does not accept an unexpected center source-window change", async () => {
    const { video } = host();
    const setEnd = Object.getOwnPropertyDescriptor(video[1], "end")!.set!;
    const getEnd = Object.getOwnPropertyDescriptor(video[1], "end")!.get!;
    Object.defineProperty(video[1], "end", { get: getEnd, set(value: unknown) { setEnd.call(video[1], value); video[1].outPoint = { ticks: String(31 * TICKS) }; } });
    await expect(tools.slide_edit.handler({ node_id: "v1", offset_seconds: 0.5 })).resolves.toMatchObject({ success: false, data: { verified: false, outcome: "committed_unverified" } });
  });
});

describe("physical media bounds for adjacent edits (#718/#719)", () => {
  it("refuses a roll source end past the actual file duration before mutation", async () => {
    const { video, audio } = host();
    vi.mocked(probeMediaDurationTicks).mockResolvedValue(60 * 254016000000);
    const before = [...video, ...audio].map((clip) => clip.snapshot());
    video[1].inPoint = { ticks: String(39.8 * TICKS) };
    video[1].outPoint = { ticks: String(59.8 * TICKS) };
    const beforeAfterSetup = [...video, ...audio].map((clip) => clip.snapshot());
    await expect(tools.roll_edit.handler({ node_id: "v1", offset_seconds: 0.5 })).resolves.toMatchObject({ success: false, error: expect.stringContaining("exceed physical media duration") });
    expect([...video, ...audio].map((clip) => clip.snapshot())).toEqual(beforeAfterSetup);
    expect(before).not.toEqual(beforeAfterSetup);
  });
  it("refuses a slide when an existing neighbor is already past media end", async () => {
    const { video, audio } = host();
    vi.mocked(probeMediaDurationTicks).mockResolvedValue(20 * 254016000000);
    const before = [...video, ...audio].map((clip) => clip.snapshot());
    await expect(tools.slide_edit.handler({ node_id: "v1", offset_seconds: 0.5 })).resolves.toMatchObject({ success: false, error: expect.stringContaining("existing source window") });
    expect([...video, ...audio].map((clip) => clip.snapshot())).toEqual(before);
  });
  it("refuses unknown physical duration rather than treating it as unlimited", async () => {
    const { video, audio } = host();
    vi.mocked(probeMediaDurationTicks).mockResolvedValue(null);
    const before = [...video, ...audio].map((clip) => clip.snapshot());
    const result = await tools.roll_edit.handler({ node_id: "v1", offset_seconds: 0.5 }) as Result;
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("duration could not be verified"), data: { mutationOutcome: "not_applied", timelineChanged: false } });
    expect(mutationReceipt(false, result.data, { dispatched: true }, "roll_edit").outcome).toBe("not_applied");
    expect(mockedSendCommand).toHaveBeenCalledTimes(1);
    expect([...video, ...audio].map((clip) => clip.snapshot())).toEqual(before);
  });
  it("refuses a missing clip as not_applied before any host write", async () => {
    const { video, audio } = host();
    const before = [...video, ...audio].map((clip) => clip.snapshot());
    const result = await tools.roll_edit.handler({ node_id: "missing", offset_seconds: 0.5 }) as Result;
    expect(result).toMatchObject({ success: false, error: "Clip not found", data: { mutationOutcome: "not_applied", timelineChanged: false } });
    expect(mutationReceipt(false, result.data, { dispatched: true }, "roll_edit").outcome).toBe("not_applied");
    expect([...video, ...audio].map((clip) => clip.snapshot())).toEqual(before);
  });
  it.each(["roll_edit", "slide_edit"] as const)("refuses unsafe physical tick bounds before %s", async (tool) => {
    const { video, audio } = host();
    vi.mocked(probeMediaDurationTicks).mockResolvedValue(40000 * 254016000000);
    const before = [...video, ...audio].map((clip) => clip.snapshot());
    await expect(tools[tool].handler({ node_id: "v1", offset_seconds: 0.5 })).resolves.toMatchObject({ success: false, error: expect.stringContaining("duration could not be verified") });
    expect(mockedSendCommand).toHaveBeenCalledTimes(1);
    expect([...video, ...audio].map((clip) => clip.snapshot())).toEqual(before);
  });
  it("refuses source replacement after probing", async () => {
    const { video, audio } = host();
    const before = [...video, ...audio].map((clip) => clip.snapshot());
    vi.mocked(probeMediaDurationTicks).mockImplementation(async () => { video[1].projectItem.getMediaPath = () => "/replacement.mp4"; return 100 * 254016000000; });
    await expect(tools.slide_edit.handler({ node_id: "v1", offset_seconds: 0.5 })).resolves.toMatchObject({ success: false, error: expect.stringContaining("Media source changed") });
    expect([...video, ...audio].map((clip) => clip.snapshot())).toEqual(before);
  });
  it.each(["roll_edit", "slide_edit"] as const)("refuses a same-ID project switch during probing before %s mutates", async (tool) => {
    const { video, audio, context } = host();
    const before = [...video, ...audio].map((clip) => clip.snapshot());
    vi.mocked(probeMediaDurationTicks).mockImplementation(async () => {
      context.app.project = { ...context.app.project, documentID: "different-project" };
      return 100 * TICKS;
    });
    await expect(tools[tool].handler({ node_id: "v1", offset_seconds: 0.5 })).resolves.toMatchObject({ success: false, error: expect.stringContaining("Active project changed") });
    expect([...video, ...audio].map((clip) => clip.snapshot())).toEqual(before);
  });
  it("refuses an unreadable project identity before probing", async () => {
    const { video, audio, context } = host();
    const before = [...video, ...audio].map((clip) => clip.snapshot());
    Object.defineProperty(context.app.project, "documentID", { get: () => { throw new Error("unreadable document ID"); } });
    await expect(tools.slide_edit.handler({ node_id: "v1", offset_seconds: 0.5 })).resolves.toMatchObject({ success: false, error: expect.stringContaining("Project identity cannot be verified") });
    expect(probeMediaDurationTicks).not.toHaveBeenCalled();
    expect([...video, ...audio].map((clip) => clip.snapshot())).toEqual(before);
  });
  it.each(["roll_edit", "slide_edit"] as const)("refuses a whole-track move during probing before %s mutates", async (tool) => {
    const { video, audio, seq } = host();
    const before = [...video, ...audio].map((clip) => clip.snapshot());
    vi.mocked(probeMediaDurationTicks).mockImplementation(async () => {
      const tracks = seq.videoTracks as typeof seq.videoTracks & Record<number, typeof seq.videoTracks[0]>;
      tracks[1] = tracks[0]; tracks[0] = { transitions: { numItems: 0 }, clips: { numItems: 0 }, isLocked: () => false };
      tracks.numTracks = 2;
      return 100 * TICKS;
    });
    await expect(tools[tool].handler({ node_id: "v1", offset_seconds: 0.5 })).resolves.toMatchObject({ success: false, error: expect.stringContaining("track or collection position changed") });
    expect([...video, ...audio].map((clip) => clip.snapshot())).toEqual(before);
  });
  it("refuses an unchanged clip whose collection index changed during probing", async () => {
    const { video, audio } = host();
    const before = [...video, ...audio].map((clip) => clip.snapshot());
    const addition = makeClip("new-leading-clip", -2, -1, 0);
    vi.mocked(probeMediaDurationTicks).mockImplementation(async () => {
      if (video[0] !== addition) video.unshift(addition);
      return 100 * TICKS;
    });
    await expect(tools.slide_edit.handler({ node_id: "v1", offset_seconds: 0.5 })).resolves.toMatchObject({ success: false, error: expect.stringContaining("track or collection position changed") });
    expect([...video.slice(1), ...audio].map((clip) => clip.snapshot())).toEqual(before);
  });
  it("refuses changed placement after probing", async () => {
    const { video } = host();
    vi.mocked(probeMediaDurationTicks).mockImplementation(async () => { video[1].start = { ticks: String(11 * TICKS) }; return 100 * 254016000000; });
    await expect(tools.slide_edit.handler({ node_id: "v1", offset_seconds: 0.5 })).resolves.toMatchObject({ success: false, error: expect.stringContaining("placement or source window changed") });
    expect(video[0].snapshot()[1]).toBe(10);
  });
});

describe("exact physical source end", () => {
  it("does not allow a one-tick overrun under readback tolerance", async () => {
    const { video, audio } = host();
    vi.mocked(probeMediaDurationTicks).mockResolvedValue(60 * 254016000000);
    video[1].inPoint = { ticks: String(39.5 * TICKS + 1) };
    video[1].outPoint = { ticks: String(59.5 * TICKS + 1) };
    const before = [...video, ...audio].map((clip) => clip.snapshot());
    await expect(tools.roll_edit.handler({ node_id: "v1", offset_seconds: 0.5 })).resolves.toMatchObject({ success: false, error: expect.stringContaining("exceed physical media duration") });
    expect([...video, ...audio].map((clip) => clip.snapshot())).toEqual(before);
  });
});

describe("older normal-speed representation", () => {
  it("accepts 100 percent as normal speed", async () => {
    const { video, audio } = host();
    for (const clip of [...video, ...audio]) clip.getSpeed = () => 100;
    await expect(tools.slide_edit.handler({ node_id: "v1", offset_seconds: 0.5 })).resolves.toMatchObject({ success: true });
  });
});

describe("adjacent edits preserve validated linked membership", () => {
  const edit = (operation: string) => operation === "roll"
    ? tools.roll_edit.handler({ node_id: "v1", offset_seconds: 0.5 })
    : tools.slide_edit.handler({ node_id: "v1", offset_seconds: -0.5 });
  function observeWrites(clips: ReturnType<typeof makeClip>[]) {
    return clips.flatMap((clip) => [vi.spyOn(clip, "start", "set"), vi.spyOn(clip, "end", "set"), vi.spyOn(clip, "inPoint", "set"), vi.spyOn(clip, "outPoint", "set")]);
  }
  it.each(["roll", "slide"])("%s refuses unreadable initial linkage before probing or writing", async (operation) => {
    const { video, audio } = host();
    const writes = observeWrites([...video, ...audio]);
    video[1].getLinkedItems = () => { throw new Error("unreadable collection"); };
    expect(await edit(operation)).toMatchObject({ success: false, error: expect.stringContaining("Linked membership could not be read") });
    expect(probeMediaDurationTicks).not.toHaveBeenCalled();
    for (const write of writes) expect(write).not.toHaveBeenCalled();
  });
  it.each(["roll", "slide"])("%s treats null linkage as unlinked and leaves audio untouched", async (operation) => {
    const { video, audio } = host();
    for (const clip of video) clip.getLinkedItems = () => null;
    const beforeAudio = audio.map((clip) => clip.snapshot());
    const result = await edit(operation);
    expect(result).toMatchObject({ success: true });
    expect(audio.map((clip) => clip.snapshot())).toEqual(beforeAudio);
  });
  it.each(["roll", "slide"])("%s accepts the numeric 0 reverse state Premiere 25.2.3 returns", async (operation) => {
    const { video, audio } = host();
    for (const clip of [...video, ...audio]) clip.isSpeedReversed = (() => 0) as unknown as () => false;
    expect(await edit(operation)).toMatchObject({ success: true });
  });
  it.each(["roll", "slide"])("%s still refuses a reversed clip reported as 1", async (operation) => {
    const { video, audio } = host();
    const writes = observeWrites([...video, ...audio]);
    video[1].isSpeedReversed = (() => 1) as unknown as () => false;
    expect(await edit(operation)).toMatchObject({ success: false, error: expect.stringContaining("normal-speed") });
    for (const write of writes) expect(write).not.toHaveBeenCalled();
  });
  it.each(["roll", "slide"])("%s refuses unreadable second linkage before writing", async (operation) => {
    const { video, audio } = host();
    const writes = observeWrites([...video, ...audio]);
    const read = video[1].getLinkedItems;
    let calls = 0;
    video[1].getLinkedItems = () => { if (++calls === 2) throw new Error("collection became unreadable"); return read(); };
    expect(await edit(operation)).toMatchObject({ success: false, error: expect.stringContaining("Linked membership could not be read") });
    expect(calls).toBe(2);
    for (const write of writes) expect(write).not.toHaveBeenCalled();
  });
  it.each(["roll", "slide"])("%s refuses changed membership before writing", async (operation) => {
    const { video, audio } = host();
    const writes = observeWrites([...video, ...audio]);
    vi.mocked(probeMediaDurationTicks).mockImplementation(async () => { video[1].group = [video[1]]; return 100 * TICKS; });
    expect(await edit(operation)).toMatchObject({ success: false, error: expect.stringContaining("Linked membership changed") });
    for (const write of writes) expect(write).not.toHaveBeenCalled();
  });
  it.each(["roll", "slide"])("%s applies the cached partner set without a third linkage read", async (operation) => {
    const { video } = host();
    const read = video[1].getLinkedItems;
    let calls = 0;
    video[1].getLinkedItems = () => { if (++calls > 2) throw new Error("must use validated cache"); return read(); };
    expect(await edit(operation)).toMatchObject({ success: true, data: { linkedPartnersEdited: [{ nodeId: "a1", verified: true }] } });
    expect(calls).toBe(2);
  });
});


describe("trim/slip default linked coverage fails closed", () => {
  const edit = (operation: string, includeLinked = true) => operation === "trim"
    ? getTimelineTools(bridgeOptions).trim_clip.handler({ node_id: "v1", new_out_seconds: 29, include_linked: includeLinked })
    : tools.slip_edit.handler({ node_id: "v1", offset_seconds: 1, include_linked: includeLinked });
  const unreadable = [
    { name: "throwing accessor", read: () => { throw new Error("unreadable linkage"); } },
    { name: "undefined collection", read: () => undefined },
    { name: "missing count", read: () => ({}) },
    { name: "fractional count", read: () => ({ numItems: 1.5 }) },
    { name: "missing member", read: () => ({ numItems: 1 }) },
    { name: "missing member identity", read: () => ({ numItems: 1, 0: {} }) },
    { name: "unlocated member", read: () => ({ numItems: 1, 0: { nodeId: "missing" } }) },
  ];
  for (const operation of ["trim", "slip"]) {
    it.each(unreadable)(operation + " refuses $name with zero native writes", async ({ read }) => {
      const { video, audio } = host();
      const writes = [...video, ...audio].flatMap((clip) => [vi.spyOn(clip, "start", "set"), vi.spyOn(clip, "end", "set"), vi.spyOn(clip, "inPoint", "set"), vi.spyOn(clip, "outPoint", "set")]);
      video[1].getLinkedItems = read as typeof video[1]["getLinkedItems"];
      const result = await runWithUndoTracking(true, () => edit(operation)) as Result;
      expect(result).toMatchObject({
        success: false,
        error: expect.stringContaining("Linked membership could not be verified"),
        data: { mutationOutcome: "not_applied", timelineChanged: false, refusedBeforeChange: true },
      });
      expect(mutationReceipt(false, result.data, { dispatched: true }, operation === "trim" ? "trim_clip" : "slip_edit").outcome).toBe("not_applied");
      for (const write of writes) expect(write).not.toHaveBeenCalled();
    });
    it(operation + " treats a null linkage as an unlinked clip and edits it alone", async () => {
      const { video, audio } = host();
      const beforeAudio = audio[1].snapshot();
      video[1].getLinkedItems = () => null;
      expect(await edit(operation)).toMatchObject({ success: true, data: { linkedPartnersEdited: [] } });
      expect(audio[1].snapshot()).toEqual(beforeAudio);
    });
    it(operation + " keeps explicit include_linked false usable despite unreadable linkage", async () => {
      const { video, audio } = host();
      const beforeAudio = audio[1].snapshot();
      const read = vi.fn(() => { throw new Error("unreadable linkage"); });
      video[1].getLinkedItems = read;
      expect(await edit(operation, false)).toMatchObject({ success: true, data: { linkedPartnersEdited: [] } });
      expect(read).not.toHaveBeenCalled();
      expect(audio[1].snapshot()).toEqual(beforeAudio);
    });
  }
});


describe("native adjacent failure evidence classification", () => {
  it.each(["roll_edit", "slide_edit"] as const)("%s reports throw-before-first-write as not applied", async (operation) => {
    const { video } = host();
    const first = operation === "roll_edit" ? video[1] : video[0];
    const getter = Object.getOwnPropertyDescriptor(first, "end")!.get!;
    Object.defineProperty(first, "end", { get: getter, set: () => { throw new Error("before first write"); } });
    const result = await tools[operation].handler({ node_id: "v1", offset_seconds: 0.5 }) as Result;
    expect(result).toMatchObject({ success: false, data: { mutationAttempted: true, outcome: "not_applied", timelineChanged: false, contextStable: true, rollbackPerformed: false } });
    expect(result.error).toContain("before first write");
  });

  it.each(["roll_edit", "slide_edit"] as const)("%s retains an observed first edge write before a throw", async (operation) => {
    const { video } = host();
    const first = operation === "roll_edit" ? video[1] : video[0];
    const property = Object.getOwnPropertyDescriptor(first, "end")!;
    Object.defineProperty(first, "end", { get: property.get, set(value: unknown) { property.set!.call(first, value); throw new Error("after edge write"); } });
    const result = await tools[operation].handler({ node_id: "v1", offset_seconds: 0.5 }) as Result;
    expect(result).toMatchObject({ success: false, data: { mutationAttempted: true, outcome: "committed_unverified", timelineChanged: true, contextStable: true, rollbackPerformed: false } });
    expect(result.data?.affectedPlacements).toEqual(expect.arrayContaining([expect.objectContaining({ nodeId: first.nodeId, before: expect.any(String), after: expect.any(String) })]));
    expect(first.snapshot()[1]).toBe(operation === "roll_edit" ? 30.52 : 10.52);
  });

  it.each(["roll_edit", "slide_edit"] as const)("%s reports unreadable post-attempt clocks as unknown", async (operation) => {
    const { video } = host();
    const first = operation === "roll_edit" ? video[1] : video[0];
    const getter = Object.getOwnPropertyDescriptor(first, "end")!.get!;
    let attempted = false;
    Object.defineProperty(first, "end", { get() { if (attempted) throw new Error("clock unavailable"); return getter.call(first); }, set() { attempted = true; throw new Error("native attempt failed"); } });
    await expect(tools[operation].handler({ node_id: "v1", offset_seconds: 0.5 })).resolves.toMatchObject({ success: false, data: { mutationAttempted: true, outcome: "failed", mutationOutcome: "unknown", timelineChanged: null, contextStable: true } });
  });

  it.each(["roll_edit", "slide_edit"] as const)("%s reports a project switch during a throwing write as unknown", async (operation) => {
    const { video, context } = host();
    const first = operation === "roll_edit" ? video[1] : video[0];
    const getter = Object.getOwnPropertyDescriptor(first, "end")!.get!;
    Object.defineProperty(first, "end", { get: getter, set() { context.app.project = { ...context.app.project, documentID: "other-project" }; throw new Error("project switched during native write"); } });
    await expect(tools[operation].handler({ node_id: "v1", offset_seconds: 0.5 })).resolves.toMatchObject({ success: false, data: { mutationAttempted: true, outcome: "failed", mutationOutcome: "unknown", timelineChanged: null, contextStable: false } });
  });
});

describe("existing terminal frame padding", () => {
  function padded(over = 0.015) {
    const h = host({ frameTicks: TICKS * 1001 / 30000 });
    for (const clips of [h.video, h.audio]) {
      const edges = [0, 3.003, 5.005, 15 + over];
      clips.forEach((clip, k) => {
        clip.start = { ticks: String(Math.round(edges[k] * TICKS)) };
        clip.end = { ticks: String(Math.round(edges[k + 1] * TICKS)) };
        clip.inPoint = { ticks: String(Math.round(edges[k] * TICKS)) };
        clip.outPoint = { ticks: String(Math.round(edges[k + 1] * TICKS)) };
      });
    }
    vi.mocked(probeMediaDurationTicks).mockResolvedValue(15 * TICKS);
    return h;
  }
  it("rolls a neighbour of a padded media end without extending that end", async () => {
    const h = padded();
    expect(await tools.roll_edit.handler({ node_id: "v1", offset_seconds: 0.5005 })).toMatchObject({ success: true });
    expect(ticksOf(h.video[2].outPoint)).toBe(3814050240000);
  });
  it.each(["slip", "trim", "duration"])("allows %s to shorten inside the existing padding", async kind => {
    padded(); const timeline = getTimelineTools(bridgeOptions);
    const r = kind === "slip" ? await tools.slip_edit.handler({ node_id: "v2", offset_seconds: -0.5005 }) : kind === "trim" ? await timeline.trim_clip.handler({ node_id: "v2", new_in_seconds: 5.5055 }) : await timeline.set_clip_duration.handler({ node_id: "v2", duration_seconds: 9.009 });
    expect(r, JSON.stringify(r)).toMatchObject({ success: true });
  });
  it("slides next to padding without increasing the following Out", async () => {
    const h = padded();
    expect(await tools.slide_edit.handler({ node_id: "v1", offset_seconds: 0.5005 })).toMatchObject({ success: true });
    expect(ticksOf(h.video[2].outPoint)).toBe(3814050240000);
  });
  it.each([1001 / 30000, 2 * 1001 / 30000])("refuses an existing overshoot of %s seconds before any edit", async over => {
    const h = padded(over), before = h.video.map(c => c.snapshot());
    const r = await tools.roll_edit.handler({ node_id: "v1", offset_seconds: 0.5005 });
    expect(r).toMatchObject({ success: false, error: expect.stringMatching(/existing.*over.*ticks/i) });
    expect(h.video.map(c => c.snapshot())).toEqual(before);
  });
  it.each(["slip", "trim", "duration"])("refuses a %s proposal beyond the host's existing Out", async kind => {
    const h = padded(), before = h.video.map(c => c.snapshot()), timeline = getTimelineTools(bridgeOptions);
    const r = kind === "slip" ? await tools.slip_edit.handler({ node_id: "v2", offset_seconds: 1001 / 30000 }) : kind === "trim" ? await timeline.trim_clip.handler({ node_id: "v2", new_out_seconds: 15.015 + 1001 / 30000 }) : await timeline.set_clip_duration.handler({ node_id: "v2", duration_seconds: 10.01 + 1001 / 30000 });
    expect(r).toMatchObject({ success: false, error: expect.stringMatching(/proposed.*over.*ticks/i) });
    expect(h.video.map(c => c.snapshot())).toEqual(before);
  });
  it("refuses padding when the sequence frame grid is unreadable", async () => {
    const h = padded(); h.seq.timebase = "unreadable";
    expect(await tools.roll_edit.handler({ node_id: "v1", offset_seconds: 0.5005 })).toMatchObject({ success: false, error: expect.stringMatching(/frame grid/i) });
  });

  it.each(["roll_edit", "slide_edit"] as const)("%s names the missing source when the incoming clip starts at its media start", async (operation) => {
    const { video, audio } = host();
    for (const clip of [video[2], audio[2]]) { clip.inPoint = { ticks: String(0.4 * TICKS) }; clip.outPoint = { ticks: String(30.4 * TICKS) }; }
    const before = [...video, ...audio].map((clip) => clip.snapshot());
    const result = await runWithUndoTracking(true, () => tools[operation].handler({ node_id: "v1", offset_seconds: -1 })) as Result;
    expect(result.success).toBe(false);
    expect(result.error).toContain("v2 has only 0.4s of unused source before its current In");
    expect(result.error).toContain("needs 1s");
    expect(result.error).not.toContain("tick value");
    expect(result.data).toMatchObject({ mutationOutcome: "not_applied" });
    expect([...video, ...audio].map((clip) => clip.snapshot())).toEqual(before);
  });
});

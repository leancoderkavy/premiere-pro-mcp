import { beforeEach, describe, expect, it, vi } from "vitest";
import { runInNewContext } from "node:vm";
import { getHelpersSource } from "../../src/bridge/script-builder.js";
import type { BridgeOptions } from "../../src/bridge/file-bridge.js";

vi.mock("../../src/bridge/file-bridge.js", () => ({
  sendCommand: vi.fn().mockResolvedValue({ success: true, data: {} }),
  sendRawCommand: vi.fn().mockResolvedValue({ success: true, data: {} }),
  getTempDir: vi.fn().mockReturnValue("/tmp/test"),
  cleanupTempDir: vi.fn(),
}));

import { sendCommand } from "../../src/bridge/file-bridge.js";
import { getSourceMonitorTools } from "../../src/tools/source-monitor.js";

const mockedSendCommand = vi.mocked(sendCommand);
const tools = getSourceMonitorTools({ tempDir: "/tmp/source-monitor", timeoutMs: 5000 } as BridgeOptions);
const TICKS = 254016000000;
type Item = { nodeId: string; name: string; type: number };

beforeEach(() => vi.clearAllMocks());

type Placement = { item: Item; startTicks: number; inTicks?: number };

/**
 * Source Monitor as measured on Premiere 25.2.3: opening pushes a clip,
 * closeClip shows the previously opened one, closeAllClips empties it.
 */
function host(options: { ignoreOpen?: boolean; ignoreClose?: boolean; ignoreOverwrite?: boolean; dropAudio?: boolean; videoTracks?: number; audioTracks?: number; playheadSeconds?: number; replaceExisting?: boolean; unreadablePlacement?: boolean; splitMarks?: { videoIn: number; audioIn: number } } = {}) {
  const items: Item[] = [
    { nodeId: "a1", name: "mono-440.wav", type: 1 },
    { nodeId: "v1", name: "CCI DAY 1.mp4", type: 1 },
  ];
  // Split marks: picture and sound each run 2 s from their own In.
  const split = options.splitMarks;
  const mediaIn = (item: Item, mediaType?: number) => {
    if (!split || item.nodeId !== "v1") return { ticks: "0" };
    return { ticks: String((mediaType === 2 ? split.audioIn : split.videoIn) * TICKS) };
  };
  const mediaOut = (item: Item, mediaType?: number) => {
    if (item.nodeId === "a1") return { ticks: mediaType === 1 ? "0" : String(2 * TICKS) };
    return { ticks: String(Number(mediaIn(item, mediaType).ticks) + 2 * TICKS) };
  };
  for (const item of items) {
    Object.assign(item, {
      getInPoint: (mediaType?: number) => mediaIn(item, mediaType),
      getOutPoint: (mediaType?: number) => mediaOut(item, mediaType),
    });
  }
  const opened: Item[] = [];
  const track = () => {
    const placements: Placement[] = [];
    const place = (item: Item, startTicks: number, inTicks?: number) => {
      if (options.replaceExisting && placements.length) placements[0] = { item, startTicks, inTicks: inTicks ?? 2 * TICKS };
      else placements.push({ item, startTicks, inTicks });
    };
    return {
      placements,
      place,
      overwriteClip: (item: Item, time: string | { ticks: string }) => {
        if (options.ignoreOverwrite) return;
        place(item, Number(typeof time === "string" ? time : time.ticks));
      },
      clips: new Proxy({}, {
        get: (_t, key) => key === "numItems"
          ? placements.length
          : (placements[Number(key)] && { nodeId: `clip-${Number(key)}`, projectItem: placements[Number(key)].item, end: { ticks: String(placements[Number(key)].startTicks + 2 * TICKS) }, outPoint: { ticks: String((placements[Number(key)].inTicks ?? 0) + 2 * TICKS) }, start: { ticks: String(placements[Number(key)].startTicks) }, get inPoint() { if (options.unreadablePlacement) throw new Error("unreadable"); return { ticks: String(placements[Number(key)].inTicks ?? 0) }; } }),
      }),
    };
  };
  const video = Array.from({ length: options.videoTracks ?? 1 }, track);
  const audio = Array.from({ length: options.audioTracks ?? 1 }, track);
  const playerTicks = Math.round((options.playheadSeconds ?? 5) * TICKS);
  const seq = {
    timebase: String(TICKS / 25),
    videoTracks: Object.assign({ numTracks: video.length }, video),
    audioTracks: Object.assign({ numTracks: audio.length }, audio),
    getPlayerPosition: () => ({ ticks: String(playerTicks) }),
    overwriteClip: (item: Item, ticks: string, v: number, a: number) => {
      if (options.ignoreOverwrite) return;
      // Premiere starts the stream with the earlier In at the playhead (live 26.5.2).
      const videoOffset = split ? Math.max(0, split.videoIn - split.audioIn) * TICKS : 0;
      const audioOffset = split ? Math.max(0, split.audioIn - split.videoIn) * TICKS : 0;
      video[v].place(item, Number(ticks) + videoOffset);
      if (!options.dropAudio) audio[a].place(item, Number(ticks) + audioOffset);
    },
  };
  function Time(this: { ticks: string }) { this.ticks = "0"; }
  const sourceMonitor = {
    openProjectItem: (item: Item) => { if (!item) throw new Error("crash"); if (!options.ignoreOpen) opened.push(item); return true; },
    getProjectItem: () => opened[opened.length - 1] ?? null,
    closeClip: () => { if (!options.ignoreClose) opened.pop(); return true; },
    closeAllClips: () => { if (!options.ignoreClose) opened.length = 0; return true; },
  };
  const rootItem = { children: Object.assign({ numItems: items.length }, items) };
  mockedSendCommand.mockImplementation(async (script: string) =>
    JSON.parse(String(runInNewContext(`${getHelpersSource()}\n${script}`, { Time, app: { project: { rootItem, activeSequence: seq }, sourceMonitor } }))));
  return { opened, video, audio, sourceMonitor };
}

describe("open and close read the Source Monitor back", () => {
  it("open_in_source confirms the clip now showing", async () => {
    host();
    await expect(tools.open_in_source.handler({ item_id: "a1" })).resolves.toMatchObject({ success: true, data: { verified: true, item: "mono-440.wav", nodeId: "a1" } });
  });

  it("open_in_source fails when Premiere does not show the clip", async () => {
    host({ ignoreOpen: true });
    await expect(tools.open_in_source.handler({ item_id: "a1" })).resolves.toMatchObject({ success: false, error: expect.stringContaining("did not show mono-440.wav") });
  });

  it("open_in_source refuses a missing item without calling Premiere", async () => {
    const state = host();
    await expect(tools.open_in_source.handler({ item_id: "nope" })).resolves.toMatchObject({ success: false, error: "Project item not found" });
    expect(state.opened).toEqual([]);
  });

  it("close_source_monitor names the clip it closed and the one now showing", async () => {
    host();
    await tools.open_in_source.handler({ item_id: "a1" });
    await tools.open_in_source.handler({ item_id: "v1" });
    await expect(tools.close_source_monitor.handler()).resolves.toMatchObject({ success: true, data: { item: "CCI DAY 1.mp4", nowShowing: "mono-440.wav" } });
  });

  it("close_source_monitor fails when nothing is open or the clip stays", async () => {
    host();
    await expect(tools.close_source_monitor.handler()).resolves.toMatchObject({ success: false, error: "No clip open in Source Monitor" });
    host({ ignoreClose: true });
    await tools.open_in_source.handler({ item_id: "a1" });
    await expect(tools.close_source_monitor.handler()).resolves.toMatchObject({ success: false, error: expect.stringContaining("still shows mono-440.wav") });
  });

  it("close_all_source_clips verifies the monitor is empty", async () => {
    host();
    await tools.open_in_source.handler({ item_id: "a1" });
    await expect(tools.close_all_source_clips.handler()).resolves.toMatchObject({ success: true, data: { verified: true } });
    host({ ignoreClose: true });
    await tools.open_in_source.handler({ item_id: "a1" });
    await expect(tools.close_all_source_clips.handler()).resolves.toMatchObject({ success: false });
  });
});

describe("unreadable Source Monitor state", () => {
  it.each([false, ""])("does not certify an invalid empty-monitor state %s", async (value) => {
    const state = host();
    state.sourceMonitor.getProjectItem = (() => value) as typeof state.sourceMonitor.getProjectItem;
    await expect(tools.close_all_source_clips.handler()).resolves.toMatchObject({ success: false, data: { outcome: "committed_unverified", verified: false } });
  });

  it.each(["open", "close", "closeAll"])("does not verify %s when post-read throws", async (operation) => {
    const state = host();
    await tools.open_in_source.handler({ item_id: "a1" });
    const originalRead = state.sourceMonitor.getProjectItem;
    let calls = 0;
    state.sourceMonitor.getProjectItem = () => {
      calls++;
      if (operation === "close" && calls === 1) return originalRead();
      throw new Error("unavailable");
    };
    const result = operation === "open" ? await tools.open_in_source.handler({ item_id: "v1" })
      : operation === "close" ? await tools.close_source_monitor.handler()
      : await tools.close_all_source_clips.handler();
    expect(result).toMatchObject({ success: false, data: { outcome: "committed_unverified", verified: false, sourceMonitorChanged: null } });
  });

  it("refuses close when the pre-read throws", async () => {
    const state = host();
    await tools.open_in_source.handler({ item_id: "a1" });
    state.sourceMonitor.getProjectItem = () => { throw new Error("unavailable"); };
    await expect(tools.close_source_monitor.handler()).resolves.toMatchObject({ success: false, error: expect.stringContaining("no close was attempted") });
    expect(state.opened).toHaveLength(1);
  });
});

describe("overwrite_from_source verifies the placement", () => {
  it("does not certify an overwrite when placement metadata cannot be read", async () => {
    host({ unreadablePlacement: true });
    await tools.open_in_source.handler({ item_id: "v1" });
    await expect(tools.overwrite_from_source.handler({})).resolves.toMatchObject({ success: false, data: { outcome: "committed_unverified", verified: false, timelineChanged: null } });
  });

  it("verifies a replacement of the same source at the same cut with different source timing", async () => {
    const state = host({ replaceExisting: true });
    await tools.open_in_source.handler({ item_id: "v1" });
    const item = state.opened[0];
    state.video[0].placements.push({ item, startTicks: 5 * TICKS, inTicks: TICKS });
    await expect(tools.overwrite_from_source.handler({})).resolves.toMatchObject({ success: true, data: { verified: true } });
  });

  it("reports a verified placement at the playhead", async () => {
    const state = host();
    await tools.open_in_source.handler({ item_id: "v1" });
    await expect(tools.overwrite_from_source.handler({})).resolves.toMatchObject({
      success: true,
      data: { verified: true, item: "CCI DAY 1.mp4", atSeconds: 5, placedOnVideoTrack: true, placedOnAudioTrack: true },
    });
    expect(state.video[0].placements).toHaveLength(1);
  });

  it.each([
    ["sound", { videoIn: 5, audioIn: 7 }, { video: 5, audio: 7 }],
    ["picture", { videoIn: 7, audioIn: 3 }, { video: 9, audio: 5 }],
  ])("verifies split marks with the %s marked later at its own offset", async (_later, splitMarks, starts) => {
    const state = host({ splitMarks });
    await tools.open_in_source.handler({ item_id: "v1" });
    await expect(tools.overwrite_from_source.handler({})).resolves.toMatchObject({ success: true, data: { verified: true, placedOnVideoTrack: true, placedOnAudioTrack: true } });
    expect(state.video[0].placements[0].startTicks).toBe(starts.video * TICKS);
    expect(state.audio[0].placements[0].startTicks).toBe(starts.audio * TICKS);
  });

  it("does not verify split marks when the later sound never lands", async () => {
    host({ splitMarks: { videoIn: 5, audioIn: 7 }, dropAudio: true });
    await tools.open_in_source.handler({ item_id: "v1" });
    await expect(tools.overwrite_from_source.handler({})).resolves.toMatchObject({ success: false, error: expect.stringContaining("did not place the clip's audio"), data: { missingStreams: ["audio"] } });
  });

  it("fails when Premiere places nothing", async () => {
    host({ ignoreOverwrite: true });
    await tools.open_in_source.handler({ item_id: "v1" });
    await expect(tools.overwrite_from_source.handler({})).resolves.toMatchObject({ success: false, error: expect.stringContaining("no verifiable new placement") });
  });

  it("does not verify an A/V overwrite that lands picture without sound", async () => {
    host({ dropAudio: true });
    await tools.open_in_source.handler({ item_id: "v1" });
    await expect(tools.overwrite_from_source.handler({})).resolves.toMatchObject({
      success: false,
      error: expect.stringContaining("audio"),
      data: { outcome: "committed_unverified", verified: false, timelineChanged: true, placedOnVideoTrack: true, placedOnAudioTrack: false, missingStreams: ["audio"] },
    });
  });

  it("refuses an out-of-range or invalid track before writing", async () => {
    const state = host({ videoTracks: 2, audioTracks: 1 });
    await tools.open_in_source.handler({ item_id: "v1" });
    await expect(tools.overwrite_from_source.handler({ audio_track_index: 3 })).resolves.toMatchObject({ success: false, error: expect.stringContaining("Audio track index 3 is out of range") });
    await expect(tools.overwrite_from_source.handler({ video_track_index: 1.5 })).resolves.toMatchObject({ success: false, error: expect.stringContaining("non-negative integers") });
    expect(state.video[0].placements).toHaveLength(0);
  });

  it("does not overwrite V0 when the Source Monitor item is audio-only", async () => {
    const state = host();
    const keep = { nodeId: "keep", name: "title.png", type: 1 } as Item;
    state.video[0].placements.push({ item: keep, startTicks: 5 * TICKS });
    await tools.open_in_source.handler({ item_id: "a1" });
    await expect(tools.overwrite_from_source.handler({})).resolves.toMatchObject({
      success: true,
      data: { verified: true, placedOnVideoTrack: false, placedOnAudioTrack: true },
    });
    expect(state.video[0].placements).toEqual([expect.objectContaining({ item: expect.objectContaining({ nodeId: "keep" }) })]);
    expect(state.audio[0].placements).toHaveLength(1);
  });
});

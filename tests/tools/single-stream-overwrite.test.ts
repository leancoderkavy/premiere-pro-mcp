import { beforeEach, describe, expect, it, vi } from "vitest";
import { createContext, runInContext } from "node:vm";
import { parse } from "acorn";

vi.mock("../../src/bridge/file-bridge.js", () => ({ sendCommand: vi.fn() }));

import { sendCommand } from "../../src/bridge/file-bridge.js";
import { getHelpersSource } from "../../src/bridge/script-builder.js";
import { runWithUndoTracking } from "../../src/bridge/undo-tracking.js";
import { getAdvancedTools } from "../../src/tools/advanced.js";
import { mutationReceipt } from "../../src/workflows/mutation-receipt.js";

const T = 254016000000;
const sent = vi.mocked(sendCommand);
type Clip = { nodeId: string; from: number; to: number; source: string; [key: string]: unknown };
type Result = { success: boolean; error?: string; data?: Record<string, any> };

const at = (seconds: number) => ({ ticks: String(Math.round(seconds * T)), seconds });

/** Tracks behave like Premiere: an overwrite places both streams and cuts whatever is under them. */
function host(options: { video?: Array<Array<[number, number]>>; audio?: Array<Array<[number, number]>>; picture?: [number, number]; sound?: [number, number]; audioClips?: number | null; removeFails?: boolean; collateral?: boolean; extra?: boolean; short?: boolean; unreadable?: boolean; transitions?: Record<string, Array<[number, number]> | null>; metadata?: string } = {}) {
  const { picture = [0, 4], sound = [0, 4], audioClips = 1 } = options;
  let next = 0;
  const lists: { video: Clip[][]; audio: Clip[][] } = { video: [], audio: [] };
  const make = (list: Clip[], from: number, to: number, source: string, inside = 0): Clip => {
    const clip: Clip = {
      nodeId: `c${next++}`, from, to, source, projectItem: { nodeId: source },
      get start() { return at(clip.from); }, get end() { return at(clip.to); },
      inPoint: at(inside), outPoint: at(inside + to - from),
      remove: vi.fn(() => { if (options.removeFails) throw new Error("locked"); list.splice(list.indexOf(clip), 1); }),
    };
    return clip;
  };
  const overwrite = (list: Clip[], from: number, to: number, inside: number) => {
    for (const clip of [...list]) {
      if (clip.from >= to || clip.to <= from) continue;
      if (clip.to > to) list.push(make(list, to, clip.to, clip.source));
      if (clip.from < from) clip.to = from; else list.splice(list.indexOf(clip), 1);
    }
    list.push(make(list, from, to, "item", inside));
  };
  const collection = (list: unknown[]) => new Proxy({}, { get: (_target, key) => (key === "numItems" || key === "numTracks" ? list.length : list[Number(key)]) });
  const locked = new Set<string>();
  const transitionsOn = (track: string) => {
    const spans = options.transitions?.[track];
    return spans === null ? undefined : collection((spans ?? []).map(([a, b]) => ({ start: at(a), end: at(b) })));
  };
  const tracks = (kind: "video" | "audio") => collection(lists[kind].map((list, index) => ({
    clips: collection(list), transitions: transitionsOn(`${kind}${index}`), isLocked: () => locked.has(`${kind}${index}`),
    overwriteClip: vi.fn((_item: unknown, time: { ticks: string }) => { const start = Number(time.ticks) / T; const [a, b] = kind === "video" ? picture : sound; overwrite(list, start, start + b - a, a); }),
  })));
  for (const kind of ["video", "audio"] as const) lists[kind] = (options[kind] ?? [[], [], []]).map((spans) => { const list: Clip[] = []; for (const [a, b] of spans) list.push(make(list, a, b, "other")); return list; });
  const item: Record<string, unknown> = {
    nodeId: "item", name: "Interview",
    getInPoint: (kind: number) => { if (options.unreadable) throw new Error("no"); return at((kind === 1 ? picture : sound)[0]); },
    getOutPoint: (kind: number) => at((kind === 1 ? picture : sound)[1]),
    ...(options.metadata ? { getProjectMetadata: () => options.metadata } : {}),
    getAudioChannelMapping: audioClips === null ? undefined : { audioClipsNumber: audioClips },
  };
  const overwriteClip = vi.fn((_item: unknown, time: string, v: number, a: number) => {
    const start = Number(time) / T;
    overwrite(lists.video[v], start, start + picture[1] - picture[0], picture[0]);
    for (let n = 0; n < (audioClips ?? 1); n++) overwrite(lists.audio[a + n], start, start + sound[1] - sound[0], sound[0]);
    if (options.extra) lists.audio[2].push(make(lists.audio[2], 9, 13, "item"));
    if (options.short) lists.video[v][0].to = start + 1;
    if (options.collateral) lists.audio[0][0].to -= 1;
  });
  const seq = { sequenceID: "seq", timebase: String(T / 25), videoTracks: tracks("video"), audioTracks: tracks("audio"), overwriteClip };
  const app = { project: { documentID: "p", activeSequence: seq, rootItem: { children: { numItems: 1, 0: item } } }, enableQE() {} };
  const context = createContext({ app, Time: function (this: { ticks: string }) { this.ticks = "0"; }, $: { os: "Macintosh", global: {} } });
  runInContext(getHelpersSource(), context);
  sent.mockImplementation(async (script) => { parse(script, { ecmaVersion: 3 }); return JSON.parse(String(runInContext(script, context))); });
  const spans = (kind: "video" | "audio") => lists[kind].map((list) => [...list].sort((a, b) => a.from - b.from).map((clip) => `${clip.source}:${clip.from}-${clip.to}`));
  return { spans, overwriteClip, locked };
}
const run = (args: Record<string, unknown>) => runWithUndoTracking(true, () => getAdvancedTools({}).overwrite_clip.handler({ item_id: "item", ...args } as never)) as Promise<Result>;

beforeEach(() => { sent.mockReset(); });

describe("overwrite_clip streams", () => {
  it("leaves unexpected same-source clips outside the parking range alone", async () => {
    const h = host({ extra: true });
    const result = await run({ start_seconds: 2, streams: "video" });
    expect(h.spans("audio")[2]).toEqual(["item:9-13"]);
    expect(result).toMatchObject({ success: false, data: { outcome: "committed_unverified" } });
  });

  it("does not verify a one-second placement for a four-second item", async () => {
    host({ short: true });
    expect(await run({ start_seconds: 2, streams: "video" })).toMatchObject({ success: false, data: { outcome: "committed_unverified" } });
  });

  it("skips tracks with reversed transition bounds", async () => {
    const h = host({ transitions: { audio0: [[7, 1]] } });
    await run({ start_seconds: 2, streams: "video" });
    expect(h.overwriteClip).toHaveBeenCalledWith(expect.anything(), expect.any(String), 0, 1);
  });

  it("places only the picture and leaves the sound under it alone", async () => {
    const h = host({ video: [[[0, 10]], []], audio: [[[0, 10]], []] });
    const result = await run({ start_seconds: 2, streams: "video" });
    expect(result).toMatchObject({ success: true, data: { verified: true, streams: "video", trackIndex: 0, audioTrackIndex: null, otherTracksUnchanged: true, placedClips: [{ trackType: "video", trackIndex: 0, startSeconds: 2, endSeconds: 6 }] } });
    expect(h.spans("video")).toEqual([["other:0-2", "item:2-6", "other:6-10"], []]);
    expect(h.spans("audio")).toEqual([["other:0-10"], []]);
    expect(h.overwriteClip).toHaveBeenCalledWith(expect.anything(), String(2 * T), 0, 1);
    expect(mutationReceipt(true, result.data, { dispatched: true }, "overwrite_clip").outcome).toBe("verified");
  });

  it("places only the sound and leaves the picture above it alone", async () => {
    const h = host({ video: [[[0, 10]], []], audio: [[[0, 10]], []] });
    const result = await run({ start_seconds: 2, streams: "audio", audio_track_index: 1 });
    expect(result).toMatchObject({ success: true, data: { verified: true, streams: "audio", trackIndex: null, audioTrackIndex: 1 } });
    expect(h.spans("video")).toEqual([["other:0-10"], []]);
    expect(h.spans("audio")).toEqual([["other:0-10"], ["item:2-6"]]);
  });

  it("chooses a free audio track for sound with auto_empty", async () => {
    const h = host({ audio: [[[0, 3]], [[5, 9]], []] });
    expect(await run({ start_seconds: 2, streams: "audio", audio_track_index: "auto_empty" })).toMatchObject({ success: true, data: { audioTrackIndex: 2, audioTrackAutoSelected: true } });
    expect(h.spans("audio")).toEqual([["other:0-3"], ["other:5-9"], ["item:2-6"]]);
  });

  it("uses enough free tracks for sound that spans several", async () => {
    const h = host({ audio: [[], [[0, 10]], [], []], audioClips: 2 });
    expect(await run({ start_seconds: 2, streams: "video" })).toMatchObject({ success: true });
    expect(h.overwriteClip).toHaveBeenCalledWith(expect.anything(), expect.any(String), 0, 2);
    expect(h.spans("audio")).toEqual([[], ["other:0-10"], [], []]);
  });

  it("uses clips that end or start exactly at the range as free", async () => {
    const h = host({ audio: [[[0, 2], [6, 9]]] });
    expect(await run({ start_seconds: 2, streams: "video" })).toMatchObject({ success: true });
    expect(h.spans("audio")).toEqual([["other:0-2", "other:6-9"]]);
  });

  it.each([
    ["reaches into the range", { audio0: [[1.8, 2.2]] }, 1],
    ["ends where the range starts", { audio0: [[1.6, 2]] }, 0],
    ["cannot be read", { audio0: null }, 1],
  ] as Array<[string, Record<string, Array<[number, number]> | null>, number]>)("picks a parking track with transitions in mind when one %s", async (_label, transitions, expected) => {
    const h = host({ audio: [[[0, 2]], []], transitions });
    expect(await run({ start_seconds: 2, streams: "video" })).toMatchObject({ success: true });
    expect(h.overwriteClip).toHaveBeenCalledWith(expect.anything(), expect.any(String), 0, expected);
  });

  it("refuses when the only free track has a transition in the range", async () => {
    const h = host({ audio: [[[0, 2]]], transitions: { audio0: [[1.8, 2.2]] } });
    expect(await run({ start_seconds: 2, streams: "video" })).toMatchObject({ success: false, data: { code: "NO_EMPTY_AUDIO_TRACK", mutationOutcome: "not_applied" } });
    expect(h.overwriteClip).not.toHaveBeenCalled();
  });

  it("reports a source In that Premiere moved to a frame", async () => {
    // A sample-cut audio subclip: stored In 4 s + 13425 samples at 48 kHz.
    const point = (name: string, time: string) => `<x:Column.Intrinsic.${name}><rdf:value>${time}</rdf:value><x:frame_rate>10160640000</x:frame_rate></x:Column.Intrinsic.${name}>`;
    const metadata = `<x:Column.Intrinsic.MediaTimebase>48000 Hz</x:Column.Intrinsic.MediaTimebase>${point("AudioInPoint", "00:00:04:13425")}${point("AudioOutPoint", "00:00:08:13424")}`;
    host({ picture: [0, 0], sound: [4.25, 8.25], metadata });
    const result = await run({ streams: "audio" });
    expect(result).toMatchObject({ success: true, data: { verified: true, sourceInShift: { stream: "audio", placedInSeconds: 4.25 }, note: expect.stringContaining("30 ms earlier") } });
    host({ picture: [0, 0], sound: [4 + 13425 / 48000, 8 + 13425 / 48000], metadata });
    expect((await run({ streams: "audio" })).data).not.toHaveProperty("sourceInShift");
  });

  it("places a silent item's picture without needing an audio track", async () => {
    const h = host({ sound: [0, 0], audio: [[[0, 10]]] });
    expect(await run({ start_seconds: 2, streams: "video" })).toMatchObject({ success: true, data: { verified: true } });
    expect(h.overwriteClip).not.toHaveBeenCalled();
    expect(h.spans("audio")).toEqual([["other:0-10"]]);
  });

  it.each([
    ["no free audio track", { audio: [[[0, 3]], [[5, 9]]] }, { streams: "video" }, "none"],
    ["no free video track", { video: [[[0, 10]]] }, { streams: "audio" }, "none"],
    ["different In points", { sound: [1, 4] }, { streams: "video" }, "different In points"],
    ["an item without sound", { sound: [0, 0] }, { streams: "audio" }, "has no audio"],
    ["unreadable marks", { unreadable: true }, { streams: "video" }, "did not report"],
    ["an unreadable audio layout", { audioClips: null }, { streams: "video" }, "how many audio tracks"],
    ["a missing track", {}, { streams: "video", track_index: 9 }, "but the sequence has 3"],
  ] as Array<[string, Parameters<typeof host>[0], Record<string, unknown>, string]>)("refuses %s before any change", async (_label, options, args, message) => {
    const h = host(options);
    const before = [h.spans("video"), h.spans("audio")];
    const result = await run({ start_seconds: 2, ...args });
    expect(result).toMatchObject({ success: false, error: expect.stringContaining(message), data: { mutationOutcome: "not_applied", timelineChanged: false } });
    expect(h.overwriteClip).not.toHaveBeenCalled();
    expect([h.spans("video"), h.spans("audio")]).toEqual(before);
  });

  it("refuses a locked receiving track and skips a locked spare one", async () => {
    const h = host();
    h.locked.add("audio0");
    expect(await run({ streams: "video" })).toMatchObject({ success: true });
    expect(h.overwriteClip).toHaveBeenCalledWith(expect.anything(), expect.any(String), 0, 1);
    h.locked.add("video1");
    expect(await run({ streams: "video", track_index: 1 })).toMatchObject({ success: false, error: expect.stringContaining("Video track 1 is locked"), data: { mutationOutcome: "not_applied" } });
  });

  it("names the clips left behind when the unwanted stream cannot be removed", async () => {
    host({ removeFails: true });
    const result = await run({ streams: "video" });
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("could not be removed (Error: locked)"), data: { outcome: "committed_unverified", leftoverClips: [{ trackType: "audio", trackIndex: 0 }] } });
    expect(result.data?.mutationOutcome).not.toBe("not_applied");
  });

  it("does not verify when another clip changed", async () => {
    host({ audio: [[[20, 30]], []], collateral: true });
    expect(await run({ streams: "video" })).toMatchObject({ success: false, error: expect.stringContaining("other tracks changed"), data: { outcome: "committed_unverified", otherTracksUnchanged: false } });
  });

  it.each([
    [{ streams: "picture" }, "streams must be"],
    [{ streams: "video", audio_track_index: 1 }, "audio_track_index"],
    [{ streams: "audio", track_index: 1 }, "track_index"],
  ])("rejects %j before reaching Premiere", async (args, message) => {
    host();
    expect(await run(args)).toMatchObject({ success: false, error: expect.stringContaining(message) });
    expect(sent).not.toHaveBeenCalled();
  });

  it("keeps placing both streams by default", async () => {
    const h = host({ audio: [[[0, 10]]] });
    expect(await run({ start_seconds: 2, streams: "both" })).toMatchObject({ success: true, data: { placedOnVideoTrack: true, placedOnAudioTrack: true } });
    expect(h.spans("audio")).toEqual([["other:0-2", "item:2-6", "other:6-10"]]);
  });
});

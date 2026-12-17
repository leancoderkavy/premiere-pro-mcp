import { describe, expect, it } from "vitest";
import { buildCmx3600Edl, framesToTimecode, resolveTimecodeRate } from "../../src/ai/edl-export.js";
import { parseCmx3600Edl, timecodeToFrames, validateCmx3600Edl } from "../../src/tools/interchange-analysis.js";

const SNAPSHOT = {
  name: "Spot v3",
  id: "42",
  frameRate: 25,
  zeroPointSeconds: 3600,
  dropFrame: false,
  tracks: [
    {
      type: "video",
      index: 0,
      name: "V1",
      clips: [
        { nodeId: "n1", name: "Interview A.mov", startSeconds: 0, endSeconds: 4, inPointSeconds: 10, outPointSeconds: 14, enabled: true, speed: 100, mediaStartSeconds: 3600 },
        { nodeId: "n2", name: "B-Roll #2!", startSeconds: 4, endSeconds: 6.5, inPointSeconds: 0, outPointSeconds: 2.5, enabled: true, speed: 100 },
        { nodeId: "n3", name: "Interview A.mov", startSeconds: 7, endSeconds: 9, inPointSeconds: 30, outPointSeconds: 34, enabled: true, speed: 200 },
        { nodeId: "n4", name: "Old take", startSeconds: 9, endSeconds: 10, inPointSeconds: 0, outPointSeconds: 1, enabled: false, speed: 100 },
      ],
    },
    { type: "audio", index: 0, name: "A1", clips: [{ nodeId: "a1", name: "VO", startSeconds: 0, endSeconds: 10, inPointSeconds: 0, outPointSeconds: 10, enabled: true, speed: 100 }] },
  ],
};

describe("framesToTimecode", () => {
  it("round-trips non-drop and drop-frame timecode through the CMX parser", () => {
    for (const frames of [0, 1, 29, 30, 1798, 1799, 1800, 17982, 17983, 107892, 215784, 1_000_000]) {
      expect(timecodeToFrames(framesToTimecode(frames, 29.97, true), 29.97)).toBe(frames);
      expect(timecodeToFrames(framesToTimecode(frames, 30, false), 30)).toBe(frames);
      expect(timecodeToFrames(framesToTimecode(frames, 59.94, true), 59.94)).toBe(frames);
      expect(timecodeToFrames(framesToTimecode(frames, 24, false), 24)).toBe(frames);
    }
    expect(framesToTimecode(1800, 29.97, true)).toBe("00:01:00;02");
    expect(framesToTimecode(17982, 29.97, true)).toBe("00:10:00;00");
    expect(framesToTimecode(90000, 25, false)).toBe("01:00:00:00");
  });

  it("refuses drop-frame at integer rates", () => {
    expect(() => framesToTimecode(10, 25, true)).toThrow(/Drop-frame/);
  });
});

describe("resolveTimecodeRate", () => {
  it("snaps measured rates and applies the 23.976 convention", () => {
    expect(resolveTimecodeRate(29.97002997)).toEqual({ rate: 29.97, note: null });
    expect(resolveTimecodeRate(23.976).rate).toBe(24);
    expect(resolveTimecodeRate(23.976).note).toMatch(/23\.976/);
    expect(resolveTimecodeRate(25, 30).rate).toBe(30);
    expect(() => resolveTimecodeRate(17)).toThrow(/no CMX 3600 timecode rate/);
    expect(() => resolveTimecodeRate(25, 26)).toThrow(/frame_rate must be one of/);
  });
});

describe("buildCmx3600Edl", () => {
  it("writes a valid single-track list with reels, comments, M2 lines, and record offsets", () => {
    const result = buildCmx3600Edl(SNAPSHOT);
    expect(result.validation.valid).toBe(true);
    expect(result.event_count).toBe(3);
    expect(result.skipped_disabled).toBe(1);
    expect(result.retimed_events).toBe(1);
    expect(result.timecode_rate).toBe(25);
    expect(result.drop_frame).toBe(false);
    expect(result.title).toBe("Spot v3");
    expect(result.edl.startsWith("TITLE: Spot v3\r\nFCM: NON-DROP FRAME\r\n")).toBe(true);

    const [first, second, third] = result.events;
    expect(first.reel).toBe("INTERVIE");
    expect(third.reel).toBe("INTERVIE");
    expect(second.reel).toBe("BROLL2");
    expect(first.source_in).toBe("01:00:10:00");
    expect(first.source_out).toBe("01:00:14:00");
    expect(first.record_in).toBe("01:00:00:00");
    expect(first.record_out).toBe("01:00:04:00");
    expect(third.motion_line).toMatch(/^M2\s+INTERVIE\s+050\.0\s+00:00:30:00$/);
    expect(third.source_out).toBe("00:00:34:00");
    expect(result.edl).toContain("* FROM CLIP NAME: B-Roll #2!");
    expect(result.edl).toMatch(/^001  INTERVIE V     C        01:00:10:00 01:00:14:00 01:00:00:00 01:00:04:00\r?$/m);
    expect(result.warnings.some((warning) => warning.includes("Gap of 12 frame(s)"))).toBe(true);
    expect(result.warnings.some((warning) => warning.includes("1 disabled clip"))).toBe(true);
    expect(result.reels.map((reel) => reel.reel)).toEqual(["INTERVIE", "BROLL2"]);
    expect(result.edl_sha256).toMatch(/^[a-f0-9]{64}$/);

    const parsed = parseCmx3600Edl(result.edl);
    expect(parsed.title).toBe("Spot v3");
    expect(parsed.events).toHaveLength(3);
    expect(parsed.unrecognizedEventLines).toEqual([]);
    expect(validateCmx3600Edl(parsed, 25).valid).toBe(true);
  });

  it("supports numbered reels, disabled clips, audio tracks, and custom record start", () => {
    const result = buildCmx3600Edl(SNAPSHOT, { reel_mode: "numbered", include_disabled: true, record_start_seconds: 0, include_clip_name_comments: false });
    expect(result.event_count).toBe(4);
    expect(result.events.map((event) => event.reel)).toEqual(["001", "002", "003", "004"]);
    expect(result.events[3].disabled).toBe(true);
    expect(result.edl).toContain("* DISABLED IN PREMIERE");
    expect(result.edl).not.toContain("FROM CLIP NAME");
    expect(result.events[0].record_in).toBe("00:00:00:00");

    const audio = buildCmx3600Edl(SNAPSHOT, { track_type: "audio", track_index: 0, title: "AUDIO PASS" });
    expect(audio.events[0].track).toBe("A");
    expect(audio.title).toBe("AUDIO PASS");
  });

  it("uses tape names when requested and falls back to clip names", () => {
    const snapshot = structuredClone(SNAPSHOT);
    (snapshot.tracks[0].clips[0] as Record<string, unknown>).tapeName = "A001C003";
    const result = buildCmx3600Edl(snapshot, { reel_mode: "tape_name" });
    expect(result.events[0].reel).toBe("A001C003");
    expect(result.reels[0].source).toBe("tape_name");
    expect(result.events[1].reel).toBe("BROLL2");
  });

  it("writes drop-frame timecode when the sequence display format says so", () => {
    const snapshot = { ...SNAPSHOT, frameRate: 29.97002997, dropFrame: true, zeroPointSeconds: 0 };
    const result = buildCmx3600Edl(snapshot);
    expect(result.drop_frame).toBe(true);
    expect(result.edl).toContain("FCM: DROP FRAME");
    expect(result.events[0].record_in).toBe("00:00:00;00");
    expect(result.validation.valid).toBe(true);
    expect(() => buildCmx3600Edl({ ...SNAPSHOT, frameRate: 25 }, { drop_frame: true })).toThrow(/only valid at 29\.97/);
  });

  it("accepts raw get_sequence_structure shapes and multiplier speeds", () => {
    const raw = {
      name: "Raw",
      id: 7,
      frameRate: 24,
      videoTracks: [{ index: 0, clips: [{ nodeId: "x", name: "Shot", startSeconds: 0, endSeconds: 2, inPointSeconds: 5, outPointSeconds: 7, enabled: true, speed: 1 }] }],
      audioTracks: [],
    };
    const result = buildCmx3600Edl(raw);
    expect(result.retimed_events).toBe(0);
    expect(result.events[0].speed_percent).toBe(100);
  });

  it("accepts alternate snapshot keys, string numbers, and raw-array track lookup", () => {
    const alternate = {
      name: "  ",
      id: 9,
      frame_rate: "25",
      tracks: [
        { mediaType: "video", trackIndex: 0, clips: [] },
        {
          mediaType: "video",
          trackIndex: 1,
          clips: [
            { id: "alt-1", start_seconds: 0, end_seconds: 2, in_seconds: 1, out_seconds: 3, disabled: false, speed_percent: 100, projectItemName: "From Item" },
            { start_seconds: 2, end_seconds: 3, disabled: true },
            { start_seconds: 3, end_seconds: 4, speed: -1 },
          ],
        },
      ],
    };
    const result = buildCmx3600Edl(alternate, { track_index: 1, include_disabled: true, title: "ALT" });
    expect(result.sequence_name).toBeNull();
    expect(result.sequence_id).toBe("9");
    expect(result.timecode_rate).toBe(25);
    expect(result.events[0].node_id).toBe("alt-1");
    expect(result.events[0].clip_name).toBe("From Item");
    expect(result.events[1].clip_name).toBe("CLIP 2");
    expect(result.events[1].disabled).toBe(true);
    expect(result.events[2].speed_percent).toBe(-100);
    expect(result.events[2].motion_line).toMatch(/^M2\s+CLIP3\s+-025\.0\s+/);

    const rawFallback = { frameRate: 30, videoTracks: [{ clips: [{ startSeconds: 0, endSeconds: 1 }] }], audioTracks: [] };
    expect(buildCmx3600Edl(rawFallback).event_count).toBe(1);
    expect(() => buildCmx3600Edl({ frameRate: 30, videoTracks: [], audioTracks: [] })).toThrow(/No video track with index 0/);
    expect(() => buildCmx3600Edl({ frameRate: 30 })).toThrow(/must include tracks/);
    expect(() => buildCmx3600Edl({ frameRate: 30, tracks: [{ type: "video", index: 0, clips: "nope" }] })).toThrow(/clips must be an array/);
    expect(() => buildCmx3600Edl({ frameRate: 30, tracks: [{ type: "video", index: 0, clips: ["nope"] }] })).toThrow(/must be an object/);
    expect(() => buildCmx3600Edl({ frameRate: 30, tracks: [{ type: "video", index: 0, clips: [{ startSeconds: 1, endSeconds: 1 }] }] })).toThrow(/end after it starts/);
    expect(() => buildCmx3600Edl({ frameRate: 30, tracks: [{ type: "video", index: 0, clips: [{ startSeconds: "x", endSeconds: 1 }] }] })).toThrow(/finite number/);
    expect(() => buildCmx3600Edl({ frameRate: 30, tracks: [{ type: "video", index: 0, clips: [{ endSeconds: 1 }] }] })).toThrow(/startSeconds is required/);
  });

  it("validates option types and frame-rate edge cases", () => {
    expect(() => buildCmx3600Edl(SNAPSHOT, { include_disabled: "yes" })).toThrow(/include_disabled must be a boolean/);
    expect(() => buildCmx3600Edl(SNAPSHOT, { track_index: 1.5 })).toThrow(/track_index must be an integer/);
    expect(() => buildCmx3600Edl(SNAPSHOT, { record_start_seconds: -1 })).toThrow(/record_start_seconds/);
    expect(() => buildCmx3600Edl({ ...SNAPSHOT, frameRate: 0 })).toThrow(/between 0 and 240/);
    expect(() => buildCmx3600Edl(SNAPSHOT, { title: 42 })).toThrow(/title must be/);
    expect(() => buildCmx3600Edl(SNAPSHOT, { title: "x".repeat(80) })).toThrow(/title must be/);
    const overridden = buildCmx3600Edl(SNAPSHOT, { frame_rate: 30 });
    expect(overridden.warnings.some((warning) => warning.includes("overrides the sequence rate"))).toBe(true);
    expect(buildCmx3600Edl({ ...SNAPSHOT, frameRate: 47.952 }).warnings.some((warning) => warning.includes("47.952"))).toBe(true);
    // Sub-frame clips collapse at the timecode rate and are refused rather than written as zero-length events.
    const tiny = { ...SNAPSHOT, tracks: [{ type: "video", index: 0, clips: [{ name: "Tiny", startSeconds: 0, endSeconds: 0.01, inPointSeconds: 0, outPointSeconds: 0.01 }] }] };
    expect(() => buildCmx3600Edl(tiny)).toThrow(/collapses to zero frames/);
    // A retimed clip whose host out point precedes its in point still gets a positive source span.
    const inverted = { ...SNAPSHOT, tracks: [{ type: "video", index: 0, clips: [{ name: "Rev", startSeconds: 0, endSeconds: 2, inPointSeconds: 10, outPointSeconds: 9, speed: 150 }] }] };
    const fixed = buildCmx3600Edl(inverted);
    expect(fixed.events[0].source_out).toBe("00:00:12:00");
  });

  it("fails closed on overlapping clips, empty tracks, and bad options", () => {
    const overlapping = structuredClone(SNAPSHOT);
    overlapping.tracks[0].clips[1].startSeconds = 3;
    expect(() => buildCmx3600Edl(overlapping)).toThrow(/overlaps the previous event/);
    expect(() => buildCmx3600Edl(SNAPSHOT, { track_index: 3 })).toThrow(/No video track with index 3/);
    expect(() => buildCmx3600Edl({ ...SNAPSHOT, tracks: [{ type: "video", index: 0, clips: [] }] })).toThrow(/no clips/);
    expect(() => buildCmx3600Edl({ ...SNAPSHOT, tracks: [{ type: "video", index: 0, clips: [{ startSeconds: 0, endSeconds: 1, enabled: false }] }] })).toThrow(/no enabled clips/);
    expect(() => buildCmx3600Edl(SNAPSHOT, { title: "" })).toThrow(/title/);
    expect(() => buildCmx3600Edl(SNAPSHOT, { reel_mode: "random" })).toThrow(/reel_mode/);
    expect(() => buildCmx3600Edl("nope")).toThrow(/snapshot must be an object/);
  });

  it("preserves integer-rate and explicit frame_rate override behavior", () => {
    // Sub-frame audio-sample fractional seconds (1/48000 = 5,292,000 ticks, >18 decimal digits) stay accepted at 25 fps.
    const audioSampleIn = buildCmx3600Edl({
      name: "Audio Sample Offset",
      frameRate: 25,
      zeroPointSeconds: 0,
      tracks: [
        {
          type: "video",
          index: 0,
          clips: [{ name: "Sample Clip", startSeconds: 0, endSeconds: 1, inPointSeconds: 1 / 48000, outPointSeconds: 1 + 1 / 48000, enabled: true, speed: 100 }],
        },
      ],
    });
    expect(audioSampleIn.events[0].source_in).toBe("00:00:00:00");
    expect(audioSampleIn.events[0].source_out).toBe("00:00:01:00");

    // Explicit frame_rate override keeps counting at the requested timecode rate.
    const overridden = buildCmx3600Edl(
      {
        name: "Override 25 to 30",
        frameRate: 25,
        zeroPointSeconds: 0,
        tracks: [{ type: "video", index: 0, clips: [{ name: "One Sec", startSeconds: 0, endSeconds: 1, inPointSeconds: 0, outPointSeconds: 1, enabled: true, speed: 100 }] }],
      },
      { frame_rate: 30 },
    );
    expect(overridden.events[0].record_in).toBe("00:00:00:00");
    expect(overridden.events[0].record_out).toBe("00:00:01:00");

    // Integer-rate floating-point boundary at 25 fps (0.56 / 0.58 s -> frame 14) stays unchanged with no gap warning.
    const cutBoundary = buildCmx3600Edl({
      name: "Cut Boundary 25",
      frameRate: 25,
      zeroPointSeconds: 0,
      tracks: [
        {
          type: "video",
          index: 0,
          clips: [
            { name: "Clip A", startSeconds: 0, endSeconds: 0.56, inPointSeconds: 0, outPointSeconds: 0.56, enabled: true, speed: 100 },
            { name: "Clip B", startSeconds: 0.58, endSeconds: 1.0, inPointSeconds: 0, outPointSeconds: 0.42, enabled: true, speed: 100 },
          ],
        },
      ],
    });
    expect(cutBoundary.events[0].record_out).toBe("00:00:00:14");
    expect(cutBoundary.events[1].record_in).toBe("00:00:00:14");
    expect(cutBoundary.warnings.some((warning) => warning.includes("Gap of"))).toBe(false);
  });

  it("counts exact frames at 23.976 (24000/1001) at 1h, 3h, across touching 1-frame cuts, and with audio-sample offsets", () => {
    const frameAt23976 = (frames: number) => (frames * 1001) / 24000;
    const longSequence = {
      name: "Feature 23976",
      id: "seq-23976",
      frameRate: 24000 / 1001,
      zeroPointSeconds: 0,
      dropFrame: false,
      tracks: [
        {
          type: "video",
          index: 0,
          clips: [
            { name: "One Hour Mark", startSeconds: frameAt23976(86_400), endSeconds: frameAt23976(86_424), inPointSeconds: 1 / 48000, outPointSeconds: frameAt23976(24) + 1 / 48000, enabled: true, speed: 100 },
            { name: "Three Hour Mark", startSeconds: frameAt23976(259_200), endSeconds: frameAt23976(259_224), inPointSeconds: frameAt23976(86_400), outPointSeconds: frameAt23976(86_424), enabled: true, speed: 100 },
          ],
        },
      ],
    };
    const longResult = buildCmx3600Edl(longSequence);
    expect(longResult.timecode_rate).toBe(24);
    expect(longResult.events[0].source_in).toBe("00:00:00:00");
    expect(longResult.events[0].source_out).toBe("00:00:01:00");
    expect(longResult.events[0].record_in).toBe("01:00:00:00");
    expect(longResult.events[0].record_out).toBe("01:00:01:00");
    expect(longResult.events[1].record_in).toBe("03:00:00:00");
    expect(longResult.events[1].record_out).toBe("03:00:01:00");
    expect(longResult.events[1].source_in).toBe("01:00:00:00");
    expect(longResult.events[1].source_out).toBe("01:00:01:00");

    const touching = {
      name: "Single Frame Cuts",
      id: "seq-23976-cuts",
      frameRate: 23.976,
      zeroPointSeconds: 0,
      dropFrame: false,
      tracks: [
        {
          type: "video",
          index: 0,
          clips: [
            { name: "Frame 499", startSeconds: frameAt23976(499), endSeconds: frameAt23976(500), inPointSeconds: 0, outPointSeconds: frameAt23976(1), enabled: true, speed: 100 },
            { name: "Frame 500", startSeconds: frameAt23976(500), endSeconds: frameAt23976(501), inPointSeconds: frameAt23976(1), outPointSeconds: frameAt23976(2), enabled: true, speed: 100 },
            { name: "Frame 501", startSeconds: frameAt23976(501), endSeconds: frameAt23976(502), inPointSeconds: frameAt23976(2), outPointSeconds: frameAt23976(3), enabled: true, speed: 100 },
          ],
        },
      ],
    };
    const touchingResult = buildCmx3600Edl(touching);
    expect(touchingResult.events.map((event) => [event.record_in, event.record_out])).toEqual([
      ["00:00:20:19", "00:00:20:20"],
      ["00:00:20:20", "00:00:20:21"],
      ["00:00:20:21", "00:00:20:22"],
    ]);
    expect(touchingResult.warnings.some((warning) => warning.includes("Gap of"))).toBe(false);

    // 10h zero point + touching 1-frame audio edits at exact half-frame sample boundaries (2,002 samples = 1 frame at 24000/1001).
    const audioTouch = buildCmx3600Edl(
      {
        name: "Audio Half-Frame Cuts",
        frameRate: 24000 / 1001,
        zeroPointSeconds: 36036,
        dropFrame: false,
        tracks: [
          {
            type: "audio",
            index: 0,
            clips: [
              { name: "Audio 1", startSeconds: 5005 / 48000, endSeconds: 7007 / 48000, inPointSeconds: 5005 / 48000, outPointSeconds: 7007 / 48000, mediaStartSeconds: 36036, enabled: true, speed: 100 },
              { name: "Audio 2", startSeconds: 7007 / 48000, endSeconds: 9009 / 48000, inPointSeconds: 7007 / 48000, outPointSeconds: 9009 / 48000, mediaStartSeconds: 36036, enabled: true, speed: 100 },
            ],
          },
        ],
      },
      { track_type: "audio", track_index: 0 },
    );
    expect(audioTouch.events.map((event) => [event.record_in, event.record_out, event.source_in, event.source_out])).toEqual([
      ["10:00:00:03", "10:00:00:04", "10:00:00:03", "10:00:00:04"],
      ["10:00:00:04", "10:00:00:05", "10:00:00:04", "10:00:00:05"],
    ]);
  });

  it("counts exact frames at 59.94 (60000/1001) at 3h for non-drop and drop-frame", () => {
    const frameAt5994 = (frames: number) => (frames * 1001) / 60000;
    const ndf = buildCmx3600Edl({
      name: "Sports 5994 NDF",
      frameRate: 59.94,
      zeroPointSeconds: 0,
      dropFrame: false,
      tracks: [
        {
          type: "video",
          index: 0,
          clips: [{ name: "Three Hour NDF", startSeconds: frameAt5994(648_000), endSeconds: frameAt5994(648_060), inPointSeconds: 0, outPointSeconds: frameAt5994(60), enabled: true, speed: 100 }],
        },
      ],
    });
    expect(ndf.events[0].record_in).toBe("03:00:00:00");
    expect(ndf.events[0].record_out).toBe("03:00:01:00");

    const df = buildCmx3600Edl({
      name: "Sports 5994 DF",
      frameRate: 60000 / 1001,
      zeroPointSeconds: 0,
      dropFrame: true,
      tracks: [
        {
          type: "video",
          index: 0,
          clips: [{ name: "Three Hour DF", startSeconds: frameAt5994(647_352), endSeconds: frameAt5994(647_412), inPointSeconds: 0, outPointSeconds: frameAt5994(60), enabled: true, speed: 100 }],
        },
      ],
    });
    expect(df.events[0].record_in).toBe("03:00:00;00");
    expect(df.events[0].record_out).toBe("03:00:01;00");
  });

  it("counts exact frames at 29.97 (30000/1001) with a 10:00:00:00 / 10:00:00;00 start", () => {
    const frameAt2997 = (frames: number) => (frames * 1001) / 30000;
    const ndf = buildCmx3600Edl({
      name: "Broadcast 2997 NDF",
      frameRate: 29.97,
      zeroPointSeconds: frameAt2997(1_080_000),
      dropFrame: false,
      tracks: [
        {
          type: "video",
          index: 0,
          clips: [{ name: "Program Start", startSeconds: 0, endSeconds: frameAt2997(30), inPointSeconds: 0, outPointSeconds: frameAt2997(30), enabled: true, speed: 100 }],
        },
      ],
    });
    expect(ndf.events[0].record_in).toBe("10:00:00:00");
    expect(ndf.events[0].record_out).toBe("10:00:01:00");

    const df = buildCmx3600Edl({
      name: "Broadcast 2997 DF",
      frameRate: 30000 / 1001,
      zeroPointSeconds: frameAt2997(1_078_920),
      dropFrame: true,
      tracks: [
        {
          type: "video",
          index: 0,
          clips: [{ name: "Program Start DF", startSeconds: 0, endSeconds: frameAt2997(30), inPointSeconds: 0, outPointSeconds: frameAt2997(30), enabled: true, speed: 100 }],
        },
      ],
    });
    expect(df.events[0].record_in).toBe("10:00:00;00");
    expect(df.events[0].record_out).toBe("10:00:01;00");
  });

  it("counts exact frames at 47.952 (48000/1001) while formatting with the 50 fps CMX label", () => {
    const frameAt47952 = (frames: number) => (frames * 1001) / 48000;
    const result = buildCmx3600Edl({
      name: "HFR 47952",
      frameRate: 47.952,
      zeroPointSeconds: 0,
      dropFrame: false,
      tracks: [
        {
          type: "video",
          index: 0,
          clips: [{ name: "One Hour HFR", startSeconds: frameAt47952(172_800), endSeconds: frameAt47952(172_848), inPointSeconds: 0, outPointSeconds: frameAt47952(48), enabled: true, speed: 100 }],
        },
      ],
    });
    expect(result.timecode_rate).toBe(50);
    expect(timecodeToFrames(result.events[0].record_in, 50)).toBe(172_800);
    expect(timecodeToFrames(result.events[0].record_out, 50) - timecodeToFrames(result.events[0].record_in, 50)).toBe(48);
    expect(result.events[0].record_in).toBe("00:57:36:00");
    expect(result.events[0].record_out).toBe("00:57:36:48");
  });

  it("keeps 25 fps and 50 fps frame counts unchanged at 1h and 3h", () => {
    for (const fps of [25, 50] as const) {
      const result = buildCmx3600Edl({
        name: `PAL ${fps}`,
        frameRate: fps,
        zeroPointSeconds: 0,
        dropFrame: false,
        tracks: [
          {
            type: "video",
            index: 0,
            clips: [
              { name: "Hour One", startSeconds: 3600, endSeconds: 3601, inPointSeconds: 0, outPointSeconds: 1, enabled: true, speed: 100 },
              { name: "Hour Three", startSeconds: 10800, endSeconds: 10801, inPointSeconds: 3600, outPointSeconds: 3601, enabled: true, speed: 100 },
            ],
          },
        ],
      });
      expect(result.events[0].record_in).toBe("01:00:00:00");
      expect(result.events[0].record_out).toBe("01:00:01:00");
      expect(result.events[1].record_in).toBe("03:00:00:00");
      expect(result.events[1].record_out).toBe("03:00:01:00");
    }
  });

  it("rejects out-of-range timestamps on fractional rates", () => {
    expect(() =>
      buildCmx3600Edl({
        name: "Overflow",
        frameRate: 23.976,
        zeroPointSeconds: 0,
        tracks: [{ type: "video", index: 0, clips: [{ name: "Huge", startSeconds: 1e15, endSeconds: 1e15 + 1, inPointSeconds: 0, outPointSeconds: 1, enabled: true, speed: 100 }] }],
      }),
    ).toThrow(/exceeds safe frame range/);
  });
});

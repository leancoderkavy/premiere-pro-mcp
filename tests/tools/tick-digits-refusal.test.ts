import { beforeEach, describe, expect, it, vi } from "vitest";
import { runInNewContext } from "node:vm";
vi.mock("../../src/bridge/file-bridge.js", () => ({ sendCommand: vi.fn() }));
import { sendCommand } from "../../src/bridge/file-bridge.js";
import { getHelpersSource } from "../../src/bridge/script-builder.js";
import { getKeyframeTools } from "../../src/tools/keyframes.js";
import { rippleDeleteScriptBody } from "../../src/tools/ripple-delete-script.js";
import { rippleRemoveRangesScript } from "../../src/tools/ripple-remove-ranges.js";

const TPS = 254016000000;
const send = vi.mocked(sendCommand);
beforeEach(() => vi.clearAllMocks());

// ExtendScript switches Number#toString to scientific notation at 1e15.
const SCIENTIFIC_TOSTRING = `
  Number.prototype.toString = function () {
    var n = Number(this);
    if (!isFinite(n)) return String(n);
    if (Math.abs(n) >= 1e15) {
      var exp = Math.floor(Math.log(Math.abs(n)) / Math.LN10);
      return (n < 0 ? "-" : "") + (Math.abs(n) / Math.pow(10, exp)).toFixed(6) + "e+" + exp;
    }
    return String(Math.round(n));
  };
`;

type Writes = { count: number; log: string[] };

/** A Time whose ticks setter only accepts decimal digit strings and counts writes. */
function strictTimeCtor(writes: Writes, allowSigned = false) {
  const pattern = allowSigned ? /^-?\d+$/ : /^\d+$/;
  return function Time(this: { _ticks: string }) {
    this._ticks = "0";
    Object.defineProperty(this, "ticks", {
      get: () => this._ticks,
      set: (value: unknown) => {
        writes.count++;
        writes.log.push("ticks=" + String(value));
        if (!pattern.test(String(value))) throw new Error("invalid tick write: " + String(value));
        this._ticks = String(value);
      },
    });
  };
}

function run<T>(body: string, sandbox: Record<string, unknown>): T {
  return runInNewContext(`${getHelpersSource()}\n${SCIENTIFIC_TOSTRING}\n${body}`, sandbox) as T;
}

describe("absolute tick writers refuse negative ticks with zero host writes", () => {
  it("__tickDigits keeps main's contract: null for negative, blank, null and non-finite values", () => {
    const writes: Writes = { count: 0, log: [] };
    const sandbox = { Time: strictTimeCtor(writes) };
    expect(run(`__tickDigits(-1)`, sandbox)).toBeNull();
    expect(run(`__tickDigits(-1e15)`, sandbox)).toBeNull();
    expect(run(`__tickDigits("-5")`, sandbox)).toBeNull();
    expect(run(`__tickDigits("")`, sandbox)).toBeNull();
    expect(run(`__tickDigits("   ")`, sandbox)).toBeNull();
    expect(run(`__tickDigits(null)`, sandbox)).toBeNull();
    expect(run(`__tickDigits(undefined)`, sandbox)).toBeNull();
    expect(run(`__tickDigits(NaN)`, sandbox)).toBeNull();
    expect(run(`__tickDigits("0007")`, sandbox)).toBe("7");
    expect(run(`__secondsToTickDigits(-2)`, sandbox)).toBeNull();
    expect(writes.count).toBe(0);
  });

  it("__setTimeTicks refuses a negative value without touching the Time", () => {
    const writes: Writes = { count: 0, log: [] };
    const result = run<{ ok: boolean; ticks: string }>(
      `var t = new Time(); var ok = __setTimeTicks(t, -(4100 * ${TPS})); ({ ok: ok, ticks: t.ticks })`,
      { Time: strictTimeCtor(writes) },
    );
    expect(result).toEqual({ ok: false, ticks: "0" });
    expect(writes.count).toBe(0);
  });

  it("__writeClipSpan throws before writing a negative start", () => {
    const writes: string[] = [];
    const item = {
      start: { ticks: "1000" },
      set end(value: unknown) { writes.push("end=" + String(value)); },
      get end() { return { ticks: "2000" }; },
    };
    Object.defineProperty(item, "start", {
      get: () => ({ ticks: "1000" }),
      set: (value: unknown) => { writes.push("start=" + String(value)); },
    });
    expect(() => run(`__writeClipSpan(item, -500, 400)`, { item })).toThrow(/not valid/);
    expect(writes).toEqual([]);
  });

  it("marker tick setters refuse a negative tick with no marker writes", () => {
    const writes: string[] = [];
    const marker = {} as Record<string, unknown>;
    for (const field of ["start", "end"]) {
      Object.defineProperty(marker, field, {
        get: () => ({
          get ticks() { return "0"; },
          set ticks(value: string) { writes.push(field + ".ticks=" + value); },
        }),
        set: (value: unknown) => { writes.push(field + "=" + String(value)); },
      });
    }
    expect(run(`__setMarkerTick(marker, "start", -254016000000)`, { marker })).toBe(false);
    expect(writes).toEqual([]);
  });

  it("overwrite helpers refuse a negative start with no host calls", () => {
    const writes: Writes = { count: 0, log: [] };
    const calls: string[] = [];
    const seq = {
      overwriteClip: () => calls.push("seq.overwriteClip"),
      videoTracks: { 0: { overwriteClip: () => calls.push("track.overwriteClip") } },
      audioTracks: { 0: { overwriteClip: () => calls.push("track.overwriteClip") } },
    };
    const both = run<{ ok: boolean; attempted: boolean }>(
      `__overwriteItemOnRequestedTracks(seq, {}, "-1041465600000000", 0, 0, true, true)`,
      { seq, Time: strictTimeCtor(writes) },
    );
    const single = run<{ ok: boolean; attempted: boolean }>(
      `__overwriteItemOnRequestedTracks(seq, {}, -1041465600000000, 0, 0, true, false)`,
      { seq, Time: strictTimeCtor(writes) },
    );
    expect(both).toMatchObject({ ok: false, attempted: false });
    expect(single).toMatchObject({ ok: false, attempted: false });
    expect(calls).toEqual([]);
    expect(writes.count).toBe(0);
  });

  it("__clipKeyTime returns null for a negative media tick and __findKeyNear does not read keys", () => {
    const writes: Writes = { count: 0, log: [] };
    let keyReads = 0;
    const prop = { getKeys: () => { keyReads++; return []; } };
    const result = run<{ time: unknown; key: unknown }>(
      `var t = __clipKeyTime({ inTicks: -30 * ${TPS} }, 2); ({ time: t, key: __findKeyNear(prop, t) })`,
      { prop, Time: strictTimeCtor(writes) },
    );
    expect(result).toEqual({ time: null, key: null });
    expect(writes.count).toBe(0);
    expect(keyReads).toBe(0);
  });
});

describe("signed ripple deltas past 1e15", () => {
  it("__setSignedTimeTicks writes a negative decimal delta where String(number) is scientific", () => {
    const writes: Writes = { count: 0, log: [] };
    const late = 4100 * TPS;
    const result = run<{ ok: boolean; ticks: string; plain: string }>(
      `var d = new Time(); var ok = __setSignedTimeTicks(d, -${late}); ({ ok: ok, ticks: d.ticks, plain: (-${late}).toString() })`,
      { Time: strictTimeCtor(writes, true) },
    );
    expect(result.plain).toMatch(/e\+/);
    expect(result.ok).toBe(true);
    expect(result.ticks).toBe("-" + String(late));
    expect(writes.count).toBe(1);
  });

  it("ripple delete and ripple remove ranges build their move deltas with the signed helper", () => {
    const rippleDelete = rippleDeleteScriptBody({ nodeId: "clip", scope: "sync_locked", rangeDelete: false, dryRun: false });
    expect(rippleDelete).toContain("__setSignedTimeTicks(delta, -shiftT)");
    expect(rippleDelete).not.toContain("__setTimeTicks(delta, -shiftT)");
    const removeRanges = rippleRemoveRangesScript(
      { ranges: [{ start_seconds: 1, end_seconds: 2 }] } as never,
      true,
      null as never,
    );
    expect(removeRanges).toContain("__setSignedTimeTicks(delta, -move[ci2].shift)");
  });
});

describe("insert and keyframe paths refuse invalid ticks before any host edit", () => {
  function insertHost() {
    const calls: string[] = [];
    const track = () => ({ clips: { numItems: 0 }, setLocked: () => calls.push("setLocked") });
    const seq = {
      sequenceID: "seq-1",
      timebase: String(TPS / 24),
      videoTracks: { numTracks: 1, 0: track() },
      audioTracks: { numTracks: 1, 0: track() },
      insertClip: () => calls.push("insertClip"),
      overwriteClip: () => calls.push("overwriteClip"),
    };
    const qe = new Proxy({}, { get: () => { calls.push("qe"); return () => null; } });
    const app = {
      enableQE: () => calls.push("enableQE"),
      project: { activeSequence: seq },
    };
    return { calls, seq, sandbox: { app, qe } };
  }

  for (const scope of ["target_tracks", "sync_locked"]) {
    for (const [label, ticks] of [["negative", "-1041465600000000"], ["non-numeric", "abc"], ["null", null], ["blank", ""]] as const) {
      it(`__insertClipHonoringSyncLock (${scope}) refuses a ${label} time with zero host writes`, () => {
        const host = insertHost();
        const outcome = run<{ ok: boolean; changed?: boolean; error: string }>(
          `__insertClipHonoringSyncLock(seq, { nodeId: "item" }, ticks, 0, 0, scope)`,
          { ...host.sandbox, seq: host.seq, ticks, scope },
        );
        expect(outcome.ok).toBe(false);
        expect(outcome.changed).toBeFalsy();
        expect(outcome.error).toMatch(/nothing was changed/i);
        expect(host.calls).toEqual([]);
      });
    }
  }

  it("__insertClipHonoringSyncLock still passes decimal digits for a late valid insert", () => {
    const host = insertHost();
    let passed: unknown = null;
    host.seq.insertClip = ((_: unknown, time: unknown) => { passed = time; host.calls.push("insertClip"); }) as never;
    const item = { nodeId: "item", getInPoint: () => ({ ticks: "0" }), getOutPoint: () => ({ ticks: String(TPS) }) };
    run(`__insertClipHonoringSyncLock(seq, item, __secondsToTickDigits(4100), 0, 0, "target_tracks")`,
      { ...host.sandbox, seq: host.seq, item });
    expect(passed).toBe(String(4100 * TPS));
  });

  function keyframeHost(inPointTicks: string) {
    const hostWrites: string[] = [];
    const prop = {
      displayName: "Opacity",
      areKeyframesSupported: () => true,
      isTimeVarying: () => false,
      setTimeVarying: (v: boolean) => hostWrites.push("setTimeVarying=" + v),
      getValue: () => 100,
      getKeys: () => [{ ticks: "0" }],
      addKey: () => hostWrites.push("addKey"),
      setValueAtKey: () => hostWrites.push("setValueAtKey"),
      getValueAtKey: () => 50,
      removeKey: () => hostWrites.push("removeKey"),
    };
    const component = { displayName: "Opacity", matchName: "AE.ADBE Opacity", properties: { numItems: 1, 0: prop } };
    const clip = {
      nodeId: "clip1",
      start: { ticks: String(25 * TPS) },
      end: { ticks: String(35 * TPS) },
      inPoint: { ticks: inPointTicks },
      components: { numItems: 1, 0: component },
      getSpeed: () => 1,
      isSpeedReversed: () => false,
    };
    const seq = { videoTracks: { numTracks: 1, 0: { clips: { numItems: 1, 0: clip } } }, audioTracks: { numTracks: 0 } };
    const writes: Writes = { count: 0, log: [] };
    send.mockImplementation(async (script: string) =>
      JSON.parse(String(runInNewContext(`${getHelpersSource()}\n${script}`, {
        app: { project: { activeSequence: seq } },
        Time: strictTimeCtor(writes),
        qe: { project: { undoStackIndex: () => 10 } },
      }))));
    return { hostWrites, writes };
  }

  const target = { node_id: "clip1", effect_name: "Opacity", property_name: "Opacity" };
  const tools = getKeyframeTools({ tempDir: "/tmp/tick-digits-refusal", timeoutMs: 5000 } as never);

  it("add_keyframe refuses a key time that maps to a negative media tick before setTimeVarying", async () => {
    const host = keyframeHost(String(-30 * TPS));
    const result = await tools.add_keyframe.handler({ ...target, time_seconds: 2, value: 20 });
    expect(result).toMatchObject({ success: false, error: expect.stringMatching(/valid non-negative media tick/) });
    expect(host.hostWrites).toEqual([]);
    expect(host.writes.count).toBe(0);
  });

  it("add_keyframe still writes when the media tick is valid", async () => {
    const host = keyframeHost(String(30 * TPS));
    await tools.add_keyframe.handler({ ...target, time_seconds: 2, value: 50 });
    expect(host.hostWrites).toEqual(["setTimeVarying=true", "addKey", "setValueAtKey"]);
  });

  it("remove_keyframe_range resolves every key time before the first removal", async () => {
    const script = String((await (async () => {
      send.mockReset();
      send.mockResolvedValue({ success: true, data: {} });
      await tools.remove_keyframe_range.handler({ ...target, start_seconds: 0, end_seconds: 2 });
      return send.mock.calls[0]?.[0];
    })()));
    const resolveAt = script.indexOf("rangeTimes.push(rangeTime)");
    const removeAt = script.indexOf("prop.removeKey(key)");
    expect(resolveAt).toBeGreaterThan(-1);
    expect(removeAt).toBeGreaterThan(resolveAt);
    expect(script).toContain("__findKeyNear(prop, rangeTimes[r])");
  });
});

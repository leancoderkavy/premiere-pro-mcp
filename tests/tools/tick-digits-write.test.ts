import { beforeEach, describe, expect, it, vi } from "vitest";
import { runInNewContext } from "node:vm";
import { parse } from "acorn";
vi.mock("../../src/bridge/file-bridge.js", () => ({ sendCommand: vi.fn() }));
vi.mock("../../src/tools/mogrt-validation.js", () => ({ validateMogrtArchive: () => null }));
import { sendCommand } from "../../src/bridge/file-bridge.js";
import { getHelpersSource } from "../../src/bridge/script-builder.js";
import { getTimelineTools } from "../../src/tools/timeline.js";
import { getAdvancedTools } from "../../src/tools/advanced.js";
import { getTextTools } from "../../src/tools/text.js";
import { getPlayheadTools } from "../../src/tools/playhead.js";
import { getExportTools } from "../../src/tools/export.js";
const TPS = 254016000000;
const options = { tempDir: "/tmp/tick-digits-write" };
const send = vi.mocked(sendCommand);
beforeEach(() => vi.clearAllMocks());

const SCIENTIFIC_TOSTRING = `
  Number.prototype.toString = function () {
    var n = Number(this);
    if (!isFinite(n)) return String(n);
    if (n === 0) return "0";
    if (Math.abs(n) >= 1e15) {
      var sign = n < 0 ? "-" : "";
      var abs = Math.abs(n);
      var exp = Math.floor(Math.log(abs) / Math.LN10);
      var coeff = abs / Math.pow(10, exp);
      return sign + coeff.toFixed(6) + "e+" + exp;
    }
    var text = "", remaining = n < 0 ? -n : n, whole = Math.floor(remaining);
    if (whole === 0) text = "0";
    while (whole > 0) {
      text = String(whole % 10) + text;
      whole = Math.floor(whole / 10);
    }
    return (n < 0 ? "-" : "") + text;
  };
`;

function withScientificToString<T>(body: string, sandbox: Record<string, unknown> = {}): T {
  return runInNewContext(`${getHelpersSource()}\n${SCIENTIFIC_TOSTRING}\n${body}`, sandbox) as T;
}

async function scriptFor(tool: { handler: (args: never) => Promise<unknown> }, args: unknown) {
  send.mockReset();
  send.mockResolvedValue({ success: true, data: {} });
  await tool.handler(args as never);
  expect(send).toHaveBeenCalled();
  const script = String(send.mock.calls[0]?.[0]);
  parse(script, { ecmaVersion: 3, allowReserved: "never" });
  return script;
}

describe("decimal tick writes past 1e15", () => {
  it("Number.toString is scientific at 1e15 in the ExtendScript model", () => {
    expect(withScientificToString(`(1e15).toString()`)).toMatch(/e\+/i);
    expect(withScientificToString(`(-1e15).toString()`)).toMatch(/e\+/i);
    expect(withScientificToString(`(__secondsToTicks(4100)).toString()`)).toMatch(/e\+/i);
  });

  it("formats late clocks as decimal digits; only the signed helper keeps negative ripple deltas", () => {
    const late = String(4100 * TPS);
    expect(withScientificToString(`__tickDigits(1e15)`)).toBe("1000000000000000");
    expect(withScientificToString(`__tickDigits(-1e15)`)).toBeNull();
    expect(withScientificToString(`__signedTickDigits(-1e15)`)).toBe("-1000000000000000");
    expect(withScientificToString(`__secondsToTickDigits(4100)`)).toBe(late);
    expect(withScientificToString(`__tickDigits("-001041465600000000")`)).toBeNull();
    expect(withScientificToString(`__signedTickDigits("-001041465600000000")`)).toBe("-" + late);
    expect(String(withScientificToString(`__secondsToTickDigits(4100)`))).not.toMatch(/e/i);
  });

  it("writes decimal Time.ticks when String(number) would be scientific", () => {
    const stored: { ticks: string } = { ticks: "0" };
    expect(withScientificToString(`__setTimeTicks(time, __secondsToTicks(4100))`, { time: stored })).toBe(true);
    expect(stored.ticks).toBe(String(4100 * TPS));
    expect(stored.ticks).toMatch(/^\d+$/);
  });

  it("passes decimal insert and overwrite tick strings into Premiere APIs", () => {
    const captured: { insert?: string; overwrite?: string; overwriteTime?: string } = {};
    withScientificToString(`
      var seq = {
        insertClip: function (item, time) { captured.insert = time; },
        overwriteClip: function (item, time) { captured.overwrite = time; }
      };
      var track = {
        overwriteClip: function (item, time) { captured.overwriteTime = time && time.ticks; }
      };
      seq.insertClip({}, __secondsToTickDigits(4100));
      seq.overwriteClip({}, __tickDigits(__secondsToTicks(4100)));
      var at = new Time();
      __setTimeTicks(at, __secondsToTicks(4100));
      track.overwriteClip({}, at);
    `, {
      captured,
      Time: function Time(this: { ticks: string }) { this.ticks = "0"; },
    });
    expect(captured.insert).toBe(String(4100 * TPS));
    expect(captured.overwrite).toBe(String(4100 * TPS));
    expect(captured.overwriteTime).toBe(String(4100 * TPS));
    expect(captured.insert).not.toMatch(/e/i);
  });

  it("rejects scientific strings from Time.ticks writes", () => {
    const stored: { ticks: string } = { ticks: "0" };
    const time = {
      get ticks() { return stored.ticks; },
      set ticks(value: string) {
        if (!/^-?\d+$/.test(String(value))) throw new Error("scientific tick write: " + value);
        stored.ticks = String(value);
      },
    };
    expect(withScientificToString(`__setTimeTicks(time, __secondsToTicks(4100))`, { time })).toBe(true);
    expect(stored.ticks).toBe(String(4100 * TPS));
    expect(() => withScientificToString(`time.ticks = (__secondsToTicks(4100)).toString()`, { time })).toThrow(/scientific tick write/);
  });

  it("add_to_timeline, overwrite_clip, importMGT, playhead, and still export use digit helpers", async () => {
    const timeline = await scriptFor(getTimelineTools(options).add_to_timeline, { item_id: "clip", start_seconds: 4100 });
    expect(timeline).toContain("var startTicks = __secondsToTickDigits(4100);");
    expect(timeline).not.toMatch(/__secondsToTicks\(4100\)\.toString\(\)/);

    const overwrite = await scriptFor(getAdvancedTools(options).overwrite_clip, { item_id: "clip", start_seconds: 4100 });
    expect(overwrite).toContain("var startTicks = __secondsToTickDigits(4100);");
    expect(overwrite).toContain("__overwriteItemOnRequestedTracks(seq, item, startTicks");

    const mogrt = await scriptFor(getTextTools(options).import_mogrt, {
      mogrt_path: "/tmp/title.mogrt",
      start_seconds: 4100,
      track_index: 0,
    });
    expect(mogrt).toContain("__secondsToTickDigits(4100)");
    expect(mogrt).not.toMatch(/__secondsToTicks\(4100\)\.toString\(\)/);

    const playhead = await scriptFor(getPlayheadTools(options).set_playhead_position, { time_seconds: 4100 });
    expect(playhead).toContain("var targetDigits = __tickDigits(targetTicks);");
    expect(playhead).toContain("seq.setPlayerPosition(targetDigits);");
    expect(playhead).not.toContain("seq.setPlayerPosition(String(Math.round(targetTicks)));");

    const still = await scriptFor(getExportTools(options).export_frame, { output_path: "/tmp/still.png", time_seconds: 4100 });
    expect(still).toContain("var ticks = __secondsToTickDigits(4100);");
    expect(still).not.toMatch(/__secondsToTicks\(4100\)\.toString\(\)/);
  });
});

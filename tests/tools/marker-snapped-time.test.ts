import { beforeEach, describe, expect, it, vi } from "vitest";
import { runInNewContext } from "node:vm";
import { parse } from "acorn";
vi.mock("../../src/bridge/file-bridge.js", () => ({ sendCommand: vi.fn() }));
import { sendCommand } from "../../src/bridge/file-bridge.js";
import { getHelpersSource } from "../../src/bridge/script-builder.js";
import { getMarkerTools } from "../../src/tools/markers.js";
import { getEditorRequestTools } from "../../src/tools/editor-requests.js";

const TPS = 254016000000;
const FRAME = TPS / 25;
const options = { tempDir: "/tmp/marker-snapped-time" };
const send = vi.mocked(sendCommand);
beforeEach(() => vi.clearAllMocks());

class Clock {
  constructor(private value = 0) {}
  get ticks() { return String(this.value); }
  set ticks(v: string) { this.value = Number(v); }
  get seconds() { return this.value / TPS; }
  set seconds(v: number) { this.value = Math.round(v * TPS); }
}

/** A 25 fps sequence: 10.5 s falls between frames 262 and 263. */
function host() {
  const list: Array<Record<string, any>> = [];
  let undo = 1;
  const markers = {
    createMarker(seconds: number) {
      const start = new Clock(Math.round(seconds * TPS));
      const end = new Clock(Math.round(seconds * TPS));
      const marker: Record<string, any> = {
        guid: `guid-${list.length}`, name: "", comments: "", type: "Comment", color: 0,
        get start() { return start; }, set start(v: number) { start.seconds = v; },
        get end() { return end; }, set end(v: number) { end.seconds = v; },
        setColorByIndex(v: number) { marker.color = v; }, getColorByIndex() { return marker.color; },
      };
      list.push(marker);
      undo++;
      return marker;
    },
    deleteMarker(marker: unknown) { list.splice(list.indexOf(marker as Record<string, any>), 1); undo++; },
    getFirstMarker: () => list[0] ?? null,
    getNextMarker: (m: unknown) => list[list.indexOf(m as Record<string, any>) + 1] ?? null,
    get numMarkers() { return list.length; },
  };
  const seq = { sequenceID: "seq", timebase: String(FRAME), end: String(30 * TPS), markers, videoTracks: { numTracks: 0 }, audioTracks: { numTracks: 0 } };
  const context = {
    Time: Clock, $: { global: {} },
    app: { enableQE() {}, project: { documentID: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", activeSequence: seq, sequences: { numSequences: 1, 0: seq }, rootItem: { children: { numItems: 0 } } } },
    qe: { project: { undoStackIndex: () => undo } },
  };
  send.mockImplementation(async (script) => {
    parse(script, { ecmaVersion: 3, allowReserved: "never" });
    return JSON.parse(String(runInNewContext(`${getHelpersSource()}\n${script}`, context)));
  });
  const at = (seconds: number) => { const m = markers.createMarker(0); m.start.ticks = String(Math.round(seconds * TPS)); m.end.ticks = m.start.ticks; return m; };
  return { list, at };
}

describe("marker times between frames", () => {
  it("add_marker snaps 10.5 s to the 10.52 s frame at 25 fps", async () => {
    const h = host();
    await expect(getMarkerTools(options).add_marker.handler({ time_seconds: 10.5, name: "ten" })).resolves.toMatchObject({ success: true });
    expect(Number(h.list[0].start.ticks)).toBe(263 * FRAME);
  });

  it("delete_marker finds the marker add_marker snapped from the same time", async () => {
    const h = host();
    await getMarkerTools(options).add_marker.handler({ time_seconds: 10.5, name: "ten" });
    await expect(getMarkerTools(options).delete_marker.handler({ time_seconds: 10.5 })).resolves.toMatchObject({ success: true });
    expect(h.list).toHaveLength(0);
  });

  it("delete_marker finds a marker add_markers_batch snapped from the same time", async () => {
    const h = host();
    await expect(getEditorRequestTools(options).add_markers_batch.handler({ markers: [{ time_seconds: 10.5, name: "ten" }] } as never)).resolves.toMatchObject({ success: true });
    expect(Number(h.list[0].start.ticks)).toBe(263 * FRAME);
    await expect(getMarkerTools(options).delete_marker.handler({ time_seconds: 10.5 })).resolves.toMatchObject({ success: true });
    expect(h.list).toHaveLength(0);
  });

  it("update_marker finds the marker add_marker snapped from the same time", async () => {
    const h = host();
    await getMarkerTools(options).add_marker.handler({ time_seconds: 10.5, name: "ten" });
    await expect(getMarkerTools(options).update_marker.handler({ time_seconds: 10.5, name: "renamed" })).resolves.toMatchObject({ success: true });
    expect(h.list[0].name).toBe("renamed");
  });

  it.each(["delete_marker", "update_marker"] as const)("%s prefers a marker exactly at the time over the snapped frame", async (tool) => {
    const h = host();
    const exact = h.at(10.5);
    const snapped = h.at(10.52);
    snapped.name = "snapped";
    const args = tool === "delete_marker" ? { time_seconds: 10.5 } : { time_seconds: 10.5, name: "renamed" };
    await expect(getMarkerTools(options)[tool].handler(args as never)).resolves.toMatchObject({ success: true });
    if (tool === "delete_marker") expect(h.list).toEqual([snapped]);
    else { expect(exact.name).toBe("renamed"); expect(snapped.name).toBe("snapped"); }
  });

  it.each(["delete_marker", "update_marker"] as const)("%s still reports no marker when none sits on the time or its frame", async (tool) => {
    const h = host();
    h.at(10.48);
    const args = tool === "delete_marker" ? { time_seconds: 10.5 } : { time_seconds: 10.5, name: "renamed" };
    await expect(getMarkerTools(options)[tool].handler(args as never)).resolves.toMatchObject({ success: false, error: "No marker found at 10.5s" });
    expect(h.list).toHaveLength(1);
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { runInNewContext } from "node:vm";
import { getHelpersSource } from "../../src/bridge/script-builder.js";
import type { BridgeOptions } from "../../src/bridge/file-bridge.js";

vi.mock("../../src/bridge/file-bridge.js", () => ({
  sendCommand: vi.fn(),
}));

import { sendCommand } from "../../src/bridge/file-bridge.js";
import { getTrackTargetingTools } from "../../src/tools/track-targeting.js";

const send = vi.mocked(sendCommand);
const tools = getTrackTargetingTools({ tempDir: "/tmp/localized-video", timeoutMs: 5000 } as BridgeOptions);

interface HostLabels {
  motion: string; opacity: string; position: string; scale: string; scaleWidth: string; uniformScale: string; rotation: string; anchorPoint: string;
}

const spanish: HostLabels = {
  motion: "Movimiento", opacity: "Opacidad", position: "Posición", scale: "Escala", scaleWidth: "Anchura de escala",
  uniformScale: "Escala uniforme", rotation: "Rotación", anchorPoint: "Punto de anclaje",
};

// Labels from Premiere 26.5's own fr_FR dictionary (MediaCore/AEFilters/Motion
// and /Opacity). Scale has no accent and the apostrophes are straight.
const french: HostLabels = {
  motion: "Trajectoire", opacity: "Opacité", position: "Position", scale: "Echelle", scaleWidth: "Largeur d'échelle",
  uniformScale: "Echelle uniforme", rotation: "Rotation", anchorPoint: "Point d'ancrage",
};

function localizedHost(labels: HostLabels, options: { ignoredWrite?: string; uniform?: boolean } = {}) {
  const values: Record<string, unknown> = {
    [labels.position]: [0.5, 0.5], [labels.scale]: 100, [labels.scaleWidth]: 100,
    [labels.uniformScale]: options.uniform ?? false, [labels.rotation]: 0, [labels.anchorPoint]: [0.5, 0.5], [labels.opacity]: 100,
  };
  function property(displayName: string) {
    return {
      displayName,
      getValue: () => values[displayName],
      setValue: (value: unknown) => { if (displayName !== options.ignoredWrite) values[displayName] = value; },
    };
  }
  function component(displayName: string, matchName: string, names: string[]) {
    const props = names.map(property);
    return { displayName, matchName, properties: { numItems: props.length, ...props } };
  }
  const motion = component(labels.motion, "AE.ADBE Motion", [labels.position, labels.scale, labels.scaleWidth, labels.uniformScale, labels.rotation, labels.anchorPoint]);
  const opacity = component(labels.opacity, "AE.ADBE Opacity", [labels.opacity]);
  const clip = { nodeId: "c1", name: "Video", components: { numItems: 2, 0: motion, 1: opacity } };
  const sequence = { frameSizeHorizontal: 1920, frameSizeVertical: 1080, videoTracks: { numTracks: 1, 0: { clips: { numItems: 1, 0: clip } } }, audioTracks: { numTracks: 0 } };
  send.mockImplementation(async (script: string) => JSON.parse(String(runInNewContext(`${getHelpersSource()}\n${script}`, { app: { project: { activeSequence: sequence } } }))));
  return values;
}

const spanishHost = (ignoredWrite?: string) => localizedHost(spanish, { ignoredWrite });

beforeEach(() => vi.clearAllMocks());

describe("Spanish built-in video controls (#722)", () => {
  it("writes Position in normalized host units and reads it back", async () => {
    const values = spanishHost();
    await expect(tools.set_clip_position.handler({ node_id: "c1", x: 1152, y: 540 })).resolves.toMatchObject({ success: true, data: { verified: true } });
    expect(values["Posición"]).toEqual([0.6, 0.5]);
  });

  it("scales both axes when Escala uniforme is off", async () => {
    const values = spanishHost();
    await expect(tools.set_clip_scale.handler({ node_id: "c1", scale: 120 })).resolves.toMatchObject({ success: true, data: { verified: true, uniformScale: false } });
    expect(values["Escala"]).toBe(120);
    expect(values["Anchura de escala"]).toBe(120);
  });

  it("writes Rotation and Opacity with readback", async () => {
    const values = spanishHost();
    await expect(tools.set_clip_rotation.handler({ node_id: "c1", degrees: 15 })).resolves.toMatchObject({ success: true, data: { verified: true } });
    await expect(tools.set_clip_opacity.handler({ node_id: "c1", opacity: 60 })).resolves.toMatchObject({ success: true, data: { verified: true } });
    expect(values["Rotación"]).toBe(15);
    expect(values["Opacidad"]).toBe(60);
  });

  it("does not claim verified when Premiere ignores the localized write", async () => {
    spanishHost("Rotación");
    await expect(tools.set_clip_rotation.handler({ node_id: "c1", degrees: 15 })).resolves.toMatchObject({ success: false, data: { degrees: 0, requestedDegrees: 15, verified: false, timelineChanged: false } });
  });
});

describe("French built-in video controls", () => {
  it("writes Opacity with readback", async () => {
    const values = localizedHost(french);
    await expect(tools.set_clip_opacity.handler({ node_id: "c1", opacity: 60 })).resolves.toMatchObject({ success: true, data: { verified: true } });
    expect(values["Opacité"]).toBe(60);
  });

  it("scales both axes when Echelle uniforme is off", async () => {
    const values = localizedHost(french);
    await expect(tools.set_clip_scale.handler({ node_id: "c1", scale: 120 })).resolves.toMatchObject({ success: true, data: { verified: true, uniformScale: false } });
    expect(values["Echelle"]).toBe(120);
    expect(values["Largeur d'échelle"]).toBe(120);
  });

  it("scales the renamed Hauteur d'échelle and leaves the width alone when Echelle uniforme is on", async () => {
    const values = localizedHost({ ...french, scale: "Hauteur d'échelle" }, { uniform: true });
    await expect(tools.set_clip_scale.handler({ node_id: "c1", scale: 120 })).resolves.toMatchObject({ success: true, data: { verified: true, uniformScale: true } });
    expect(values["Hauteur d'échelle"]).toBe(120);
    expect(values["Largeur d'échelle"]).toBe(100);
  });

  it.each([["French", french], ["Spanish", spanish]])("sets independent width and height on a %s host", async (_name, labels) => {
    const values = localizedHost(labels, { uniform: true });
    await expect(tools.set_scale_width_height.handler({ node_id: "c1", scale_width: 110, scale_height: 90 })).resolves.toMatchObject({ success: true });
    expect(values[labels.uniformScale]).toBe(false);
    expect(values[labels.scaleWidth]).toBe(110);
    expect(values[labels.scale]).toBe(90);
  });

  it("writes Position and Rotation, which French spells like English", async () => {
    const values = localizedHost(french);
    await expect(tools.set_clip_position.handler({ node_id: "c1", x: 1152, y: 540 })).resolves.toMatchObject({ success: true, data: { verified: true } });
    await expect(tools.set_clip_rotation.handler({ node_id: "c1", degrees: 15 })).resolves.toMatchObject({ success: true, data: { verified: true } });
    expect(values["Position"]).toEqual([0.6, 0.5]);
    expect(values["Rotation"]).toBe(15);
  });

  it("finds Point d'ancrage", async () => {
    const values = localizedHost(french);
    await expect(tools.set_clip_anchor_point.handler({ node_id: "c1", x: 0.25, y: 0.75, units: "normalized" })).resolves.toMatchObject({ success: true });
    expect(values["Point d'ancrage"]).toEqual([0.25, 0.75]);
  });

  it("does not claim verified when Premiere ignores the localized write", async () => {
    localizedHost(french, { ignoredWrite: "Opacité" });
    await expect(tools.set_clip_opacity.handler({ node_id: "c1", opacity: 60 })).resolves.toMatchObject({ success: false });
  });

  it("still refuses a label it does not know", async () => {
    const values = localizedHost({ ...french, opacity: "Transparence" });
    await expect(tools.set_clip_opacity.handler({ node_id: "c1", opacity: 60 })).resolves.toMatchObject({ success: false });
    expect(values["Transparence"]).toBe(100);
  });

  it("keeps the French labels ASCII in the helper source", () => {
    const table = getHelpersSource().match(/var french = \{[^}]*\}/)?.[0] ?? "";
    expect(table).toContain("Echelle uniforme");
    expect(table).toMatch(/^[\x00-\x7f]*$/);
  });
});

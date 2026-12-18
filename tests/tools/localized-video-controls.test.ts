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

function spanishHost(ignoredWrite?: string) {
  const values: Record<string, unknown> = {
    "Posición": [0.5, 0.5], "Escala": 100, "Anchura de escala": 100,
    "Escala uniforme": false, "Rotación": 0, "Opacidad": 100,
  };
  function property(displayName: string) {
    return {
      displayName,
      getValue: () => values[displayName],
      setValue: (value: unknown) => { if (displayName !== ignoredWrite) values[displayName] = value; },
    };
  }
  function component(displayName: string, matchName: string, names: string[]) {
    const props = names.map(property);
    return { displayName, matchName, properties: { numItems: props.length, ...props } };
  }
  const motion = component("Movimiento", "AE.ADBE Motion", ["Posición", "Escala", "Anchura de escala", "Escala uniforme", "Rotación"]);
  const opacity = component("Opacidad", "AE.ADBE Opacity", ["Opacidad"]);
  const clip = { nodeId: "c1", name: "Video", components: { numItems: 2, 0: motion, 1: opacity } };
  const sequence = { frameSizeHorizontal: 1920, frameSizeVertical: 1080, videoTracks: { numTracks: 1, 0: { clips: { numItems: 1, 0: clip } } }, audioTracks: { numTracks: 0 } };
  send.mockImplementation(async (script: string) => JSON.parse(String(runInNewContext(`${getHelpersSource()}\n${script}`, { app: { project: { activeSequence: sequence } } }))));
  return values;
}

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

// pt-BR labels read live from a pt-BR Premiere (Movimento, Posição, Escala,
// Dimensionar largura, Dimensionar uniformemente, Rotação, Opacidade,
// Filtro anti-cintilação).
function portugueseHost() {
  const values: Record<string, unknown> = {
    "Posição": [0.5, 0.5], "Escala": 100, "Dimensionar largura": 100,
    "Dimensionar uniformemente": false, "Rotação": 0, "Filtro anti-cintilação": 0, "Opacidade": 100,
  };
  function property(displayName: string) {
    return { displayName, getValue: () => values[displayName], setValue: (value: unknown) => { values[displayName] = value; } };
  }
  function component(displayName: string, matchName: string, names: string[]) {
    const props = names.map(property);
    return { displayName, matchName, properties: { numItems: props.length, ...props } };
  }
  const motion = component("Movimento", "AE.ADBE Motion", ["Posição", "Escala", "Dimensionar largura", "Dimensionar uniformemente", "Rotação", "Filtro anti-cintilação"]);
  const opacity = component("Opacidade", "AE.ADBE Opacity", ["Opacidade"]);
  const clip = { nodeId: "c1", name: "Video", components: { numItems: 2, 0: motion, 1: opacity } };
  const sequence = { frameSizeHorizontal: 1920, frameSizeVertical: 1080, videoTracks: { numTracks: 1, 0: { clips: { numItems: 1, 0: clip } } }, audioTracks: { numTracks: 0 } };
  send.mockImplementation(async (script: string) => JSON.parse(String(runInNewContext(`${getHelpersSource()}\n${script}`, { app: { project: { activeSequence: sequence } } }))));
  return values;
}

describe("Portuguese built-in video controls", () => {
  it("writes Position, Rotation and Opacity with readback", async () => {
    const values = portugueseHost();
    await expect(tools.set_clip_position.handler({ node_id: "c1", x: 1152, y: 540 })).resolves.toMatchObject({ success: true, data: { verified: true } });
    await expect(tools.set_clip_rotation.handler({ node_id: "c1", degrees: 15 })).resolves.toMatchObject({ success: true, data: { verified: true } });
    await expect(tools.set_clip_opacity.handler({ node_id: "c1", opacity: 60 })).resolves.toMatchObject({ success: true, data: { verified: true } });
    expect(values["Posição"]).toEqual([0.6, 0.5]);
    expect(values["Rotação"]).toBe(15);
    expect(values["Opacidade"]).toBe(60);
  });

  it("scales both axes when Dimensionar uniformemente is off", async () => {
    const values = portugueseHost();
    await expect(tools.set_clip_scale.handler({ node_id: "c1", scale: 120 })).resolves.toMatchObject({ success: true, data: { verified: true, uniformScale: false } });
    expect(values["Escala"]).toBe(120);
    expect(values["Dimensionar largura"]).toBe(120);
  });

  it("finds Movimento for anti-alias and width/height scale", async () => {
    const values = portugueseHost();
    await expect(tools.set_anti_alias_quality.handler({ node_id: "c1", enabled: true })).resolves.toMatchObject({ success: true, data: { verified: true } });
    expect(values["Filtro anti-cintilação"]).toBe(1);
    await expect(tools.set_scale_width_height.handler({ node_id: "c1", scale_width: 110, scale_height: 90 })).resolves.toMatchObject({ success: true });
    expect(values["Dimensionar largura"]).toBe(110);
    expect(values["Escala"]).toBe(90);
  });
});

describe("localized name helpers", () => {
  const helpers = runInNewContext(`${getHelpersSource()}
    ({ intrinsic: __videoIntrinsicPropertyMatches, effect: __effectNameMatches, component: __componentIs, lumetri: __lumetriNameMatches, builtIn: __isBuiltInComponent })`, {}) as {
    intrinsic: (property: { displayName: string }, wanted: string) => boolean;
    effect: (actual: string, wanted: string) => boolean;
    component: (component: { displayName: string; matchName?: string }, wanted: string, matchName?: string) => boolean;
    lumetri: (actual: string, wanted: string) => boolean;
    builtIn: (component: { displayName: string; matchName?: string }) => boolean;
  };

  it("matches pt-BR Blend Mode and Volume Level so their guards still run", () => {
    expect(helpers.intrinsic({ displayName: "Modo de mesclagem" }, "Blend Mode")).toBe(true);
    expect(helpers.intrinsic({ displayName: "Nível" }, "Level")).toBe(true);
    expect(helpers.intrinsic({ displayName: "Mischmodus" }, "Blend Mode")).toBe(false);
  });

  it("matches Lumetri and Warp Stabilizer in English, Spanish and Portuguese only", () => {
    for (const name of ["Lumetri Color", "Color de Lumetri", "Cor de Lumetri"]) expect(helpers.effect(name, "Lumetri Color")).toBe(true);
    expect(helpers.effect("Estabilizador de distorção", "Warp Stabilizer")).toBe(true);
    expect(helpers.effect("Lumetri-Farbe", "Lumetri Color")).toBe(false);
    expect(helpers.component({ displayName: "Anything", matchName: "AE.ADBE Lumetri" }, "Lumetri Color", "AE.ADBE Lumetri")).toBe(true);
  });

  it("matches pt-BR Lumetri Basic Correction labels", () => {
    const pairs: Array<[string, string]> = [["Correção básica", "Basic Correction"], ["Exposição", "Exposure"], ["Realces", "Highlights"], ["Brancos", "Whites"], ["Pretos", "Blacks"], ["Tonalidade", "Tint"], ["Saturação", "Saturation"]];
    for (const [actual, wanted] of pairs) expect(helpers.lumetri(actual, wanted)).toBe(true);
    expect(helpers.lumetri("Exposição", "Contrast")).toBe(false);
  });

  it("treats pt-BR intrinsic components as built in", () => {
    for (const displayName of ["Movimento", "Opacidade", "Remapeamento de tempo", "Volume do canal"]) expect(helpers.builtIn({ displayName })).toBe(true);
  });
});

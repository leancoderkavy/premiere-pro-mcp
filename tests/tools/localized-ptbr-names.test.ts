import { beforeEach, describe, expect, it, vi } from "vitest";
import { runInNewContext } from "node:vm";
import { getHelpersSource } from "../../src/bridge/script-builder.js";
import type { BridgeOptions } from "../../src/bridge/file-bridge.js";

vi.mock("../../src/bridge/file-bridge.js", () => ({
  sendCommand: vi.fn(),
}));

import { sendCommand } from "../../src/bridge/file-bridge.js";
import { getTrackTargetingTools } from "../../src/tools/track-targeting.js";
import { getKeyframeTools } from "../../src/tools/keyframes.js";
import { getEffectsTools } from "../../src/tools/effects.js";
import { getTransitionsTools } from "../../src/tools/transitions.js";
import { getAudioTransitionTools } from "../../src/tools/audio-transitions.js";
import { getCompetitorGapTools } from "../../src/tools/competitor-gaps.js";

const send = vi.mocked(sendCommand);
const bridge = { tempDir: "/tmp/localized-ptbr", timeoutMs: 5000 } as BridgeOptions;
const trackTools = getTrackTargetingTools(bridge);

beforeEach(() => vi.clearAllMocks());

// pt-BR labels below are Premiere's own pt_BR strings (all.tsv dictionary);
// "Nível", "Volume" and "Cor de Lumetri" were also seen on a live pt-BR host.
describe("pt-BR name helpers", () => {
  const helpers = runInNewContext(`${getHelpersSource()}
    ({ component: __componentNameMatches, transition: __transitionNameMatches, transitionCandidates: __transitionNameCandidates,
       effectCandidates: __effectNameCandidates, property: __propertyNameMatches, effectProperty: __effectPropertyNameMatches, rate: __parseLocalizedRate })`, {}) as {
    component: (component: { displayName: string; matchName?: string }, wanted: string) => boolean;
    transition: (actual: string, wanted: string) => boolean;
    transitionCandidates: (name: string) => string[];
    effectCandidates: (name: string) => string[];
    property: (actual: string, wanted: string, component: unknown) => boolean;
    effectProperty: (actual: string, wanted: string) => boolean;
    rate: (text: string) => number;
  };

  it("finds components by English name on a pt-BR host and back", () => {
    expect(helpers.component({ displayName: "Movimento", matchName: "AE.ADBE Motion" }, "Motion")).toBe(true);
    expect(helpers.component({ displayName: "Opacidade", matchName: "AE.ADBE Opacity" }, "Opacity")).toBe(true);
    expect(helpers.component({ displayName: "Anything", matchName: "AE.ADBE Lumetri" }, "Lumetri Color")).toBe(true);
    expect(helpers.component({ displayName: "Cor de Lumetri", matchName: "" }, "Lumetri Color")).toBe(true);
    expect(helpers.component({ displayName: "Desfoque gaussiano", matchName: "" }, "Gaussian Blur")).toBe(true);
    expect(helpers.component({ displayName: "Lumetri Color", matchName: "" }, "Cor de Lumetri")).toBe(true);
    expect(helpers.component({ displayName: "Cortar", matchName: "" }, "Crop")).toBe(true);
    expect(helpers.component({ displayName: "Remapeamento de tempo", matchName: "" }, "Time Remapping")).toBe(true);
    expect(helpers.component({ displayName: "Movimento", matchName: "AE.ADBE Motion" }, "Opacity")).toBe(false);
    expect(helpers.component({ displayName: "Bewegung", matchName: "" }, "Motion")).toBe(false);
  });

  it("maps pt-BR transition names and tries every language for QE", () => {
    expect(helpers.transition("Potência constante", "Constant Power")).toBe(true);
    expect(helpers.transition("Ganho constante", "Constant Gain")).toBe(true);
    expect(helpers.transition("Atenuação exponencial", "Exponential Fade")).toBe(true);
    expect(helpers.transition("Dissolução cruzada", "Cross Dissolve")).toBe(true);
    expect(helpers.transition("Dissolução cruzada", "Constant Power")).toBe(false);
    expect(helpers.transitionCandidates("Constant Power")).toEqual(["Constant Power", "Potencia constante", "Potência constante"]);
    expect(helpers.transitionCandidates("Potência constante")).toEqual(["Potência constante", "Constant Power", "Potencia constante"]);
    expect(helpers.transitionCandidates("Morph Cut")).toEqual(["Morph Cut"]);
    expect(helpers.effectCandidates("Gaussian Blur")).toContain("Desfoque gaussiano");
  });

  it("matches pt-BR Crop, stabilizer and audio property labels", () => {
    const pairs: Array<[string, string]> = [["Esquerda", "Left"], ["Direita", "Right"], ["Superior", "Top"], ["Inferior", "Bottom"], ["Difusão de borda", "Edge Feather"], ["Suavidade", "Smoothness"], ["Método", "Method"], ["Equilíbrio", "Balance"], ["Panorâmica", "Pan"], ["Cor de preenchimento", "Fill Color"], ["Desvio", "Bypass"]];
    for (const [actual, wanted] of pairs) {
      expect(helpers.effectProperty(actual, wanted)).toBe(true);
      expect(helpers.property(actual, wanted, null)).toBe(true);
    }
    expect(helpers.effectProperty("Esquerda", "Right")).toBe(false);
  });

  it("parses pt-BR frame-rate text", () => {
    expect(helpers.rate("29,97 qps")).toBeCloseTo(29.97, 6);
    expect(helpers.rate("23,976 qps")).toBeCloseTo(23.976, 6);
    expect(helpers.rate("25 fps")).toBe(25);
    expect(helpers.rate("29.97 fps")).toBeCloseTo(29.97, 6);
  });
});

function audioHost(panLabel = "Equilíbrio") {
  const values: Record<string, unknown> = { "Nível": 0.5, [panLabel]: 0 };
  function property(displayName: string) {
    return { displayName, getValue: () => values[displayName], setValue: (value: unknown) => { values[displayName] = value; } };
  }
  const volume = { displayName: "Volume", matchName: "Internal Volume Stereo", properties: { numItems: 1, 0: property("Nível") } };
  const balance = { displayName: "Equilíbrio", matchName: "Internal Audio Balance", properties: { numItems: 1, 0: property(panLabel) } };
  const clip = { nodeId: "a1", name: "Audio", components: { numItems: 2, 0: volume, 1: balance } };
  const sequence = { videoTracks: { numTracks: 0 }, audioTracks: { numTracks: 1, 0: { clips: { numItems: 1, 0: clip } } } };
  send.mockImplementation(async (script: string) => JSON.parse(String(runInNewContext(`${getHelpersSource()}\n${script}`, { app: { project: { activeSequence: sequence } } }))));
  return values;
}

describe("pt-BR audio clip controls", () => {
  it("set_clip_volume and get_clip_volume find the Nível property", async () => {
    const values = audioHost();
    const set = await trackTools.set_clip_volume.handler({ node_id: "a1", volume_db: -6 });
    expect(set.success).toBe(true);
    expect(values["Nível"]).not.toBe(0.5);
    const get = await trackTools.get_clip_volume.handler({ node_id: "a1" });
    expect(get.success).toBe(true);
  });

  it("set_clip_pan writes the pt-BR Equilíbrio property", async () => {
    const values = audioHost();
    await expect(trackTools.set_clip_pan.handler({ node_id: "a1", pan: -40 })).resolves.toMatchObject({ success: true, data: { pan: -40, verified: true } });
    expect(values["Equilíbrio"]).toBe(-40);
  });
});

describe("generated scripts use the localized lookups", () => {
  beforeEach(() => send.mockResolvedValue({ success: true, data: {} }));

  it("keyframe and effect tools match components through __componentNameMatches", async () => {
    const keyframes = getKeyframeTools(bridge);
    await keyframes.add_keyframe.handler({ node_id: "c1", effect_name: "Motion", property_name: "Scale", time_seconds: 0, value: 120 } as never);
    expect(send.mock.calls[0][0]).toContain('__componentNameMatches(clip.components[i], "Motion")');
    const effects = getEffectsTools(bridge);
    await effects.remove_effect.handler({ node_id: "c1", effect_name: "Gaussian Blur" } as never);
    await effects.apply_effect.handler({ node_id: "c1", effect_name: "Gaussian Blur" } as never);
    const scripts = send.mock.calls.map((call) => String(call[0])).join("\n");
    expect(scripts).toContain("__componentNameMatches(clip.components[i], effectName)");
    expect(scripts).toContain('__qeEffectByLocalizedName("video", effectName)');
  });

  it("transition tools resolve names through the alias table", async () => {
    const audio = getAudioTransitionTools(bridge);
    await audio.add_audio_transition.handler({ track_index: 0, cut_point_seconds: 2 } as never);
    expect(send.mock.calls[0][0]).toContain("__qeTransitionByLocalizedName('audio', name)");
    expect(send.mock.calls[0][0]).toContain("var transitionName = 'Constant Power';");
    const video = getTransitionsTools(bridge);
    await video.add_transition_to_clip.handler({ node_id: "c1", transition_name: "Cross Dissolve" } as never);
    expect(send.mock.calls[1][0]).toContain('__qeTransitionByLocalizedName("video", transitionName)');
  });

  it("crop_clip accepts pt-BR Cortar and its property labels", async () => {
    const tools = getCompetitorGapTools(bridge);
    await tools.crop_clip.handler({ node_id: "c1", left: 10 });
    const script = String(send.mock.calls[0][0]);
    expect(script).toContain('__componentNameMatches(component, "Crop")');
    expect(script).toContain('__qeEffectByLocalizedName("video", "Crop")');
    expect(script).toContain("__propertyNameMatches(crop.properties[p].displayName, request.name, crop)");
  });

  it("the clip duration check reads pt-BR qps timebases", () => {
    expect(String(getTrackTargetingTools.toString())).toContain("(Hz|fps|qps)");
  });
});

describe("QE transition lookup on a pt-BR host", () => {
  it("falls back from the English name to the pt-BR one", () => {
    const asked: string[] = [];
    const found = runInNewContext(`${getHelpersSource()}\n__qeTransitionByLocalizedName("audio", "Constant Power")`, {
      qe: { project: { getAudioTransitionByName: (name: string) => { asked.push(name); return name === "Potência constante" ? { name } : null; } } },
    }) as { name: string } | null;
    expect(found).toEqual({ name: "Potência constante" });
    expect(asked).toEqual(["Constant Power", "Potencia constante", "Potência constante"]);
  });
});

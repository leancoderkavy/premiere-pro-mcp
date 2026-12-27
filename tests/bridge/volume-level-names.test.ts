import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { getHelpersSource } from "../../src/bridge/script-builder.js";
import { VOLUME_LEVEL_HELPER, VOLUME_LEVEL_NAMES } from "../../src/bridge/volume-level-names.js";

const isLevel = (displayName: unknown) =>
  runInNewContext(`${getHelpersSource()}\n__isVolumeLevel(property)`, { property: { displayName } });

describe("Volume Level names (#1110)", () => {
  it("covers each of the ten languages Premiere ships once", () => {
    expect(new Set(VOLUME_LEVEL_NAMES).size).toBe(10);
  });

  it.each(VOLUME_LEVEL_NAMES)("recognizes %s", (name) => {
    expect(isLevel(name)).toBe(true);
  });

  it.each(["Bypass", "Mute", "level", "Pegel links", "toString", "", undefined])("does not take %s for the level", (name) => {
    expect(isLevel(name)).toBe(false);
  });

  it("emits only ASCII, so the comparison does not depend on the file encoding", () => {
    expect(VOLUME_LEVEL_HELPER).toMatch(/^[\x20-\x7e\n]+$/);
    expect(VOLUME_LEVEL_HELPER).toContain('"N\\u00edvel"');
  });
});

/**
 * Display names of the built-in Volume component's Level parameter in every
 * language Premiere Pro ships. CEP exposes no language-independent name for a
 * component parameter, so the name has to be matched. Source: the key
 * `$$$/dvaaudiofilters/filters/mediacore/Level` in the dictionaries of
 * Premiere Pro 26.5.2. "Nivel" (#710) and "Pegel" (#1110) were also read on a
 * live host.
 */
export const VOLUME_LEVEL_NAMES: readonly string[] = [
  "Level", // en_US
  "Nivel", // es_ES
  "Pegel", // de_DE
  "Niveau", // fr_FR
  "Livello", // it_IT
  "Nível", // pt_BR
  "Уровень", // ru_RU
  "レベル", // ja_JP
  "레벨", // ko_KR
  "级别", // zh_CN
];

// Written as \u escapes so the comparison does not depend on how ExtendScript
// decodes the helper file.
const asciiLiteral = (name: string) =>
  JSON.stringify(name).replace(/[^\x20-\x7e]/g, (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));

/** ES3 helper: true when a parameter of the Volume component is its Level. */
export const VOLUME_LEVEL_HELPER = `
var __VOLUME_LEVEL_NAMES = [${VOLUME_LEVEL_NAMES.map(asciiLiteral).join(", ")}];
function __isVolumeLevel(property) {
  var name = String(property.displayName);
  for (var i = 0; i < __VOLUME_LEVEL_NAMES.length; i++) if (name === __VOLUME_LEVEL_NAMES[i]) return true;
  return false;
}
`;

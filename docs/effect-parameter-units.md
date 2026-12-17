# Effect parameter units

get_effect_properties retains raw value and adds display_value, unit and unit_mapping for the exact supported controls below. set_effect_property defaults to value_unit=raw. Explicit display uses the inspected display unit; unknown mappings refuse before writes even if allow_out_of_range_audio_value is true. Existing raw writes and normalized-audio warnings remain. Boolean/text/colour controls retain their existing representation.

| Exact component/control | Display unit | Mapping/evidence |
| --- | --- | --- |
| Intrinsic audioVolume / AE.ADBE Volume / Internal Volume family: Level or Nivel | dB | Existing Volume tool contract: 20 log10(raw)+15; raw 1 is +15 dB. Raw 0 reports null display_value for silence. Display writes require finite representable dB at most +15. |
| AE.ADBE Motion / ADBE Motion: Scale | percent | Existing set_scale/set_clip_transform contract; raw and percent coincide. |
| Same Motion identity: Rotation | degrees | Existing set_rotation writes degrees directly. |
| Same Motion identity: Position | pixels | Existing set_position conversion: raw normalized pair multiplied by fresh sequence frame width/height; missing dimensions refuse display writes. |

These bounded rules use existing tool contracts and fixtures, tagged existing_tool_contract. Every row retains needs_live=true until the new unit route is checked on the host. Exact component identity and listed control names are required; another effect called Motion does not inherit a mapping. Other localized controls remain raw until their identities are established. Duplicate names still require property_index.

| Audited effect | Controls requiring live evidence | Status |
| --- | --- | --- |
| Hard Limiter | Input Boost, Maximum Amplitude, timing controls | unverified_needs_live |
| Parametric Equalizer | Band gain and frequency curves | unverified_needs_live |
| DeNoise | Amount curve | unverified_needs_live |
| Dynamics | Threshold, ratio, attack/release | unverified_needs_live |
| Amplify | Gain curve | unverified_needs_live |
| Channel Volume | Per-channel curve, distinct from Volume Level | unverified_needs_live |
| Lumetri Color | Basic Correction slider units and section identities | unverified_needs_live |
| Gaussian Blur / Impact Blur | Blurriness versus Amount identities and units | unverified_needs_live |

A normalized number does not establish a linear percentage, dB, frequency or time curve. These controls report unit=raw, no invented display_value, and an explicit mapping status. Capture exact match name, property index, UI display and raw value at multiple settings before proposing another rule. Audio mappings also need short rendered before/after measurements.

Display writes retain the native setter/readback path. Additional display comparison checks dB within 0.01 and Position within half a pixel; scalar identity mappings retain existing numeric precision. Low Volume gains clamped to raw zero fail display verification even when the old raw tolerance would accept them. No limiter adjustment or backend fallback. Native UI, rendering and compatibility checks remain pending.

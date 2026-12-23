import type { CommandResult } from "../bridge/file-bridge.js";
import { premiereLevelToDb } from "./track-targeting.js";
const motion=["AE.ADBE Motion","ADBE Motion"];
export const EFFECT_UNIT_RULES = [
 {matchNames:motion,names:["Scale"],kind:"identity",unit:"percent",evidence:"Existing set_scale/set_clip_transform raw-percent contract and stored-value fixtures in track-targeting.ts.",status:"existing_tool_contract"},
 {matchNames:motion,names:["Rotation"],kind:"identity",unit:"degrees",evidence:"Existing set_rotation writes degrees directly and verifies stored Rotation in track-targeting.ts.",status:"existing_tool_contract"},
 {matchNames:motion,names:["Position"],kind:"position",unit:"pixels",evidence:"Existing set_position and __sequenceFrameSize convert sequence pixels to normalized Motion Position; RESEARCH.md records center 0.5,0.5.",status:"existing_tool_contract"},
 {matchNames:["audioVolume","AE.ADBE Volume"],matchPrefix:"Internal Volume ",names:["Level","Nivel"],kind:"volume",unit:"dB",evidence:"Existing Volume Level conversion in audio.ts and track-targeting.ts: raw 1 is +15 dB, raw 0 is silence.",status:"existing_tool_contract"},
] as const;
export const EFFECT_UNIT_AUDIT = [
 {effect:"Hard Limiter",controls:"Input Boost, Maximum Amplitude, Look-Ahead, Release",status:"unverified_needs_live",reason:"Normalized values do not establish the displayed dB or time curve."},
 {effect:"Parametric Equalizer",controls:"Band gain and frequency",status:"unverified_needs_live",reason:"Band names and normalized gain/frequency curves require measured host evidence."},
 {effect:"DeNoise",controls:"Amount",status:"unverified_needs_live",reason:"A 0–1 raw value alone does not prove a linear percentage."},
 {effect:"Dynamics",controls:"Threshold, ratio, attack and release",status:"unverified_needs_live",reason:"Multiple control-specific curves are not documented by the existing fixtures."},
 {effect:"Amplify",controls:"Gain",status:"unverified_needs_live",reason:"Effect gain is not the established intrinsic Volume Level mapping."},
 {effect:"Channel Volume",controls:"Per-channel level",status:"unverified_needs_live",reason:"Intrinsic identity does not prove the Volume Level curve applies to each channel."},
 {effect:"Lumetri Color",controls:"Basic Correction sliders",status:"unverified_needs_live",reason:"Section identity and raw-to-display slider units need direct evidence; repeated names must retain property_index."},
 {effect:"Gaussian Blur",controls:"Blurriness or Amount",status:"unverified_needs_live",reason:"Legacy Gaussian and Impact Blur have different identities/control names; no generic pixel curve is assumed."},
 {effect:"Motion",controls:"Scale, Position, Rotation",status:"existing_tool_contract",reason:"Only the bounded exact-match rules above reuse established tool conversions; fresh native verification remains pending."},
] as const;
function ruleFor(matchName:unknown,name:unknown){return EFFECT_UNIT_RULES.find(r=>typeof matchName==="string"&&((r.matchNames as readonly string[]).includes(matchName)||('matchPrefix' in r&&matchName.startsWith(r.matchPrefix)))&&(r.names as readonly unknown[]).includes(name));}
const finite=(v:unknown):v is number=>typeof v==='number'&&Number.isFinite(v);
function display(rule:ReturnType<typeof ruleFor>,value:unknown,context:any):unknown{
 if(!rule)return undefined;
 if(rule.kind==='identity')return finite(value)?value:undefined;
 if(rule.kind==='volume')return finite(value)&&value>=0&&value<=1?premiereLevelToDb(value):undefined;
 if(Array.isArray(value)&&value.length===2&&value.every(finite)&&finite(context?.width)&&context.width>0&&finite(context?.height)&&context.height>0)return [value[0]*context.width,value[1]*context.height];
 return undefined;
}
function annotate(property:Record<string,any>,matchName:unknown,context:unknown){if(typeof property.displayName!=='string'||!property.displayName.trim()||property.valueType==='color_argb'||(!finite(property.value)&&!(Array.isArray(property.value)&&property.value.length>0&&property.value.every(finite))))return property;const rule=ruleFor(matchName,property.displayName),value=display(rule,property.value,context);return {...property,unit:value===undefined?'raw':rule!.unit,...(value===undefined?{}:{display_value:value}),unit_mapping:{status:value===undefined?'unverified_needs_live':rule!.status,basis:value===undefined?'No established raw-to-display mapping for this exact component/control and readable context.':rule!.evidence,needs_live:true}};}
export function annotateEffectUnits(result:CommandResult):CommandResult{if(!result.success||!result.data||typeof result.data!=='object'||Array.isArray(result.data))return result;const d=result.data as Record<string,any>;if(!Array.isArray(d.properties))return result;return {...result,data:{...d,properties:d.properties.map((p:any)=>p&&typeof p==='object'?annotate(p,d.matchName,d.unitContext):p)}};}
export function annotateEffectWriteUnits(result:CommandResult):CommandResult{if(!result.data||typeof result.data!=='object'||Array.isArray(result.data))return result;const d=result.data as Record<string,any>;if(!d.propertyDisplayName)return result;const property=annotate({displayName:d.propertyDisplayName,value:d.value},d.matchName,d.unitContext);if(property.unit===undefined)return result;return {...result,data:{...d,unit:property.unit,...('display_value' in property?{display_value:property.display_value}:{}),unit_mapping:property.unit_mapping}};}
export const EFFECT_UNIT_HELPERS=`
var __effectUnitRules=${JSON.stringify(EFFECT_UNIT_RULES)};
function __effectUnitContext(){var size={width:null,height:null};try{if(typeof __sequenceFrameSize==="function"&&typeof app!=="undefined"&&app.project&&app.project.activeSequence)size=__sequenceFrameSize(app.project.activeSequence);}catch(contextError){}return {width:isFinite(size.width)&&size.width>0?size.width:null,height:isFinite(size.height)&&size.height>0?size.height:null};}
function __effectUnitRule(comp,prop){
 var match=String(comp.matchName||""),name=String(prop.displayName||""),rule=null;
 for(var i=0;i<__effectUnitRules.length;i++){var candidate=__effectUnitRules[i],matched=false;for(var m=0;m<candidate.matchNames.length;m++)if(candidate.matchNames[m]===match)matched=true;if(candidate.matchPrefix&&match.indexOf(candidate.matchPrefix)===0)matched=true;if(!matched)continue;for(var n=0;n<candidate.names.length;n++)if(candidate.names[n]===name)rule=candidate;}
 return rule;
}
function __effectDisplayToRaw(comp,prop,value){
 var rule=__effectUnitRule(comp,prop);
 if(!rule)return {ok:false,error:"Display units are unverified for this exact effect/property; use the inspected raw value and verify rendered output. No write attempted."};
 var current;try{current=prop.getValue();}catch(e){return {ok:false,error:"Current raw value is unreadable; no display-unit write attempted"};}
 if(rule.kind==="position"){var size=__effectUnitContext();if(!(value instanceof Array)||value.length!==2||!(current instanceof Array)||current.length!==2||!size.width||!size.height)return {ok:false,error:"Motion Position display units require a numeric pixel pair, readable raw pair and sequence dimensions"};for(var i=0;i<2;i++)if(typeof value[i]!=="number"||!isFinite(value[i])||typeof current[i]!=="number"||!isFinite(current[i]))return {ok:false,error:"Motion Position values must be finite"};return {ok:true,value:[value[0]/size.width,value[1]/size.height],unit:rule.unit};}
 if(typeof value!=="number"||!isFinite(value)||typeof current!=="number"||!isFinite(current))return {ok:false,error:"Display units require finite numeric values"};
 if(rule.kind==="volume"){if(current<0||current>1||value>15)return {ok:false,error:"Volume display mapping requires raw 0–1 and at most +15 dB"};var raw=Math.pow(10,(value-15)/20);if(!(raw>0)||!isFinite(raw))return {ok:false,error:"Display gain cannot be represented; use raw 0 for silence"};return {ok:true,value:raw,unit:rule.unit};}
 return {ok:true,value:value,unit:rule.unit};
}
function __effectDisplayMatches(comp,prop,raw,wanted){
 var rule=__effectUnitRule(comp,prop);if(!rule)return false;
 if(rule.kind==="volume")return typeof raw==="number"&&isFinite(raw)&&raw>0&&Math.abs(20*Math.log(raw)/Math.LN10+15-wanted)<=0.01;
 if(rule.kind==="position"){var size=__effectUnitContext();return raw instanceof Array&&raw.length===2&&typeof raw[0]==="number"&&typeof raw[1]==="number"&&isFinite(raw[0])&&isFinite(raw[1])&&size.width>0&&size.height>0&&Math.abs(raw[0]*size.width-wanted[0])<=0.5&&Math.abs(raw[1]*size.height-wanted[1])<=0.5;}
 return typeof raw==="number"&&isFinite(raw)&&Math.abs(raw-wanted)<=0.0001;
}
`;

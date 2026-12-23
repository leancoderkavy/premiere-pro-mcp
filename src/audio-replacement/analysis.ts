import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { parseEbur128Summary } from "../tools/audio.js";
const exec=promisify(execFile);
export const RATE=16000,WINDOW=60;
export async function fileEvidence(path:string){if(!isAbsolute(path)||path.length>4096||/[\x00-\x1f\x7f]/.test(path))throw Error("Audio path must be absolute bounded local text");const s=await stat(path);if(!s.isFile())throw Error("Audio path must be a regular file");return {path,size:s.size,mtimeMs:s.mtimeMs,ino:s.ino};}
export async function probeAudio(path:string){await fileEvidence(path);const {stdout}=await exec('ffprobe',['-v','error','-select_streams','a:0','-show_entries','stream=sample_rate,duration:format=duration','-of','json',path],{timeout:30000,maxBuffer:65536});const p=JSON.parse(stdout),duration=Number(p.streams?.[0]?.duration??p.format?.duration),sampleRate=Number(p.streams?.[0]?.sample_rate);if(!Number.isFinite(duration)||duration<=0||!Number.isInteger(sampleRate)||sampleRate<8000||sampleRate>384000)throw Error("Readable audio duration and sample rate required");return {duration,sampleRate};}
/**
 * Premiere places a file's picture as well when it overwrites from an audio track, which
 * would cover the edit. Embedded cover art is not imported as video, so it is allowed.
 */
export async function assertAudioOnly(path: string): Promise<void> {
  const { stdout } = await exec("ffprobe", ["-v", "error", "-select_streams", "v", "-show_entries", "stream=codec_name:stream_disposition=attached_pic", "-of", "json", path], { timeout: 30000, maxBuffer: 65536 });
  const streams: { disposition?: { attached_pic?: number } }[] = JSON.parse(stdout).streams ?? [];
  if (streams.some((stream) => stream.disposition?.attached_pic !== 1)) throw Error("The replacement file contains video, which Premiere would place over the picture; export it as audio only (for example WAV) and preview again");
}
export async function decodeMono(path:string,start:number,duration:number){if(!Number.isFinite(start)||start<0||!Number.isFinite(duration)||duration<=0||duration>WINDOW)throw Error("Decode window must be positive and at most 60 seconds");const {stdout}=await exec('ffmpeg',['-nostdin','-v','error','-ss',String(start),'-i',path,'-t',String(duration),'-vn','-ac','1','-ar',String(RATE),'-f','f32le','pipe:1'],{encoding:'buffer',timeout:120000,maxBuffer:RATE*WINDOW*4+65536});if(stdout.length%4||stdout.length>RATE*WINDOW*4)throw Error("Unexpected bounded PCM output");const samples=new Float32Array(stdout.length/4);for(let i=0;i<samples.length;i++){const value=stdout.readFloatLE(i*4);if(!Number.isFinite(value))throw Error("Non-finite decoded audio");samples[i]=value;}return samples;}
const score=(a:ArrayLike<number>,b:ArrayLike<number>,lag:number,stride=1)=>{const start=Math.max(0,-lag),end=Math.min(b.length,a.length-lag);if(end-start<Math.min(RATE/stride,Math.min(a.length,b.length)*.8))return -1;let n=0,x=0,y=0,xx=0,yy=0,xy=0;for(let i=start;i<end;i+=stride){const av=a[i+lag],bv=b[i];n++;x+=av;y+=bv;xx+=av*av;yy+=bv*bv;xy+=av*bv;}const va=xx-x*x/n,vb=yy-y*y/n;return va>1e-12&&vb>1e-12?Math.abs((xy-x*y/n)/Math.sqrt(va*vb)):-1;};
function envelope(samples:Float32Array){const out=new Float32Array(Math.floor(samples.length/160));for(let i=0;i<out.length;i++){let power=0;for(let j=0;j<160;j++)power+=samples[i*160+j]**2;out[i]=Math.sqrt(power/160);}return out;}
export function correlateAudio(target:Float32Array,replacement:Float32Array){
 if(target.length<RATE||replacement.length<RATE||target.length>RATE*WINDOW||replacement.length>RATE*WINDOW)throw Error("Correlation needs 1–60 seconds of bounded mono 16 kHz audio");
 const a=envelope(target),b=envelope(replacement),ranked:{lag:number;score:number}[]=[];
 // Envelope correlation bounds the search; raw PCM refines to one 16 kHz sample.
 for(let lag=-Math.min(3000,b.length-100);lag<=Math.min(3000,a.length-100);lag++)ranked.push({lag,score:score(a,b,lag)});
 ranked.sort((x,y)=>y.score-x.score);const best=ranked[0],second=ranked.find(x=>Math.abs(x.lag-best.lag)>100)?.score??0;
 if(!best||best.score<.7||best.score-second<.08)throw Error("Audio sync confidence is low or ambiguous; review an explicit offset_seconds instead");
 const center=best.lag*160;let lag=center,confidence=-1;for(let candidate=Math.max(-RATE*30,center-160);candidate<=Math.min(RATE*30,center+160);candidate++){const value=score(target,replacement,candidate,8);if(value>confidence){confidence=value;lag=candidate;}}
 const result={offsetSeconds:lag/RATE,confidence:Math.min(best.score,confidence),coarseConfidence:best.score,peakMargin:best.score-second,windowSeconds:Math.min(target.length,replacement.length)/RATE,resolutionSeconds:1/RATE};
 if(result.confidence<.7)throw Error("Raw audio correlation did not confirm the envelope match; use a reviewed explicit offset_seconds");return result;
}
/** Coarse search: 25 energy values per second from 4 kHz mono, so a whole interview stays small. */
const COARSE_RATE = 4000, COARSE_BLOCK = 160, COARSE_HZ = COARSE_RATE / COARSE_BLOCK;
export const MAX_SYNC_SECONDS = 7200;
export async function decodeCoarseEnvelope(path: string, start: number, duration: number): Promise<Float32Array> {
  if (!Number.isFinite(start) || start < 0 || !Number.isFinite(duration) || duration <= 0 || duration > MAX_SYNC_SECONDS) throw Error("Audio sync searches at most 2 hours per file; review an explicit offset_seconds instead");
  const { stdout } = await exec("ffmpeg", ["-nostdin", "-v", "error", "-ss", String(start), "-i", path, "-t", String(duration), "-vn", "-ac", "1", "-ar", String(COARSE_RATE), "-f", "s16le", "pipe:1"], { encoding: "buffer", timeout: 300000, maxBuffer: COARSE_RATE * 2 * (MAX_SYNC_SECONDS + 1) });
  const out = new Float32Array(Math.floor(stdout.length / 2 / COARSE_BLOCK));
  for (let i = 0; i < out.length; i++) {
    let power = 0;
    for (let j = 0; j < COARSE_BLOCK; j++) power += (stdout.readInt16LE((i * COARSE_BLOCK + j) * 2) / 32768) ** 2;
    out[i] = Math.sqrt(power / COARSE_BLOCK);
  }
  return out;
}
/** Best lag of the shorter envelope (first minute) against all of the longer one. */
export function coarseOffset(target: Float32Array, replacement: Float32Array): { offsetSeconds: number; margin: number } {
  const replacementIsShorter = replacement.length <= target.length;
  const needle = (replacementIsShorter ? replacement : target).subarray(0, WINDOW * COARSE_HZ);
  const haystack = replacementIsShorter ? target : replacement;
  if (needle.length < COARSE_HZ) throw Error("Audio sync needs at least 1 second of audio in both files");
  const edge = Math.floor(needle.length * 0.2);
  const ranked: { lag: number; score: number }[] = [];
  for (let lag = -edge; lag <= haystack.length - needle.length + edge; lag++) ranked.push({ lag, score: score(haystack, needle, lag) });
  ranked.sort((x, y) => y.score - x.score);
  const best = ranked[0], second = ranked.find((x) => Math.abs(x.lag - best.lag) > COARSE_HZ)?.score ?? 0;
  if (best.score < 0.7 || best.score - second < 0.08) throw Error("Audio sync confidence is low or ambiguous; review an explicit offset_seconds instead");
  const offset = best.lag / COARSE_HZ;
  return { offsetSeconds: replacementIsShorter ? offset : -offset, margin: best.score - second };
}
/**
 * Find where the replacement file sits against the clip. The coarse pass covers both whole
 * ranges; correlateAudio then has to confirm the same match on at most 60 s of real samples.
 */
export async function findSync(original: { path: string; start: number; duration: number }, replacement: { path: string; duration: number }, decode = { decodeCoarseEnvelope, decodeMono }) {
  const coarse = coarseOffset(await decode.decodeCoarseEnvelope(original.path, original.start, original.duration), await decode.decodeCoarseEnvelope(replacement.path, 0, replacement.duration));
  const targetStart = Math.max(0, coarse.offsetSeconds), replacementStart = Math.max(0, -coarse.offsetSeconds);
  const window = Math.min(WINDOW, original.duration - targetStart, replacement.duration - replacementStart);
  const fine = correlateAudio(await decode.decodeMono(original.path, original.start + targetStart, window), await decode.decodeMono(replacement.path, replacementStart, window));
  return { ...fine, offsetSeconds: targetStart - replacementStart + fine.offsetSeconds, peakMargin: Math.min(coarse.margin, fine.peakMargin), searchedReplacementSeconds: replacement.duration };
}
export async function measureRange(path:string,start:number,duration:number){const {stderr}=await exec('ffmpeg',['-nostdin','-hide_banner','-ss',String(start),'-i',path,'-t',String(duration),'-vn','-af','ebur128=peak=true','-f','null','-'],{timeout:300000,maxBuffer:16*1024*1024});const measurement=parseEbur128Summary(stderr);if(measurement.integratedLufs===null||measurement.truePeakDbfs===null)throw Error("Placed file range has no measurable loudness/true peak");return measurement;}
/** ffprobe prints six decimals, so a file that ends exactly on a frame can read up to 1 microsecond short. */
const PROBE_ROUNDING_SECONDS=0.000001;
export function placementRange(startTicks:string,endTicks:string,frameTicks:string,duration:number,offset:number){const frame=BigInt(frameTicks),tps=254016000000n,start=BigInt(startTicks),end=BigInt(endTicks);if(frame*240n<tps||frame>tps||!Number.isFinite(duration)||duration<=0||!Number.isFinite(offset)||Math.abs(offset)>86400)throw Error("Invalid replacement clock, duration or offset");const origin=BigInt(Math.round((Number(start)+offset*Number(tps))/Number(frame)))*frame,delta=origin-start,available=BigInt(Math.floor((duration+PROBE_ROUNDING_SECONDS)*Number(tps)/Number(frame)))*frame;const first=start>origin?start:origin,at=((first+frame-1n)/frame)*frame,limit=origin+available,last=limit<end?limit:end,until=(last/frame)*frame,sourceIn=at-origin;if(until<=at)throw Error("Replacement and target do not overlap after frame snapping");return {startTicks:String(at),endTicks:String(until),sourceInTicks:String(sourceIn),sourceOutTicks:String(sourceIn+until-at),requestedOffsetSeconds:offset,appliedOffsetSeconds:Number(delta)/Number(tps),durationSeconds:Number(until-at)/Number(tps),sourceInSeconds:Number(sourceIn)/Number(tps)};}

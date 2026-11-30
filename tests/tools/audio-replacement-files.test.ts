import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { decodeMono, probeAudio, measureRange, fileEvidence } from '../../src/audio-replacement/analysis.js';
it('decodes bounded mono PCM and measures only a synthetic file range',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'replacement-audio-'));try{const rate=16000,count=rate*2,bytes=Buffer.alloc(44+count*2);bytes.write('RIFF',0);bytes.writeUInt32LE(bytes.length-8,4);bytes.write('WAVEfmt ',8);bytes.writeUInt32LE(16,16);bytes.writeUInt16LE(1,20);bytes.writeUInt16LE(1,22);bytes.writeUInt32LE(rate,24);bytes.writeUInt32LE(rate*2,28);bytes.writeUInt16LE(2,32);bytes.writeUInt16LE(16,34);bytes.write('data',36);bytes.writeUInt32LE(count*2,40);for(let i=0;i<count;i++)bytes.writeInt16LE(Math.round(Math.sin(i/rate*Math.PI*2*440)*5000),44+i*2);const path=join(dir,'source tone.wav');await writeFile(path,bytes);expect(await probeAudio(path)).toMatchObject({duration:2,sampleRate:rate});expect((await fileEvidence(path)).size).toBe(bytes.length);const samples=await decodeMono(path,.5,1);expect(samples.length).toBe(rate);expect(Math.max(...samples)).toBeGreaterThan(.1);const loudness=await measureRange(path,.5,1);expect(loudness.integratedLufs).not.toBeNull();expect(loudness.truePeakDbfs).toBeLessThan(-10);await expect(decodeMono(path,0,61)).rejects.toThrow('at most 60');}finally{await rm(dir,{recursive:true});}
},30000);

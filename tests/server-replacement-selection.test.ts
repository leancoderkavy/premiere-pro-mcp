import { afterEach, expect, it, vi } from 'vitest';
const state=vi.hoisted(()=>({run:(_script:string):any=>({success:false})}));
vi.mock('../src/bridge/file-bridge.js',async original=>({...await original<typeof import('../src/bridge/file-bridge.js')>(),sendCommand:vi.fn(async(s:string)=>state.run(s))}));
vi.mock('../src/audio-replacement/analysis.js',async original=>({...await original<typeof import('../src/audio-replacement/analysis.js')>(),fileEvidence:vi.fn(async(path:string)=>({path,size:100,mtimeMs:1,ino:2})),assertAudioOnly:vi.fn(async()=>undefined),probeAudio:vi.fn(async()=>({duration:20,sampleRate:48000}))}));
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createServer } from '../src/server.js';
import { cleanupTempDirs, makePrivateBridgeTempDir } from './helpers/temp-dir.js';
import { replacementHost } from './helpers/replacement-host.js';
afterEach(()=>{vi.unstubAllEnvs();vi.clearAllMocks();cleanupTempDirs();});
it.each(['full','compact'] as const)('round-trips replacement preview through %s selected schemas',async schemaProfile=>{
 vi.stubEnv('PREMIERE_CONTEXT_BACKEND','memory');vi.stubEnv('PREMIERE_MCP_CAPABILITIES','inspect,edit,filesystem');const host=replacementHost();state.run=host.run;
 const server=createServer({tempDir:makePrivateBridgeTempDir('replacement-selection-'),timeoutMs:1000},{schemaProfile,toolList:'preview_replace_clip_audio,replace_clip_audio',telemetry:{enabled:false,capture(){},async shutdown(){}}});const client=new Client({name:'replacement-selection',version:'1.0.0'}),[a,b]=InMemoryTransport.createLinkedPair();await Promise.all([client.connect(a),server.connect(b)]);
 try{const p:any=await client.callTool({name:'preview_replace_clip_audio',arguments:{node_id:'original-audio',project_item_id:'replacement-item',sync:'offset_seconds',offset_seconds:1}});expect(p.structuredContent).toMatchObject({ok:true,data:{preview:true}});const r:any=await client.callTool({name:'replace_clip_audio',arguments:p.structuredContent.data.apply_arguments});expect(r.structuredContent).toMatchObject({ok:true,receipt:{outcome:'verified'},data:{undoSteps:null,multipleUndo:null,undoIndexDelta:6,audibleSyncVerified:false}});expect(host.picture.disabled).toBe(false);const bad:any=await client.callTool({name:'replace_clip_audio',arguments:{node_id:'original-audio',preview_token:'absent',confirm:true,offset_seconds:'guess'}});expect(bad.isError).toBe(true);}finally{await client.close();await server.close();}
});

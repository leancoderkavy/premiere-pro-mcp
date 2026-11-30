import { afterEach, expect, it, vi } from "vitest";
const state=vi.hoisted(()=>({run:(_script:string):any=>({success:false,error:"No fake host"})}));
vi.mock("../src/bridge/file-bridge.js",async original=>({...await original<typeof import("../src/bridge/file-bridge.js")>(),sendCommand:vi.fn(async(script:string)=>state.run(script))}));
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createServer } from "../src/server.js";
import { cleanupTempDirs, makePrivateBridgeTempDir } from "./helpers/temp-dir.js";
import { pauseHost, TPS } from "./helpers/pause-host.js";
afterEach(()=>{vi.unstubAllEnvs();vi.clearAllMocks();cleanupTempDirs();});
it.each(["full","compact"] as const)("round-trips pause preview through %s selected-tool schemas",async schemaProfile=>{
 vi.stubEnv("PREMIERE_CONTEXT_BACKEND","memory");vi.stubEnv("PREMIERE_MCP_CAPABILITIES","inspect,edit");const host=pauseHost(true);state.run=host.run;
 const server=createServer({tempDir:makePrivateBridgeTempDir("pause-selection-"),timeoutMs:1000},{schemaProfile,toolList:"preview_tighten_pause,tighten_pause",telemetry:{enabled:false,capture(){},async shutdown(){}}});
 const client=new Client({name:"pause-selection",version:"1.0.0"}),[a,b]=InMemoryTransport.createLinkedPair();await Promise.all([client.connect(a),server.connect(b)]);
 try{const listed=await client.listTools();expect(listed.tools.some(t=>t.name==="preview_tighten_pause")).toBe(true);expect(listed.tools.some(t=>t.name==="move_clip")).toBe(false);
 const p:any=await client.callTool({name:"preview_tighten_pause",arguments:{at_seconds:3,gap_seconds:.4}});expect(p.structuredContent).toMatchObject({ok:true,data:{preview:true,downstreamMoves:0}});
 const r:any=await client.callTool({name:"tighten_pause",arguments:p.structuredContent.data.apply_arguments});expect(r.structuredContent).toMatchObject({ok:true,receipt:{outcome:"verified"},data:{undoSteps:5,residualGaps:expect.any(Array)}});
 const bad:any=await client.callTool({name:"tighten_pause",arguments:{preview_token:"absent",confirm:true,gap_seconds:"bad"}});expect(bad.isError).toBe(true);
 }finally{await client.close();await server.close();}
});

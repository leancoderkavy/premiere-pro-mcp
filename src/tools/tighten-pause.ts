import { randomUUID } from "node:crypto";
import { sendCommand, type BridgeOptions } from "../bridge/file-bridge.js";
import { requireCapability, resolveCapabilities, createOperationId, type CapabilityConfig } from "../security/index.js";
import { assertInvocationNotCancelled, currentInvocation } from "../workflows/invocation-context.js";
import { runWithUndoTracking } from "../bridge/undo-tracking.js";
import { pauseRequest, pausePlan, type PauseSnapshot } from "../pause/plan.js";
import { inspectPauseScript, applyPauseScript } from "../pause/script.js";
const properties={
 at_seconds:{type:"number",minimum:0,maximum:86400,description:"Pause start in sequence seconds; use with gap_seconds, alternatively from_seconds/to_seconds."},
 gap_seconds:{type:"number",exclusiveMinimum:0,maximum:86400,description:"Positive pause duration, snapped with its start to exact sequence frames."},
 from_seconds:{type:"number",minimum:0,maximum:86400,description:"Alternative pause start; requires to_seconds and excludes at_seconds/gap_seconds."},
 to_seconds:{type:"number",exclusiveMinimum:0,maximum:86400,description:"Alternative exclusive pause end, after from_seconds."},
 method:{type:"string",enum:["slip","ripple"],description:"Default slip: split and advance source content, leave a reported tail gap and keep all later clips fixed. Ripple delegates the existing all-sync-locked-track preview/apply and its transition policy."},
 tracks:{type:"array",minItems:1,maxItems:32,description:"Slip only: distinct selected tracks; default all tracks with content under the pause. Every linked partner must participate.",items:{type:"object",additionalProperties:false,required:["type","index"],properties:{type:{type:"string",enum:["video","audio"],description:"Track media kind."},index:{type:"integer",minimum:0,maximum:63,description:"Zero-based track index."}}}},
};
export function getTightenPauseTools(options:BridgeOptions,dependencies:{getToolCatalog?:()=>Record<string,{handler:(args:any)=>Promise<any>}>;capabilities?:CapabilityConfig}={}){
 const capabilities=dependencies.capabilities??resolveCapabilities();
 const previews=new Map<string,{expires:number;request:ReturnType<typeof pauseRequest>;snapshot?:PauseSnapshot;plan?:ReturnType<typeof pausePlan>;rippleArgs?:any}>();
 const refuse=(error:unknown)=>({success:false,error:String(error),data:{outcome:"not_applied",mutationOutcome:"not_applied",mutationAttempted:false,timelineChanged:false}});
 async function inspect(){const invocation=currentInvocation(),prior=invocation?.dispatched;try{const reply=await sendCommand(inspectPauseScript(),{...options,mutating:false,mutationOnTimeout:false});if(!reply.success)throw Error(reply.error??"Pause inspection failed");return reply.data as PauseSnapshot;}finally{if(invocation)invocation.dispatched=prior===true;}}
 return {
  preview_tighten_pause:{
   description:"Preview removing an internal pause on picture and separate sound while keeping downstream timing fixed. Slip plans an experimental QE razor, source-head advance and tail trim, with residual gaps reported instead of revealing removed audio. Requires normal-speed static clips, complete linked selection and no attached transitions; a range crossing an edit refuses. Optional ripple delegates the existing transition policy. Preview changes nothing; native sync and undo restoration need review.",
   operationalCapability:{backend:"CEP/ExtendScript",backends:["cep"]},annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true},
   parameters:{type:"object" as const,additionalProperties:false,properties},
   handler:async(args:Record<string,unknown>)=>{try{
    requireCapability(capabilities,"inspect",createOperationId());assertInvocationNotCancelled();if(args.preview_token!==undefined||args.confirm!==undefined)throw Error("Preview does not accept apply confirmation fields");const request=pauseRequest(args);
    for(const [key,value] of previews)if(value.expires<Date.now())previews.delete(key);if(previews.size>=16)throw Error("Pause preview capacity reached");
    let saved:any,data:any;
    if(request.method==="ripple"){
     const tool=dependencies.getToolCatalog?.().ripple_remove_timeline_ranges;if(!tool)throw Error("Ripple removal is not registered");const rippleArgs={ranges:[{start:request.from_seconds,end:request.to_seconds}],scope:"sync_locked",range_content:"delete",dry_run:true};const reply=await tool.handler(rippleArgs);if(!reply.success)return reply;
     const token=reply.data?.confirmationToken??reply.data?.confirmation_token;if(typeof token!=="string")throw Error("Ripple preview did not return its confirmation token");saved={request,rippleArgs:{...rippleArgs,dry_run:false,confirmation_token:token}};data={method:"ripple",delegatedPreview:reply};
    }else{const snapshot=await inspect(),plan=pausePlan(snapshot,request);saved={request,snapshot,plan};data={...plan,method:"slip"};}
    const token=randomUUID();previews.set(token,{...saved,expires:Date.now()+600000});return {success:true,data:{...data,preview:true,outcome:"not_applied",apply_arguments:{...request,preview_token:token,confirm:true}}};
   }catch(error){return refuse(error);}},
  },
  tighten_pause:{
   description:"Apply unchanged arguments from preview_tighten_pause once. EXPERIMENTAL QE razor is the primary split path; never retries through another backend. Slip verifies all selected start/end/source ranges, linked pieces and unchanged downstream clips/transitions; tail gaps remain explicit. Reports a whole-operation observed undo count only when the stack advances within its bound; otherwise committed_unverified. Ripple delegates its existing guarded operation. Unknown/partial work requires inspection without replay or automatic undo.",
   operationalCapability:{backend:"CEP/ExtendScript",backends:["cep"]},annotations:{readOnlyHint:false,destructiveHint:true,idempotentHint:false},
   parameters:{type:"object" as const,additionalProperties:false,required:["preview_token","confirm"],properties:{...properties,preview_token:{type:"string",minLength:1,maxLength:64,description:"Single-use ten-minute preview token; pass every returned apply argument unchanged."},confirm:{type:"boolean",description:"Must be true after reviewing selected source changes and residual tail gaps."}}},
   handler:async(args:Record<string,unknown>)=>{let attempted=false;try{
    requireCapability(capabilities,"edit",createOperationId());assertInvocationNotCancelled();const request=pauseRequest(args);if(args.confirm!==true||typeof args.preview_token!=="string")throw Error("A reviewed preview and confirm=true are required");const saved=previews.get(args.preview_token);previews.delete(args.preview_token);if(!saved||saved.expires<Date.now()||JSON.stringify(request)!==JSON.stringify(saved.request))throw Error("Pause preview is stale, consumed or changed; preview again");
    if(saved.rippleArgs){const tool=dependencies.getToolCatalog?.().ripple_remove_timeline_ranges;if(!tool)throw Error("Ripple removal is not registered");attempted=true;return await tool.handler(saved.rippleArgs);}
    const script=runWithUndoTracking(true,()=>applyPauseScript(saved.snapshot!,saved.plan!));attempted=true;const reply=await sendCommand(script,{...options,mutating:true,mutationOnTimeout:true});const data=reply.data as Record<string,unknown>|undefined;return data?.mutationOutcome==="not_applied"?{...reply,data:{...data,outcome:"not_applied",mutationAttempted:false}}:reply;
   }catch(error){return attempted?{success:false,error:String(error),data:{outcome:"unknown",mutationAttempted:true,timelineChanged:null,verified:false,recoveryRequired:true,undoSteps:null,nextStep:"Inspect the pause pieces and recovery record; do not replay."}}:refuse(error);}},
  },
 };
}

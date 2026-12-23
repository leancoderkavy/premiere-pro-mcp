import { createContext, runInContext } from "node:vm";
import { parse } from "acorn";
import { getHelpersSource } from "../../src/bridge/script-builder.js";
const T=254016000000;
export function sourceRangeHost(){
 const marks:any={1:[0,175.3417],2:[0,175.3417]},calls:string[]=[],controls={throwPlacement:false,failRestore:false,unreadable:false,noOp:false};let count=0;
 const clock=(s:number)=>({ticks:String(Math.round(s*T)),seconds:s});
 const point=(kind:string,which:string,value:string)=>`<p:Column.Intrinsic.${kind}${which} rdf:parseType="Resource"><rdf:value>${value}</rdf:value><p:frame_rate>${T/25}</p:frame_rate></p:Column.Intrinsic.${kind}${which}>`;
 const xml='<rdf:RDF>'+point('Video','InPoint','00:00:20:00')+point('Video','OutPoint','00:00:29:24')+point('Audio','InPoint','00:00:20:00000')+point('Audio','OutPoint','00:00:29:47999')+'<p:Column.Intrinsic.MediaTimebase>48000 Hz</p:Column.Intrinsic.MediaTimebase></rdf:RDF>';
 const item:any={nodeId:'source"\\id',name:'Soft',type:1,getProjectMetadata:()=>xml,getFootageInterpretation:()=>({frameRate:25}),getInPoint:(kind=4)=>{if(controls.unreadable)throw Error('unreadable');return clock(marks[kind===4?1:kind][0]);},getOutPoint:(kind=4)=>clock(marks[kind===4?1:kind][1]),setInPoint:(s:number,kind:number)=>{calls.push('in:'+kind);if(controls.failRestore&&Math.abs(s-20)<.1)throw Error('restore refused');const rate=kind===1?25:48000;marks[kind][0]=Math.floor(s*rate+1e-8)/rate;},setOutPoint:(s:number,kind:number)=>{calls.push('out:'+kind);const rate=kind===1?25:48000;marks[kind][1]=Math.floor(s*rate+1e-8)/rate;}};
 const v:any={numItems:0},a:any={numItems:0};
 function place(at:any){calls.push('place');if(controls.throwPlacement)throw Error('placement refused');if(controls.noOp)return;const start=Number(typeof at==='object'?at.ticks:at)/T;for(const [kind,clips] of [[1,v],[2,a]] as const){const inside=marks[kind][0],duration=marks[kind][1]-inside;clips[clips.numItems++]={nodeId:'placed-'+(++count),projectItem:item,start:clock(start),end:clock(start+duration),inPoint:clock(inside),outPoint:clock(inside+duration)};}}
 const seq:any={sequenceID:'sequence',timebase:String(T/25),videoTracks:{numTracks:1,0:{isLocked:()=>false,clips:v,overwriteClip:(_item:any,at:any)=>place(at)}},audioTracks:{numTracks:1,0:{isLocked:()=>false,clips:a,overwriteClip:(_item:any,at:any)=>place(at)}},getPlayerPosition:()=>clock(0),overwriteClip:(_item:any,at:any)=>place(at)};
 const app={project:{documentID:'project',path:'/scratch/source.prproj',activeSequence:seq,rootItem:{children:{numItems:1,0:item}}},sourceMonitor:{getProjectItem:()=>item},enableQE(){}};
 const context=createContext({app,Time:function(this:any){this.ticks='0';},$:{os:'Macintosh',global:{}},File:function(this:any,p:string){this.fsName=p;}});parse(getHelpersSource(),{ecmaVersion:3});runInContext(getHelpersSource(),context);
 // Existing insert behavior is covered separately; this fixture exercises the new scope around it.
 (context as any).__insertClipHonoringSyncLock=(_seq:any,_item:any,at:any)=>{place(at);return {ok:true,data:{verified:true,insertedTrackItems:[],splitRemainders:[],placedOnVideoTrack:true,placedOnAudioTrack:true}};};
 const run=(script:string)=>{parse(script,{ecmaVersion:3});return JSON.parse(String(runInContext(script,context,{timeout:2000})));};
 return {marks,calls,controls,item,seq,context,run};
}

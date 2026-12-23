import { buildToolScript, escapeForExtendScript } from "../bridge/script-builder.js";
import type { PauseSnapshot, pausePlan } from "./plan.js";
const literal=(v:unknown):string=>typeof v==="string"?'"'+escapeForExtendScript(v)+'"':Array.isArray(v)?'['+v.map(literal).join(',')+']':v&&typeof v==="object"?'{'+Object.entries(v).map(([k,x])=>literal(k)+':'+literal(x)).join(',')+'}':JSON.stringify(v);
export const PAUSE_HELPERS=`
function __pauseTicks(t) { var s=String(t && t.ticks!==undefined?t.ticks:t); if(!/^[0-9]{1,24}$/.test(s))throw new Error("Unreadable pause clock");return s.replace(/^0+/,"")||"0"; }
function __pauseCount(n,max) {if(typeof n!=="number"||!isFinite(n)||n<0||Math.floor(n)!==n||n>max)throw new Error("Pause collection bound exceeded");return n;}
function __pauseCapture() {
 var project=app.project,seq=project&&project.activeSequence;
 if(!seq||!project.documentID||!project.path)throw new Error("A saved active project and sequence are required");
 var result={projectId:String(project.documentID),projectPath:String(project.path),sequenceId:String(seq.sequenceID),frameTicks:__pauseTicks(seq.timebase),tracks:[]},ids={};
 for(var kind=0;kind<2;kind++) { var tracks=kind?seq.audioTracks:seq.videoTracks,count=__pauseCount(tracks.numTracks,64);
 for(var t=0;t<count;t++){var tr=tracks[t],locked=null,transitions=null,clips=[];try{locked=tr.isLocked();if(locked!==true&&locked!==false)locked=null;}catch(lockError){}
 try{transitions=[];var nc=__pauseCount(tr.transitions.numItems,256);for(var n=0;n<nc;n++)transitions.push({start:__pauseTicks(tr.transitions[n].start),end:__pauseTicks(tr.transitions[n].end)});}catch(transitionError){transitions=null;}
 var cc=__pauseCount(tr.clips.numItems,1000);for(var c=0;c<cc;c++) {var clip=tr.clips[c],id=String(clip.nodeId||""),source=clip.projectItem;if(!id||id.length>512||ids["id:"+id]||!source||!source.nodeId)throw new Error("Readable unique clip/source identities required");ids["id:"+id]=true;
 var normal=false,staticProperties=true,links=[],disabled=null;try{if(clip.disabled===true||clip.disabled===false)disabled=clip.disabled;}catch(disabledError){}
 try{var speed=clip.getSpeed(),reverse=clip.isSpeedReversed();normal=(speed===1||speed===100)&&(reverse===false||reverse===0);}catch(speedError){}
 try{var linked=clip.getLinkedItems(),ln=linked===null?0:__pauseCount(linked.numItems===undefined?linked.length:linked.numItems,100);for(var l=0;l<ln;l++){var lid=String(linked[l].nodeId||"");if(!lid)throw new Error("Unreadable link");if(lid!==id)links.push(lid);}links.sort();}catch(linkError){throw new Error("Linked membership is unreadable");}
 try{var comps=clip.components;for(var co=0;co<__pauseCount(comps.numItems,64);co++){var props=comps[co].properties;for(var p=0;p<__pauseCount(props.numItems,128);p++)if(props[p].isTimeVarying()!==false)staticProperties=false;}}catch(propError){staticProperties=false;}
 clips.push({id:id,sourceId:String(source.nodeId),start:__pauseTicks(clip.start),end:__pauseTicks(clip.end),inPoint:__pauseTicks(clip.inPoint),outPoint:__pauseTicks(clip.outPoint),links:links,disabled:disabled,normal:normal,staticProperties:staticProperties});}
 result.tracks.push({type:kind?"audio":"video",index:t,locked:locked,transitions:transitions,clips:clips});}}
 if(__jsonStringify(result).length>180000)throw new Error("Pause snapshot exceeds 180000 characters");return result;
}
`;
export const inspectPauseScript=()=>buildToolScript(`${PAUSE_HELPERS}\ntry{return __result(__pauseCapture());}catch(e){return __refuse(String(e));}`);
export function applyPauseScript(snapshot:PauseSnapshot,plan:ReturnType<typeof pausePlan>){return buildToolScript(`${PAUSE_HELPERS}
var expected=${literal(snapshot)},plan=${literal(plan)},attempted=false,before=null,half=Number(expected.frameTicks)/2,readback=[];
__undoStart=null;
function sameRange(c,r){return Math.abs(Number(c.start)-Number(r.start))<=half&&Math.abs(Number(c.end)-Number(r.end))<=half&&c.inPoint===r.inPoint&&c.outPoint===r.outPoint;}
function trackFor(state,change){for(var i=0;i<state.tracks.length;i++)if(state.tracks[i].type===change.type&&state.tracks[i].index===change.index)return state.tracks[i];throw new Error("Missing track");}
function parts(change){var seq=app.project.activeSequence,tr=(change.type==="video"?seq.videoTracks:seq.audioTracks)[change.index],left=null,right=null;for(var c=0;c<tr.clips.numItems;c++){var item=tr.clips[c];if(String(item.projectItem.nodeId)!==change.sourceId)continue;if(__pauseTicks(item.start)===change.left.start&&__pauseTicks(item.end)===change.left.end)left=item;if(__pauseTicks(item.start)===change.right.start&&(__pauseTicks(item.end)===change.before.end||__pauseTicks(item.end)===change.right.end))right=item;}return {left:left,right:right};}
try{
 if(__jsonStringify(__pauseCapture())!==__jsonStringify(expected))return __refuse("Pause state changed since preview; nothing was changed");
 before=__readUndoIndex();if(before===null)return __refuse("Readable experimental QE undo stack required");var barrier=__markerUndoBarrier("undo",1,before+1,false);if(!barrier.ok)return __refuse(barrier.error);
 var seq=app.project.activeSequence,qeSeq=qe.project.getActiveSequence();if(!qeSeq)return __refuse("No active QE sequence; nothing was changed");
 if(typeof qeSeq.guid==="string"&&qeSeq.guid&&qeSeq.guid!==expected.sequenceId)return __refuse("QE sequence identity does not match; nothing was changed");
 var tc=__qeTimecodeForTicks(seq,Number(plan.appliedTimes.from_ticks)).timecode;
 for(var i=0;i<plan.changes.length;i++){var ch=plan.changes[i],pair=parts(ch);if(!pair.left||!pair.right){var qeTrack=ch.type==="video"?qeSeq.getVideoTrackAt(ch.index):qeSeq.getAudioTrackAt(ch.index);if(!qeTrack||typeof qeTrack.razor!=="function")throw new Error("QE razor unavailable");attempted=true;qeTrack.razor(tc);pair=parts(ch);if(!pair.left||!pair.right)throw new Error("Razor boundaries did not read back; no fallback attempted");}}
 for(i=0;i<plan.changes.length;i++){ch=plan.changes[i];pair=parts(ch);if(!pair.left||!pair.right)throw new Error("Split pieces disappeared");attempted=true;
  if(__pauseTicks(pair.right.inPoint)!==ch.right.inPoint)pair.right.inPoint=ch.right.inPoint;
  if(__pauseTicks(pair.right.end)!==ch.right.end)pair.right.end=ch.right.end;
 }
 // Live 26.5.2: per-track razors leave the right pieces unlinked, so relink each original group.
 var linkedDone={};
 for(i=0;i<plan.changes.length;i++){ch=plan.changes[i];if(linkedDone["id:"+ch.id]||!ch.before.links.length)continue;
  var members=[],memberIds=[];for(var m=0;m<plan.changes.length;m++){var mate=plan.changes[m],inGroup=mate.id===ch.id;for(var g=0;g<ch.before.links.length;g++)if(ch.before.links[g]===mate.id)inGroup=true;if(!inGroup)continue;linkedDone["id:"+mate.id]=true;pair=parts(mate);if(!pair.right)throw new Error("Split pieces disappeared");members.push(pair.right);memberIds.push(String(pair.right.nodeId));}
  var intact=true;for(m=0;m<members.length;m++)if(__linkedClipIds(members[m]).length!==memberIds.length-1)intact=false;
  if(intact)continue;
  var sets=[seq.videoTracks,seq.audioTracks];for(var s=0;s<2;s++)for(var st=0;st<sets[s].numTracks;st++)for(var sc=0;sc<sets[s][st].clips.numItems;sc++)sets[s][st].clips[sc].setSelected(false,true);
  for(m=0;m<members.length;m++)members[m].setSelected(true,true);
  seq.linkSelection();
  for(m=0;m<members.length;m++)members[m].setSelected(false,true);
 }
 var actual=__pauseCapture();if(actual.projectId!==expected.projectId||actual.projectPath!==expected.projectPath||actual.sequenceId!==expected.sequenceId||actual.frameTicks!==expected.frameTicks||actual.tracks.length!==expected.tracks.length)throw new Error("Pause target changed");
 for(var t=0;t<expected.tracks.length;t++){var old=expected.tracks[t],now=actual.tracks[t],change=null;for(i=0;i<plan.changes.length;i++)if(plan.changes[i].type===old.type&&plan.changes[i].index===old.index)change=plan.changes[i];
 if(old.type!==now.type||old.index!==now.index||old.locked!==now.locked||__jsonStringify(old.transitions)!==__jsonStringify(now.transitions))throw new Error("Track or transition changed");
 if(!change){if(__jsonStringify(old)!==__jsonStringify(now))throw new Error("Unselected track changed");continue;}
 if(now.clips.length!==old.clips.length+1)throw new Error("Unexpected split count");var left=null,right=null;
 for(var c=0;c<now.clips.length;c++){var cl=now.clips[c];if(cl.sourceId===change.sourceId&&sameRange(cl,change.left))left=cl;else if(cl.sourceId===change.sourceId&&sameRange(cl,change.right))right=cl;else{var found=false;for(var j=0;j<old.clips.length;j++)if(old.clips[j].id!==change.id&&__jsonStringify(cl)===__jsonStringify(old.clips[j]))found=true;if(!found)throw new Error("Downstream or unrelated clip changed");}}
 if(!left||!right||!left.normal||!right.normal||!left.staticProperties||!right.staticProperties||left.disabled!==change.before.disabled||right.disabled!==change.before.disabled)throw new Error("Pause source/range readback mismatch");
 readback.push({type:change.type,track:change.index,left:left,right:right,residualGap:change.residualGap});
 }
 // Readbacks were collected in track order; put them in plan order so each index means the same clip in both lists.
 var ordered=[];for(i=0;i<plan.changes.length;i++){var match=null;for(var r=0;r<readback.length;r++)if(readback[r].type===plan.changes[i].type&&readback[r].track===plan.changes[i].index)match=readback[r];if(!match)throw new Error("A selected track has no pause readback");ordered.push(match);}readback=ordered;
 for(i=0;i<readback.length;i++)for(var sideIndex=0;sideIndex<2;sideIndex++){
 var side=sideIndex?"right":"left",wantedLinks=[],originalLinks=plan.changes[i].before.links;
 for(var linkIndex=0;linkIndex<originalLinks.length;linkIndex++){var partnerIndex=-1;for(var partner=0;partner<plan.changes.length;partner++)if(plan.changes[partner].id===originalLinks[linkIndex])partnerIndex=partner;if(partnerIndex<0)throw new Error("Linked partner disappeared");wantedLinks.push(readback[partnerIndex][side].id);}
 wantedLinks.sort();if(__jsonStringify(wantedLinks)!==__jsonStringify(readback[i][side].links))throw new Error("Split linked membership did not read back");
 }
 var after=__readUndoIndex(),count=after!==null&&after>before&&after-before<=100?after-before:null;
 return __result({outcome:count===null?"committed_unverified":"verified",verified:count!==null,geometryVerified:true,timelineChanged:true,mutationAttempted:true,undoSteps:count,undoStackIndex:after,undoStackVerified:count!==null,undoRestorationVerified:false,multipleUndo:count===null?null:{count:count,expected_undo_stack_index:after},readback:readback,residualGaps:plan.residualGaps,downstreamMoves:0,renderVerified:false});
}catch(e){return __error(String(e),{outcome:attempted?"committed_unverified":"not_applied",verified:false,mutationAttempted:attempted,timelineChanged:attempted?null:false,undoSteps:null,recoveryRequired:attempted,nextStep:"Inspect all selected clips and tail gaps. Do not replay or undo automatically.",readback:readback});}
`);}

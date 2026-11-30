export const TPS = 254016000000n;
export interface PauseRequest { from_seconds: number; to_seconds: number; method: "slip" | "ripple"; tracks?: {type:"video"|"audio";index:number}[] }
export interface PauseClip { id:string; sourceId:string; start:string; end:string; inPoint:string; outPoint:string; links:string[]; disabled:boolean|null; normal:boolean; staticProperties:boolean }
export interface PauseSnapshot { projectId:string; projectPath:string; sequenceId:string; frameTicks:string; tracks:{type:"video"|"audio"; index:number; locked:boolean|null; transitions:{start:string;end:string}[]|null; clips:PauseClip[]}[] }
export function pauseRequest(args:Record<string,unknown>):PauseRequest {
  const allowed=["at_seconds","gap_seconds","from_seconds","to_seconds","tracks","method","preview_token","confirm"];
  if(Object.keys(args).some(k=>!allowed.includes(k)))throw Error("Unknown pause argument");
  const pair=args.at_seconds!==undefined||args.gap_seconds!==undefined;
  if(pair&&(args.from_seconds!==undefined||args.to_seconds!==undefined))throw Error("Use at_seconds/gap_seconds or from_seconds/to_seconds, not both");
  const from=pair?args.at_seconds:args.from_seconds, gap=pair?args.gap_seconds:undefined;
  const to=pair&&typeof from==="number"&&typeof gap==="number"?from+gap:args.to_seconds;
  if(typeof from!=="number"||typeof to!=="number"||!Number.isFinite(from)||!Number.isFinite(to)||from<0||to<=from||to>86400)throw Error("A finite increasing pause range within one day is required");
  const method=args.method??"slip";if(method!=="slip"&&method!=="ripple")throw Error("method must be slip or ripple");
  let tracks:PauseRequest["tracks"];
  if(args.tracks!==undefined){if(!Array.isArray(args.tracks)||!args.tracks.length||args.tracks.length>32)throw Error("tracks requires 1–32 distinct track references");const seen=new Set<string>();tracks=args.tracks.map(t=>{if(!t||Object.keys(t).some(k=>!["type","index"].includes(k))||!["video","audio"].includes(t.type)||!Number.isInteger(t.index)||t.index<0||t.index>63||seen.has(t.type+":"+t.index))throw Error("Invalid or duplicate track reference");seen.add(t.type+":"+t.index);return {type:t.type,index:t.index};});}
  if(method==="ripple"&&tracks)throw Error("Ripple delegates all sync-locked tracks; omit tracks and review its full plan");
  return {from_seconds:from,to_seconds:to,method,...(tracks?{tracks}:{})};
}
export function pausePlan(snapshot:PauseSnapshot,request:PauseRequest){
 const frame=BigInt(snapshot.frameTicks);if(frame*240n<TPS||frame>TPS)throw Error("Readable 1–240 fps sequence timebase required");
 const snap=(s:number)=>BigInt(Math.round(s*Number(TPS)/Number(frame)))*frame,a=snap(request.from_seconds),b=snap(request.to_seconds),gap=b-a;
 if(gap<=0n)throw Error("Pause snaps to zero frames");
 const refs=request.tracks??snapshot.tracks.filter(t=>t.clips.some(c=>BigInt(c.start)<b&&BigInt(c.end)>a)).map(t=>({type:t.type,index:t.index}));
 if(!refs.length||refs.length>32)throw Error("Pause must touch 1–32 tracks");
 const changes=refs.map(ref=>{
  const track=snapshot.tracks.find(t=>t.type===ref.type&&t.index===ref.index),label=ref.type+" track "+(ref.index+1);
  if(!track||track.locked!==false)throw Error(label+" is missing, locked or unreadable");
  const overlaps=track.clips.filter(c=>BigInt(c.start)<b&&BigInt(c.end)>a);
  if(overlaps.length!==1||BigInt(overlaps[0].start)>=a||BigInt(overlaps[0].end)<=b)throw Error(label+": range straddles an edit or leaves no head/tail; choose a smaller range");
  const c=overlaps[0],start=BigInt(c.start),end=BigInt(c.end),inPoint=BigInt(c.inPoint),out=BigInt(c.outPoint),duration=end-start,sourceDuration=out-inPoint;
  if(c.disabled===null)throw Error(label+": clip enabled/mute state is unreadable");
  if(!c.normal||!c.staticProperties)throw Error(label+": normal speed and readable static properties are required; keyed redistribution is unverified");
  if(sourceDuration-duration>frame/2n||duration-sourceDuration>frame/2n)throw Error(label+": source handles cannot be established from mismatched source/timeline durations; try a reviewed ripple plan");
  const rightIn=inPoint+(a-start)+gap,shortfall=rightIn>=out?rightIn-out+frame:0n;
  if(shortfall>0n)throw Error(label+": insufficient source handles by "+Number(shortfall)/Number(TPS)+" seconds; try a smaller pause or a reviewed ripple plan");
  if(track.transitions===null||track.transitions.some(t=>BigInt(t.start)<=end&&BigInt(t.end)>=start))throw Error(label+": attached or unreadable transitions refuse; downstream transitions may remain in place");
  return {...ref,id:c.id,sourceId:c.sourceId,before:c,left:{start:c.start,end:String(a),inPoint:c.inPoint,outPoint:String(inPoint+a-start)},right:{start:String(a),end:String(end-gap),inPoint:String(rightIn),outPoint:c.outPoint},residualGap:{start:String(end-gap),end:c.end}};
 });
 const selected=new Set(changes.map(c=>c.id));
 for(const c of changes)for(const linked of c.before.links){const partner=changes.find(x=>x.id===linked);if(!partner)throw Error("Linked partner "+linked+" is outside the selected pause tracks");if(!partner.before.links.includes(c.id))throw Error("Linked membership is not reciprocal; nothing can be changed safely");}
 for(const track of snapshot.tracks)for(const c of track.clips)if(!selected.has(c.id)&&c.links.some(id=>selected.has(id)))throw Error("An unselected linked partner would change; include every partner");
 return {request,requestedTimes:{from_seconds:request.from_seconds,to_seconds:request.to_seconds},appliedTimes:{from_seconds:Number(a)/Number(TPS),to_seconds:Number(b)/Number(TPS),from_ticks:String(a),to_ticks:String(b),gap_ticks:String(gap),frame_ticks:String(frame)},changes,residualGaps:changes.map(c=>({type:c.type,track:c.index,...c.residualGap})),downstreamMoves:0,warning:"Residual tail gaps are retained; filling them could reveal removed audio. Native playback, effects and audible sync require review."};
}

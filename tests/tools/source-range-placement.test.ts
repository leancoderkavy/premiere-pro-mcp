import { getCompetitorGapTools } from "../../src/tools/competitor-gaps.js";
import { sourceRangeHost } from "../helpers/source-range-host.js";
import { runInContext } from 'node:vm';
import { beforeEach, expect, it, vi } from 'vitest';
vi.mock('../../src/bridge/file-bridge.js',()=>({sendCommand:vi.fn()}));
import { sendCommand } from '../../src/bridge/file-bridge.js';
import { buildToolScript } from '../../src/bridge/script-builder.js';
import { runWithUndoTracking } from '../../src/bridge/undo-tracking.js';
import { getAdvancedTools } from '../../src/tools/advanced.js';
import { getTimelineTools } from '../../src/tools/timeline.js';
import { getSourceMonitorTools } from '../../src/tools/source-monitor.js';
const T=254016000000,sent=vi.mocked(sendCommand);
function host(){const h=sourceRangeHost();sent.mockImplementation(async script=>h.run(script));return h;}
const cases=[['overwrite_clip',()=>getAdvancedTools({}).overwrite_clip,{start_seconds:0}],['add_to_timeline',()=>getTimelineTools({}).add_to_timeline,{start_seconds:0,scope:'target_tracks'}],['insert_from_source',()=>getSourceMonitorTools({}).insert_from_source,{scope:'target_tracks'}],['overwrite_from_source',()=>getSourceMonitorTools({}).overwrite_from_source,{}]] as const;
beforeEach(()=>{sent.mockReset();});
it.each(cases)('%s restores the metadata soft range instead of whole-media DOM marks',async(_name,get,args)=>{const h=host(),r:any=await (get().handler as any)({...args,item_id:h.item.nodeId,source_in_seconds:42,source_out_seconds:44});expect(r.error).toBeUndefined();expect(r.data).toMatchObject({marksRestored:true,sourceRange:{marksRestored:true,placedSourceVerified:true,placed:[{inTicks:String(42*T),outTicks:String(44*T)},{inTicks:String(42*T),outTicks:String(44*T)}]}});expect(h.marks[1]).toEqual([20,30]);expect(h.marks[2]).toEqual([20,30]);expect(r.data.sourceInShift).toBeUndefined();});
it.each(cases)('%s restores source marks when native placement throws',async(_name,get,args)=>{const h=host();h.controls.throwPlacement=true;const r:any=await (get().handler as any)({...args,item_id:h.item.nodeId,source_in_seconds:42,source_out_seconds:44});expect(r.success).toBe(false);expect(r.data.marksRestored).toBe(true);expect(h.marks[1]).toEqual([20,30]);expect(h.marks[2]).toEqual([20,30]);});
it.each(cases)('%s refuses unreadable restoration before any write',async(_name,get,args)=>{const h=host();h.controls.unreadable=true;expect(await (get().handler as any)({...args,item_id:h.item.nodeId,source_in_seconds:42,source_out_seconds:44})).toMatchObject({success:false});expect(h.calls).toEqual([]);});
it.each(cases)('%s reports failed restoration and never claims success',async(_name,get,args)=>{const h=host();h.controls.failRestore=true;const r:any=await (get().handler as any)({...args,item_id:h.item.nodeId,source_in_seconds:42,source_out_seconds:44});expect(r).toMatchObject({success:false,data:{outcome:'committed_unverified',verified:false,marksRestored:false,recoveryRequired:true}});});
it.each([{source_in_seconds:1},{source_out_seconds:2},{source_in_seconds:2,source_out_seconds:1},{source_in_seconds:NaN,source_out_seconds:2}])('validates paired source bounds before dispatch %j',async range=>{host();expect(await getAdvancedTools({}).overwrite_clip.handler({item_id:'x',...range})).toMatchObject({success:false,data:{outcome:'not_applied',mutationAttempted:false}});expect(sent).not.toHaveBeenCalled();});
it('uses requested range length for auto-empty track selection',async()=>{const h=host();h.seq.audioTracks[0].clips[0]={nodeId:'later',projectItem:{nodeId:'other'},start:{ticks:String(10*T)},end:{ticks:String(12*T)}};h.seq.audioTracks[0].clips.numItems=1;const r:any=await getAdvancedTools({}).overwrite_clip.handler({item_id:h.item.nodeId,audio_track_index:'auto_empty',source_in_seconds:42,source_out_seconds:44});expect(r.error).toBeUndefined();expect(r.data.audioTrackIndex).toBe(0);expect(r.data.audioTrackAutoSelected).toBe(true);expect(h.marks[1]).toEqual([20,30]);});
it('does not leak a prior source-range receipt into later commands',async()=>{const h=host();await getAdvancedTools({}).overwrite_clip.handler({item_id:h.item.nodeId,source_in_seconds:42,source_out_seconds:44});const next=buildToolScript('return __result({readOnly:true});');const r=JSON.parse(String(runInContext(next,h.context)));expect(r.data).toEqual({readOnly:true});});

it('restores each batch source range and retains every placement receipt',async()=>{const h=host(),r:any=await getCompetitorGapTools({}).add_to_timeline_batch.handler({clips:[{item_id:h.item.nodeId,start_seconds:0,source_in_seconds:42,source_out_seconds:44},{item_id:h.item.nodeId,start_seconds:8,source_in_seconds:46,source_out_seconds:48}]});expect(r.error).toBeUndefined();expect(r.data.placements).toHaveLength(2);expect(r.data.placements.map((p:any)=>p.sourceRange.requested.inTicks)).toEqual([String(42*T),String(46*T)]);expect(r.data.placements.every((p:any)=>p.sourceRange.marksRestored&&p.finalVerified)).toBe(true);expect(h.marks[1]).toEqual([20,30]);expect(h.marks[2]).toEqual([20,30]);});
it('preflights all batch restoration before any placement',async()=>{const h=host();h.controls.unreadable=true;expect(await getCompetitorGapTools({}).add_to_timeline_batch.handler({clips:[{item_id:h.item.nodeId,source_in_seconds:42,source_out_seconds:44}]})).toMatchObject({success:false});expect(h.calls).toEqual([]);});
it('refuses a malformed range late in a batch before dispatch',async()=>{host();expect(await getCompetitorGapTools({}).add_to_timeline_batch.handler({clips:[{item_id:'one',source_in_seconds:42,source_out_seconds:44},{item_id:'two',start_seconds:8,source_in_seconds:10}]})).toMatchObject({success:false,data:{outcome:'not_applied'}});expect(sent).not.toHaveBeenCalled();});

const mediaEndCases=[['overwrite_clip',(probe:any)=>getAdvancedTools({},{probeMediaDurationTicks:probe}).overwrite_clip,{start_seconds:0}],['add_to_timeline',(probe:any)=>getTimelineTools({},{probeMediaDurationTicks:probe}).add_to_timeline,{start_seconds:0,scope:'target_tracks'}]] as const;
it.each(mediaEndCases)('%s refuses a source Out past the media end before changing marks',async(_name,get,args)=>{const h=host();h.item.getMediaPath=()=>'/media/clip.mp4';const probe=vi.fn(async()=>43*T);const r:any=await (get(probe).handler as any)({...args,item_id:h.item.nodeId,source_in_seconds:42,source_out_seconds:44});expect(r).toMatchObject({success:false,data:{outcome:'not_applied',mutationAttempted:false}});expect(r.error).toContain('past the end of the media (43.000 s)');expect(probe).toHaveBeenCalledWith('/media/clip.mp4');expect(h.calls).toEqual([]);expect(h.marks[1]).toEqual([0,175.3417]);});
it.each(mediaEndCases)('%s places a range that ends exactly at the media end',async(_name,get,args)=>{const h=host();h.item.getMediaPath=()=>'/media/clip.mp4';const r:any=await (get(async()=>44*T).handler as any)({...args,item_id:h.item.nodeId,source_in_seconds:42,source_out_seconds:44});expect(r.error).toBeUndefined();expect(r.data.sourceRange.placedSourceVerified).toBe(true);});
it('keeps host checks only when the media end cannot be probed',async()=>{const h=host();h.item.getMediaPath=()=>'/media/unreadable.mp4';const r:any=await getAdvancedTools({},{probeMediaDurationTicks:async()=>null}).overwrite_clip.handler({item_id:h.item.nodeId,source_in_seconds:42,source_out_seconds:44});expect(r.error).toBeUndefined();expect(r.data.sourceRange.placedSourceVerified).toBe(true);});
it('does not probe media when no source range is requested',async()=>{const probe=vi.fn(async()=>T);sent.mockResolvedValue({success:false,error:'stop'} as any);await getAdvancedTools({},{probeMediaDurationTicks:probe}).overwrite_clip.handler({item_id:'x'});expect(probe).not.toHaveBeenCalled();});

// Codex review of #1045: an incomplete inspection reply skipped the media-end check,
// and the Source Monitor could switch items between that check and the placement.
it.each([
  ['a failed reply', { success: false, error: 'host busy' }],
  ['a short paths array', { success: true, data: { paths: ['/media/one.mp4'], ids: ['one'] } }],
  ['a non-string path', { success: true, data: { paths: ['/media/one.mp4', 7], ids: ['one', 'two'] } }],
  ['missing ids', { success: true, data: { paths: ['/media/one.mp4', '/media/two.mp4'] } }],
])('refuses a ranged batch when source inspection returns %s', async (_label, reply) => {
  const probe = vi.fn(async () => 10 * T);
  sent.mockResolvedValueOnce(reply as any);
  const { sourceRangeMediaEndError } = await import('../../src/tools/source-range-bounds.js');
  const range = { source_in_seconds: 0, source_out_seconds: 30 };
  await expect(sourceRangeMediaEndError({}, [{ expression: 'a', range }, { expression: 'b', range }], probe))
    .resolves.toContain('Source media inspection failed. Nothing was placed.');
  expect(probe).not.toHaveBeenCalled();
});
it('accepts an empty media path for a synthetic item and records what it inspected', async () => {
  const probe = vi.fn(async () => T);
  sent.mockResolvedValueOnce({ success: true, data: { paths: [''], ids: ['seq-item'] } } as any);
  const { sourceRangeMediaEndError } = await import('../../src/tools/source-range-bounds.js');
  const inspected: any[] = [];
  await expect(sourceRangeMediaEndError({}, [{ expression: 'a', range: { source_in_seconds: 0, source_out_seconds: 30 } }], probe, inspected)).resolves.toBeNull();
  expect(probe).not.toHaveBeenCalled();
  expect(inspected).toEqual([{ nodeId: 'seq-item', mediaPath: '' }]);
});
it.each([['insert_from_source', { scope: 'target_tracks' }], ['overwrite_from_source', {}]] as const)(
  '%s refuses when the Source Monitor switches items after the media-end check',
  async (name, args) => {
    const h = host();
    const other = { ...h.item, nodeId: 'other-item', getMediaPath: () => '/media/other.mp4' };
    let inspections = 0;
    sent.mockImplementation(async (script) => {
      const reply = h.run(script);
      if (inspections++ === 0) (h.context as any).app.sourceMonitor.getProjectItem = () => other;
      return reply;
    });
    const r: any = await (getSourceMonitorTools({}) as any)[name].handler({ ...args, source_in_seconds: 42, source_out_seconds: 44 });
    expect(r).toMatchObject({ success: false, error: expect.stringContaining('Source Monitor item changed') });
    expect(h.calls).toEqual([]);
    expect(h.marks[1]).toEqual([0, 175.3417]);
  },
);

// Refusing before any mark or clip is written must not lock later edits.
const refusalCases = [...cases, ['add_to_timeline_batch', () => ({ handler: ({ start_seconds: _start, scope: _scope, ...clip }: any) => getCompetitorGapTools({}).add_to_timeline_batch.handler({ clips: [clip] }) }), {}]] as const;
it.each(refusalCases)('%s reports a locked receiving track as not applied', async (_name, get, args) => {
  const h = host();
  h.seq.audioTracks[0].isLocked = () => true;
  const r: any = await runWithUndoTracking(true, () => (get() as any).handler({ ...args, item_id: h.item.nodeId, source_in_seconds: 42, source_out_seconds: 44 }));
  expect(r).toMatchObject({ success: false, error: expect.stringMatching(/audio track 0.*unlocked|no batch write attempted/i), data: { mutationOutcome: 'not_applied', timelineChanged: false } });
  expect(h.calls).toEqual([]);
  expect(h.marks[1]).toEqual([0, 175.3417]);
});
it.each(refusalCases)('%s reports unreadable source marks as not applied', async (_name, get, args) => {
  const h = host();
  h.controls.unreadable = true;
  const r: any = await runWithUndoTracking(true, () => (get() as any).handler({ ...args, item_id: h.item.nodeId, source_in_seconds: 42, source_out_seconds: 44 }));
  expect(r).toMatchObject({ success: false, data: { mutationOutcome: 'not_applied', timelineChanged: false } });
  expect(h.calls).toEqual([]);
});
it.each(cases)('%s never reports not applied once source marks were written', async (_name, get, args) => {
  const h = host();
  h.item.setOutPoint = () => { throw Error('mark refused'); };
  const r: any = await runWithUndoTracking(true, () => (get().handler as any)({ ...args, item_id: h.item.nodeId, source_in_seconds: 42, source_out_seconds: 44 }));
  expect(r.success).toBe(false);
  expect(r.data?.mutationOutcome).not.toBe('not_applied');
  expect(h.calls.filter((entry: string) => entry === 'place')).toEqual([]);
});

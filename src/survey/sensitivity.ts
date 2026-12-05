import { compareIds,distance,expect,integer,type Profile } from '../capture/schema.js';
import { groupDelays } from '../localize/association.js';
import { grid,Search,type Position } from '../localize/geometry.js';
import type { Analysis,Event } from '../localize/events.js';
import type { Timeline } from '../capture/timeline.js';
import type { Delay } from '../signal/delay.js';

type DropResult={
  missing:string[];
  status:Position['status'];
  pairs:number;
  geometry:number;
  shift:number|null;
  major:boolean;
  disagreements:string[];
};

function omit(edges:Delay[],excluded:ReadonlySet<string>):Delay[] {
  return edges.filter(edge=>!excluded.has(edge.left) && !excluded.has(edge.right));
}

function pairKeys(position:Position) {
  return position.evidence.map(row=>row.left+'/'+row.right);
}

function assess(event:Event,after:Position,missing:string[],threshold:number):DropResult {
  const before=event.position;
  const shift=before.status==='located' && before.best && after.status==='located' && after.best
    ? distance(before.best,after.best):null;
  const kept=new Set(pairKeys(after));
  return {
    missing,status:after.status,pairs:after.usedPairs,geometry:after.geometry,
    shift,major:after.status!==before.status || (shift!==null && shift>=threshold),
    disagreements:pairKeys(before).filter(key=>!kept.has(key)),
  };
}

export function dropout(timeline:Timeline,analysis:Analysis,eventId:string,profile:Profile,depth:number) {
  expect(timeline.signature===analysis.source,'source','报告采集与当前输入不匹配');
  const event=analysis.events.find(row=>row.id===eventId);
  expect(Boolean(event),'event','候选不存在');
  const chosen=event!;
  const mics=chosen.group.detections.map(detection=>detection.station);
  integer(depth,'depth',1,2);
  const count=mics.length+(depth===2 ? mics.length*(mics.length-1)/2:0);
  expect(count*(Math.max(1,chosen.delays.length))*grid(profile.search).length
    <=14_000_000,'depth','试算组合过大');
  const search=new Search(timeline.capture.stations,timeline.capture.rate,profile);
  const variants=mics.map(mic=>[mic]);
  if(depth===2) {
    for(let i=0;i<mics.length;i++) {
      for(let j=i+1;j<mics.length;j++) variants.push([mics[i],mics[j]]);
    }
  }
  const outcomes=variants.map(removed=>{
    const subset=omit(chosen.delays,new Set(removed));
    const result=search.solve(subset);
    return assess(chosen,result,removed,profile.separation);
  });
  outcomes.sort((a,b)=>Number(b.major)-Number(a.major) || (b.shift??0)-(a.shift??0)
    || compareIds(a.missing.join('/'),b.missing.join('/')));
  return {source:analysis.source,event:eventId,scope:'fixed-group-dropout',original:chosen.position.status,
    outcomes,unchanged:outcomes.filter(row=>!row.major).length};
}

function stable(value:unknown) {
  return JSON.stringify(value,(_,item)=>item && typeof item==='object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort(compareIds).map(key=>[key,item[key]])):item);
}

export function pairAudit(timeline:Timeline,analysis:Analysis,eventId:string) {
  expect(timeline.signature===analysis.source,'source','报告采集与当前输入不匹配');
  const event=analysis.events.find(row=>row.id===eventId);
  expect(Boolean(event),'event','候选不存在');
  const chosen=event!;
  const current=groupDelays(timeline,chosen.group,analysis.profile);
  const old=new Map(chosen.delays.map(edge=>[edge.left+'/'+edge.right,edge]));
  const readings=current.map(edge=>{
    const key=edge.left+'/'+edge.right;
    const earlier=old.get(key);
    return {
      pair:key,captured:edge.primary?.lag??null,
      archived:earlier?.primary?.lag??null,
      repeat:earlier!==undefined && stable(edge)===stable(earlier),
      window:edge.window,coverage:edge.primary?.coverage??null,ambiguity:edge.ambiguity,
    };
  });
  return {source:analysis.source,event:eventId,identical:readings.length===old.size
    && readings.every(row=>row.repeat),readings};
}

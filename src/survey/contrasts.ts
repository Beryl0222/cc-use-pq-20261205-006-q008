import { compareIds,distance,expect,real } from '../capture/schema.js';
import type { Analysis,Event } from '../localize/events.js';
import { quantile } from '../signal/spectrum.js';

interface Candidate {
  first:Event;
  second:Event;
  overlap:number;
  lag:number;
}

function compareWindow(a:Event,b:Event):number {
  const intersection=Math.min(a.group.end,b.group.end)-Math.max(a.group.start,b.group.start);
  const union=Math.max(a.group.end,b.group.end)-Math.min(a.group.start,b.group.start);
  return Math.max(0,intersection)/union;
}

function coordinate(event:Event) {
  return event.position.status==='located'?event.position.best:null;
}

function index(event:Event) {
  return new Map(event.delays.map(row=>[row.left+'/'+row.right,row]));
}

function describe(row:Candidate) {
  const left=coordinate(row.first),right=coordinate(row.second);
  const a=index(row.first),b=index(row.second);
  const deltas=[];
  for(const key of a.keys()) {
    const one=a.get(key)!,two=b.get(key);
    if(!two) continue;
    const measured=one.primary!==null && two.primary!==null;
    deltas.push({pair:key,before:one.status,after:two.status,
      delta:measured?two.primary!.lag-one.primary!.lag:null});
  }
  return {before:row.first.id,after:row.second.id,overlap:row.overlap,timeShift:row.lag,
    states:[row.first.position.status,row.second.position.status],
    shift:left && right?distance(left,right):null,commonPairs:deltas,
    lost:[...a.keys()].filter(key=>!b.has(key)),
    gained:[...b.keys()].filter(key=>!a.has(key))};
}

export function contrast(first:Analysis,second:Analysis,minimumOverlap=.22) {
  expect(first.source===second.source,'reports','需要同一采集');
  real(minimumOverlap,'overlap',.01,1);
  const candidates:Candidate[]=[];
  for(const a of first.events) {
    for(const b of second.events) {
      const overlap=compareWindow(a,b);
      if(overlap>=minimumOverlap) candidates.push({first:a,second:b,overlap,lag:b.group.peak-a.group.peak});
    }
  }
  candidates.sort((a,b)=>b.overlap-a.overlap || Math.abs(a.lag)-Math.abs(b.lag)
    || compareIds(a.first.id,b.first.id) || compareIds(a.second.id,b.second.id));
  const usedLeft=new Set<string>(),usedRight=new Set<string>();
  const pairs=[];
  for(const candidate of candidates) {
    const a=candidate.first.id,b=candidate.second.id;
    if(usedLeft.has(a) || usedRight.has(b)) continue;
    usedLeft.add(a);
    usedRight.add(b);
    pairs.push(describe(candidate));
  }
  const shifts=pairs.flatMap(row=>row.shift===null?[]:[row.shift]);
  return {source:first.source,minimumOverlap,pairs,
    missing:first.events.filter(row=>!usedLeft.has(row.id)).map(row=>row.id),
    extra:second.events.filter(row=>!usedRight.has(row.id)).map(row=>row.id),
    positionP90:shifts.length?quantile(shifts,.9):null};
}

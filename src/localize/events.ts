import { compareIds, distance, type Point, type Profile } from '../capture/schema.js';
import type { Timeline } from '../capture/timeline.js';
import { associate, groupDelays, loops, type Group, type Loop } from './association.js';
import { Search, type Position } from './geometry.js';
import { scan, summarizeScan } from '../signal/detection.js';
import { quantile } from '../signal/spectrum.js';
import type { Delay } from '../signal/delay.js';

export interface Event {
  id:string;
  group:Group;
  position:Position;
  delays:Delay[];
  loops:Loop[];
}

export interface Episode {
  id:string;
  start:number;
  end:number;
  state:'located'|'needs-review';
  events:string[];
  stations:string[];
  center:Point|null;
  radius:number|null;
  openEvents:number;
}

const emptyPosition=(reason:string):Position=>({
  status:'insufficient',reason,best:null,alternatives:[],confidence:null,usedPairs:0,
  rejectedPairs:0,evaluated:0,geometry:0,evidence:[],
});

function currentCenter(events:Event[]): Point|null {
  let sx=0,sy=0,total=0;
  for(const event of events) {
    if(event.position.status!=='located' || !event.position.best) continue;
    const {x,y,rms}=event.position.best;
    const weight=1/(1+rms);
    sx+=x*weight;
    sy+=y*weight;
    total+=weight;
  }
  return total ? {x:sx/total,y:sy/total}:null;
}

function makeEpisode(events:Event[]):Episode {
  const center=currentCenter(events);
  const spread=center ? events.reduce((r,e)=>e.position.status==='located' && e.position.best
    ? Math.max(r,distance(center,e.position.best)+(e.position.confidence?.radius ?? 0)):r,0):null;
  const stations=events.flatMap(event=>event.group.detections.map(member=>member.station));
  const openEvents=events.filter(event=>event.position.status!=='located').length;
  return {
    id:'episode-'+events[0].id,
    start:Math.min(...events.map(event=>event.group.start)),
    end:Math.max(...events.map(event=>event.group.end)),
    state:center && openEvents===0 ? 'located':'needs-review',
    events:events.map(e=>e.id),
    stations:[...new Set(stations)].sort(compareIds),
    center,radius:spread,openEvents,
  };
}

export function episodeList(events:Event[],profile:Profile):Episode[] {
  const pending:Episode[]=[];
  let group:Event[]=[];
  let end=0;
  for(const event of [...events].sort((a,b)=>a.group.start-b.group.start || compareIds(a.id,b.id))) {
    const center=currentCenter(group);
    const place=event.position.status==='located' ? event.position.best:null;
    const nearby=!center || !place || distance(center,place)<=profile.separation*2;
    if(group.length && (event.group.start>end+profile.episodeGap || !nearby)) {
      pending.push(makeEpisode(group));
      group=[];
    }
    end=group.length ? Math.max(end,event.group.end):event.group.end;
    group.push(event);
  }
  if(group.length) pending.push(makeEpisode(group));
  return pending;
}

export function evaluate(timeline:Timeline,profile:Profile) {
  const scans=timeline.channels.map(channel=>scan(channel,timeline.capture.rate,profile));
  const groups=associate(scans.flatMap(row=>row.detections),timeline.capture.rate,
    timeline.capture.stations,profile);
  const search=new Search(timeline.capture.stations,timeline.capture.rate,profile);
  const estimatedCost=groups.reduce((n,g)=>n+(g.detections.length>=profile.quorum
    ? g.detections.length*(g.detections.length-1)/2 *search.points.length:0),0);
  if(estimatedCost>35_000_000) throw new RangeError('本次时差与网格组合过大，请缩小分析时间段或网格');
  const events=groups.map(group=>{
    const delays=groupDelays(timeline,group,profile);
    const position=group.detections.length<profile.quorum
      ? emptyPosition('记录到的设备数不足'):search.solve(delays);
    return {id:group.id,group,position,delays,loops:loops(delays)};
  });
  return {capture:timeline.capture.id,source:timeline.signature,rate:timeline.capture.rate,
    length:timeline.capture.length,profile,inventory:timeline.inventory(),channels:summarizeScan(scans),
    events,episodes:episodeList(events,profile)};
}

export type Analysis=ReturnType<typeof evaluate>;

export function summary(analysis:Analysis) {
  const counts:Record<Position['status'],number>={
    located:0,insufficient:0,'poor-geometry':0,inconsistent:0,ambiguous:0,excluded:0,
  };
  const residuals:number[]=[];
  const loopErrors:number[]=[];
  let trials=0;
  for(const event of analysis.events) {
    const {status,best,evaluated}=event.position;
    counts[status]++;
    if(best) residuals.push(best.rms);
    if(event.loops.length) loopErrors.push(Math.abs(event.loops[0].residual));
    trials+=evaluated;
  }
  const total=analysis.inventory.reduce((sum,row)=>sum+row.total,0);
  return {capture:analysis.capture,source:analysis.source,seconds:analysis.length/analysis.rate,
    counts,episodes:analysis.episodes.length,trials,
    medianResidual:residuals.length ? quantile(residuals,.5):null,
    p90LoopResidual:loopErrors.length ? quantile(loopErrors,.9):null,
    coverage:analysis.inventory.reduce((sum,row)=>sum+row.known,0)/total};
}

export function locateEvidence(analysis:Analysis,id:string) {
  const event=analysis.events.find(item=>item.id===id);
  if(!event) return null;
  const episode=analysis.episodes.find(item=>item.events.includes(id));
  const pairStats=event.delays.reduce((counts,delay)=>({
    ...counts,[delay.status]:(counts[delay.status]??0)+1,
  }),{} as Record<string,number>);
  return {capture:analysis.capture,source:analysis.source,id,episode:episode?.id??null,
    position:event.position,channels:event.group.detections,
    pairs:event.delays,pairStats,loops:event.loops};
}

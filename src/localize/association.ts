import { compareIds, distance, type Profile, type Station } from '../capture/schema.js';
import type { Timeline } from '../capture/timeline.js';
import type { Detection } from '../signal/detection.js';
import { measureDelay, type Delay } from '../signal/delay.js';

export interface Group {
  id:string;
  start:number;
  end:number;
  peak:number;
  detections:Detection[];
  unused:number;
}

export function arrivalAllowance(stations: readonly Station[], rate:number,speed:number): number {
  let max=0;
  for(let a=0;a<stations.length;a++) {
    for(let b=a+1;b<stations.length;b++) max=Math.max(max,distance(stations[a],stations[b]));
  }
  return Math.ceil(max*rate/speed);
}

function strength(row:Detection, anchor:Detection, allowance:number):number {
  const timing=Math.abs(row.peak-anchor.peak)/Math.max(1,allowance);
  const spectrum=Math.abs(row.centerHz-anchor.centerHz)/Math.max(1,anchor.centerHz);
  return row.coverage / (1+timing+spectrum);
}

export function associate(detections:Detection[], rate:number, stations: readonly Station[], profile:Profile): Group[] {
  const allowance=arrivalAllowance(stations,rate,profile.speed)+profile.frame/2;
  const ordered=[...detections].sort((a,b)=>a.peak-b.peak || compareIds(a.id,b.id));
  const assigned=new Set<string>();
  const result:Group[]=[];
  for(let i=0;i<ordered.length;i++) {
    const anchor=ordered[i];
    if(assigned.has(anchor.id)) continue;
    const group=new Map<string,Detection>();
    group.set(anchor.station,anchor);
    let unused=0;
    for(let j=i+1;j<ordered.length && ordered[j].peak-anchor.peak<=allowance;j++) {
      const row=ordered[j];
      if(assigned.has(row.id) || row.station===anchor.station) continue;
      if(Math.abs(row.centerHz-anchor.centerHz)>Math.max(200,anchor.centerHz*.45)) {
        unused++;
        continue;
      }
      const previous=group.get(row.station);
      if(!previous || strength(previous,anchor,allowance)<strength(row,anchor,allowance)) {
        if(previous) unused++;
        group.set(row.station,row);
      } else unused++;
    }
    const members=[...group.values()].sort((a,b)=>compareIds(a.station,b.station));
    members.forEach(member=>assigned.add(member.id));
    const starts=members.map(row=>row.start);
    const ends=members.map(row=>row.end);
    const peaks=members.map(row=>row.peak).sort((a,b)=>a-b);
    result.push({
      id:'call-'+anchor.id,start:Math.min(...starts),end:Math.max(...ends),
      peak:peaks[Math.floor(peaks.length/2)],detections:members,unused,
    });
    if(result.length>512) throw new RangeError('候选过多，请缩短采集或调整检测参数');
  }
  return result;
}

export function groupDelays(timeline:Timeline,group:Group,profile:Profile):Delay[] {
  if(group.detections.length<profile.quorum) return [];
  const results:Delay[]=[];
  const rate=timeline.capture.rate;
  for(let i=0;i<group.detections.length;i++) {
    const a=group.detections[i], left=timeline.channel(a.station);
    for(let j=i+1;j<group.detections.length;j++) {
      const b=group.detections[j],right=timeline.channel(b.station);
      const travel=Math.ceil(distance(left.station,right.station)*rate/profile.speed);
      const pad=Math.min(profile.frame,travel+profile.hop);
      const start=Math.max(0,Math.min(a.start,b.start)-pad);
      const end=Math.min(timeline.capture.length,Math.max(a.end,b.end)+pad);
      const length=Math.min(end-start,Math.max(profile.frame*5,2*travel+profile.frame));
      const center=Math.floor((a.peak+b.peak)/2);
      const leftEdge=Math.max(start,Math.min(end-length,center-Math.floor(length/2)));
      results.push(measureDelay(left,right,rate,leftEdge,length,profile));
    }
  }
  return results;
}

export interface Loop {
  vertices:[string,string,string];
  residual:number;
  combinedWeight:number;
}

export function loops(edges:Delay[]):Loop[] {
  const measured=new Map<string,Delay>();
  const ids=new Set<string>();
  for(const edge of edges) {
    if(!edge.primary) continue;
    measured.set(edge.left+'/'+edge.right,edge);
    ids.add(edge.left);
    ids.add(edge.right);
  }
  const ordered=[...ids].sort(compareIds), output:Loop[]=[];
  for(let a=0;a<ordered.length;a++) {
    for(let b=a+1;b<ordered.length;b++) {
      const ab=measured.get(ordered[a]+'/'+ordered[b]);
      if(!ab) continue;
      for(let c=b+1;c<ordered.length;c++) {
        const bc=measured.get(ordered[b]+'/'+ordered[c]);
        const ac=measured.get(ordered[a]+'/'+ordered[c]);
        if(!bc || !ac) continue;
        output.push({vertices:[ordered[a],ordered[b],ordered[c]],
          residual:ab.primary!.lag+bc.primary!.lag-ac.primary!.lag,
          combinedWeight:Math.min(ab.weight,bc.weight,ac.weight)});
      }
    }
  }
  return output.sort((a,b)=>Math.abs(b.residual)-Math.abs(a.residual));
}

import { compareIds,integer,real } from './schema.js';
import type { Channel, Timeline } from './timeline.js';

export interface CoverageWindow {
  start:number;
  end:number;
  covered:number;
  eligible:number;
  longestShortfall:number;
  status:'full'|'partial'|'unavailable';
  stationCoverage:{station:string;known:number;share:number}[];
}

function coverageWindow(channels:readonly Channel[],start:number,end:number,quorum:number,minimumShare:number):CoverageWindow {
  const length=end-start;
  const counts=channels.map(channel=>{
    let known=0;
    for(let i=start;i<end;i++) known+=channel.valid[i];
    return {station:channel.station.id,known,share:known/length};
  });
  const eligible=counts.filter(channel=>channel.share>=minimumShare).length;
  let covered=0,longestShortfall=0,currentShortfall=0;
  for(let i=start;i<end;i++) {
    let known=0;
    for(const channel of channels) known+=channel.valid[i];
    if(known>=quorum) {
      covered++;
      currentShortfall=0;
    } else {
      currentShortfall++;
      longestShortfall=Math.max(longestShortfall,currentShortfall);
    }
  }
  const status=covered===length && eligible>=quorum?'full'
    :covered>0 && eligible>=quorum?'partial':'unavailable';
  return {start,end,covered,eligible,longestShortfall,status,stationCoverage:counts};
}

export function surveyCoverage(timeline:Timeline,opts:{width:number;quorum:number;minimumShare:number}) {
  const width=integer(opts.width,'width',64,timeline.capture.length);
  const quorum=integer(opts.quorum,'quorum',2,timeline.channels.length);
  const minimumShare=real(opts.minimumShare,'minimumShare',.05,1);
  const windows:CoverageWindow[]=[];
  for(let start=0;start<timeline.capture.length;start+=width) {
    windows.push(coverageWindow(timeline.channels,start,Math.min(timeline.capture.length,start+width),quorum,minimumShare));
  }
  const stationQualification=new Map<string,{qualifying:number;isolated:number;missing:number}>();
  for(const channel of timeline.channels) stationQualification.set(channel.station.id,{qualifying:0,isolated:0,missing:0});
  for(const window of windows) {
    for(const coverage of window.stationCoverage) {
      const bucket=stationQualification.get(coverage.station)!;
      if(coverage.share<minimumShare) bucket.missing++;
      else if(window.status==='unavailable') bucket.isolated++;
      else bucket.qualifying++;
    }
  }
  return {capture:timeline.capture.id,signature:timeline.signature,width,quorum,minimumShare,windows,
    stations:[...stationQualification].sort(([a],[b])=>compareIds(a,b)).map(([station,row])=>({station,...row})),
    uncovered:windows.reduce((sum,row)=>sum+row.end-row.start-row.covered,0)};
}

export function recurringGaps(timeline:Timeline,step:number) {
  integer(step,'step',64,timeline.capture.length);
  const windows=[];
  for(let start=0;start<timeline.capture.length;start+=step) {
    const end=Math.min(start+step,timeline.capture.length);
    const counts=new Map<string,number>();
    let total=0;
    for(let i=start;i<end;i++) {
      const lost=timeline.channels.filter(ch=>!ch.valid[i]).map(ch=>ch.station.id);
      if(lost.length===0) continue;
      const key=lost.join('/');
      counts.set(key,(counts.get(key)??0)+1);
      total++;
    }
    const top=[...counts].sort(([a,n],[b,m])=>m-n || compareIds(a,b)).slice(0,8);
    windows.push({start,end,affected:total,groups:top.map(([key,samples])=>({stations:key.split('/'),samples})),
      other:total-top.reduce((sum,[,count])=>sum+count,0)});
  }
  return {source:timeline.signature,step,windows};
}

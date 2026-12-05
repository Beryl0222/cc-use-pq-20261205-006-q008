import { extract, type Channel } from '../capture/timeline.js';
import { type Profile } from '../capture/schema.js';
import { bandStatistics, hanning, quantile, type Band } from './spectrum.js';

export interface Frame extends Band {
  start: number;
  end: number;
  coverage: number;
  clipped: number;
  status:'gap'|'quiet'|'candidate';
}

export interface Detection {
  id:string;
  station:string;
  start:number;
  end:number;
  peak:number;
  peakEnergy:number;
  centerHz:number;
  coverage:number;
  frames:number;
}

export interface ChannelScan {
  station:string;
  background:number|null;
  threshold:number|null;
  frames:Frame[];
  detections:Detection[];
  skipped:number;
}

function spans(frames: Frame[], channel: Channel, profile: Profile): Detection[] {
  const groups: Detection[] = [];
  let accepted:Frame[] = [];
  const finish = () => {
    if (accepted.length < profile.minimumFrames) {
      accepted=[];
      return;
    }
    const start=accepted[0].start;
    const end=accepted[accepted.length-1].end;
    const peak=accepted.reduce((a,b)=>b.bandEnergy>a.bandEnergy ? b:a);
    const raw=extract(channel,start,end-start);
    const weighted=accepted.reduce((acc,row)=>acc+(row.center??0)*row.bandEnergy,0);
    const weight=accepted.reduce((acc,row)=>acc+row.bandEnergy,0);
    groups.push({id:channel.station.id+'-'+start,station:channel.station.id,start,end,
      peak:Math.floor((peak.start+peak.end)/2), peakEnergy:peak.bandEnergy,
      centerHz:weight ? weighted/weight:0, coverage:raw.coverage,frames:accepted.length});
    accepted=[];
  };
  for(const frame of frames) {
    if(frame.status==='gap') {
      finish();
    } else if(frame.status==='candidate') {
      const last=accepted.at(-1);
      if(last && frame.start-last.start>profile.hop+profile.mergeGap) finish();
      accepted.push(frame);
    }
  }
  finish();
  return groups;
}

export function scan(channel:Channel,rate:number,profile:Profile):ChannelScan {
  const frames:Frame[]=[];
  const weights=hanning(profile.frame);
  const energies:number[]=[];
  for(let start=0; start+profile.frame<=channel.samples.length; start+=profile.hop) {
    const window=extract(channel,start,profile.frame);
    const band=bandStatistics(window.values,window.mask,weights,rate,profile.low,profile.high,window.mean);
    const eligible=window.coverage>=profile.minCoverage && window.clipped<=window.known/12;
    if(eligible) energies.push(band.bandEnergy);
    frames.push({...band,start,end:start+profile.frame,coverage:window.coverage,clipped:window.clipped,
      status:eligible?'quiet':'gap'});
  }
  const background=energies.length ? quantile(energies,.25):null;
  const threshold=background===null ? null : Math.max(profile.absoluteFloor,background*profile.energyRatio);
  for(const row of frames) {
    if (threshold!==null && row.status==='quiet' && row.bandEnergy>=threshold && row.concentration>=.32) {
      row.status='candidate';
    }
  }
  return {station:channel.station.id,background,threshold,frames,detections:spans(frames,channel,profile),
    skipped:frames.length-energies.length};
}

export function summarizeScan(scans:ChannelScan[]) {
  return scans.map(result=>{
    const eligible=result.frames.filter(frame=>frame.status!=='gap');
    return {
      station:result.station,background:result.background,threshold:result.threshold,
      frames:result.frames.length, skipped:result.skipped,
      strongFrames:eligible.filter(frame=>frame.status==='candidate').length,
      typicalConcentration:eligible.length ? quantile(eligible.map(frame=>frame.concentration),.5):null,
      detections:result.detections,
    };
  });
}

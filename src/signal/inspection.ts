import { expect,integer,real, type Profile } from '../capture/schema.js';
import { extract,type Channel } from '../capture/timeline.js';
import { bandStatistics,hanning,quantile,transformed } from './spectrum.js';
import type { ChannelScan } from './detection.js';

export interface LoadRange {
  start:number;
  end:number;
}

export function readRange(start:unknown,end:unknown,length:number):LoadRange {
  const lower=integer(start??0,'start',0,length-1);
  const upper=integer(end??length,'end',lower+1,length);
  return {start:lower,end:upper};
}

export function noiseOverview(channel:Channel,period:number) {
  integer(period,'period',32,32768);
  const records=[];
  for(let start=0;start<channel.samples.length;start+=period) {
    const length=Math.min(period,channel.samples.length-start);
    const window=extract(channel,start,length);
    records.push({start,end:start+length,known:window.known,coverage:window.coverage,
      clipped:window.clipped,mean:window.known ? window.mean:null,rms:window.known ? window.rms:null});
  }
  const clean=records.filter(row=>row.coverage>=.8 && row.clipped===0 && row.rms!==null);
  const magnitudes=clean.map(row=>row.rms!);
  return {station:channel.station.id,period,quietRms:magnitudes.length ? quantile(magnitudes,.2):null,
    typicalRms:magnitudes.length ? quantile(magnitudes,.5):null,
    highRms:magnitudes.length ? quantile(magnitudes,.95):null,records};
}

interface Slice {
  start:number;
  end:number;
  coverage:number;
  energies:number[];
}

export function spectrogram(channel:Channel,rate:number,profile:Profile,range:LoadRange,
                            bands:number,limit:number) {
  integer(bands,'bands',4,64);
  integer(limit,'limit',1,256);
  expect(range.end-range.start>=profile.frame,'range','范围小于频谱窗');
  const n=1+Math.floor((range.end-range.start-profile.frame)/profile.hop);
  const stride=Math.max(1,Math.ceil(n/limit));
  const edges=Array.from({length:bands+1},(_,i)=>i*rate/(2*bands));
  const weights=hanning(profile.frame);
  const rows:Slice[]=[];
  for(let i=0;i<n;i+=stride) {
    const start=range.start+i*profile.hop;
    const window=extract(channel,start,profile.frame);
    if(window.coverage<profile.minCoverage) {
      rows.push({start,end:start+profile.frame,coverage:window.coverage,energies:[]});
      continue;
    }
    const values=Float64Array.from(window.values,(value,j)=>window.mask[j]?(value-window.mean)*weights[j]:0);
    const norm=weights.reduce((sum,w,j)=>sum+window.mask[j]*w*w,0);
    const {real,imaginary}=transformed(values);
    const energies=new Array<number>(bands).fill(0);
    for(let bin=1;bin<=profile.frame/2;bin++) {
      const frequency=bin*rate/profile.frame;
      const index=Math.min(bands-1,Math.floor(frequency*2*bands/rate));
      const power=(real[bin]**2+imaginary[bin]**2)*(bin===profile.frame/2 ? 1:2);
      energies[index]+=power/(norm*profile.frame);
    }
    rows.push({start,end:start+profile.frame,coverage:window.coverage,energies});
  }
  return {station:channel.station.id,rate,frame:profile.frame,edges,stride,rows};
}

export function bandDetail(channel:Channel,rate:number,range:LoadRange,low:number,high:number) {
  real(low,'low',0,rate/2);
  real(high,'high',low,rate/2);
  const width=integer(range.end-range.start,'length',4,8192);
  expect((width&(width-1))===0,'length','单窗需要 2 的整数次幂');
  const window=extract(channel,range.start,width);
  const stats=bandStatistics(window.values,window.mask,hanning(width),rate,low,high,window.mean);
  return {station:channel.station.id,...range,low,high,coverage:window.coverage,clipped:window.clipped,...stats};
}

export function detectionDetails(result:ChannelScan, id:string) {
  const selected=result.detections.find(row=>row.id===id);
  if(!selected) return null;
  const frames=result.frames.filter(row=>row.start>=selected.start && row.end<=selected.end);
  const last=frames.at(-1);
  const first=frames[0];
  const neighbors=result.frames.filter(row=>row.start<(last?.end??selected.end)
    && row.end>(first?.start??selected.start) && !frames.includes(row));
  return {
    detection:selected,
    background:result.background,threshold:result.threshold,
    frameCount:frames.length,thresholdFrames:frames.filter(row=>row.status==='candidate'),
    adjacentFrames:neighbors.map(row=>({start:row.start,coverage:row.coverage,status:row.status})),
  };
}

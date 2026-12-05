import { type Channel, extract } from '../capture/timeline.js';
import { distance, type Profile } from '../capture/schema.js';
import { crossSpectrum, hanning, powerOfTwo, transformed } from './spectrum.js';

export interface DelayPeak {
  lag:number;
  score:number;
  coverage:number;
}

export interface Delay {
  left:string;
  right:string;
  status:'measured'|'gap'|'weak'|'unsupported';
  maximumLag:number;
  primary:DelayPeak|null;
  alternatives:DelayPeak[];
  ambiguity:number|null;
  weight:number;
  window:{start:number;length:number};
}

function overlap(left:Uint8Array,right:Uint8Array,lag:number):number {
  const from=Math.max(0,-lag);
  const to=Math.min(left.length,right.length-lag);
  let count=0;
  for(let i=from;i<to;i++) count+=left[i]*right[i+lag];
  return to>from ? count/(to-from):0;
}

function coincidence(left:Float64Array,right:Float64Array,a:Uint8Array,b:Uint8Array,lag:number):number {
  let dot=0,la=0,lb=0;
  const from=Math.max(0,-lag), to=Math.min(left.length,right.length-lag);
  for(let i=from;i<to;i++) {
    if(!a[i] || !b[i+lag]) continue;
    const x=left[i], y=right[i+lag];
    dot+=x*y;
    la+=x*x;
    lb+=y*y;
  }
  return la && lb ? Math.max(-1,Math.min(1,dot/Math.sqrt(la*lb))):0;
}

function offsetAt(values:Float64Array,lag:number):number {
  return values[(lag+values.length)%values.length];
}

export function measureDelay(left:Channel,right:Channel,rate:number,start:number,length:number,profile:Profile):Delay {
  const meters=distance(left.station,right.station);
  const maximumLag=Math.ceil(meters*rate/profile.speed)+1;
  const base={left:left.station.id,right:right.station.id,maximumLag,window:{start,length},
    primary:null,alternatives:[],ambiguity:null,weight:0} satisfies Omit<Delay,'status'>;
  if(maximumLag>=length/2 || maximumLag>2048 || meters<.01) return {...base,status:'unsupported'};
  const a=extract(left,start,length), b=extract(right,start,length);
  if(Math.min(a.coverage,b.coverage)<profile.minCoverage) return {...base,status:'gap'};
  if(a.rms===0 || b.rms===0) return {...base,status:'weak'};
  const weights=hanning(length);
  const l=Float64Array.from(a.values,(v,i)=>a.mask[i]?(v-a.mean)*weights[i]:0);
  const r=Float64Array.from(b.values,(v,i)=>b.mask[i]?(v-b.mean)*weights[i]:0);
  const size=powerOfTwo(2*length);
  const wave=crossSpectrum(transformed(l,size),transformed(r,size),rate,profile.low,profile.high,.65).real;
  const seeds:{lag:number; peak:number}[]=[];
  for(let lag=-maximumLag;lag<=maximumLag;lag++) {
    const value=offsetAt(wave,lag);
    if(value>0 && value>=offsetAt(wave,lag-1) && value>=offsetAt(wave,lag+1)) {
      seeds.push({lag,peak:value});
    }
  }
  seeds.sort((a,b)=>b.peak-a.peak || Math.abs(a.lag)-Math.abs(b.lag) || a.lag-b.lag);
  if(!seeds.length) return {...base,status:'weak'};
  const highest=seeds[0].peak;
  const measured: DelayPeak[]=[];
  for(const seed of seeds.slice(0,12)) {
    const coverage=overlap(a.mask,b.mask,seed.lag);
    if(coverage<profile.minCoverage) continue;
    const resemblance=coincidence(a.values,b.values,a.mask,b.mask,seed.lag);
    if(resemblance<.14) continue;
    const before=offsetAt(wave,seed.lag-1), after=offsetAt(wave,seed.lag+1);
    const span=before-2*seed.peak+after;
    const adjustment=span<0 ? .5*(before-after)/span:0;
    measured.push({lag:Math.max(-maximumLag,Math.min(maximumLag,seed.lag+adjustment)),
      coverage,score:Math.sqrt(resemblance*seed.peak/highest)});
  }
  measured.sort((a,b)=>b.score-a.score || Math.abs(a.lag)-Math.abs(b.lag) || a.lag-b.lag);
  const primary=measured[0];
  if(!primary) return {...base,status:'weak'};
  const alternatives=measured.slice(1).filter(row=>Math.abs(row.lag-primary.lag)>=2).slice(0,3);
  const ambiguity=alternatives.length ? alternatives[0].score/primary.score:0;
  return {...base,status:'measured',primary,alternatives,ambiguity,
    weight:primary.coverage*primary.score*(1-.6*ambiguity)};
}

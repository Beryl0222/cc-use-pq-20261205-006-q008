import { compareIds,distance,expect,integer,real,type Profile } from '../capture/schema.js';
import type { Timeline } from '../capture/timeline.js';
import { measureDelay } from '../signal/delay.js';
import { quantile } from '../signal/spectrum.js';
import type { Beacon } from './calibration.js';
import { huber } from '../localize/geometry.js';

interface Comparison {
  beacon:string;
  phase:Beacon['use'];
  pair:string;
  observed:number|null;
  difference:number;
  weight:number;
}

interface FitMetrics {
  references:number;
  pairs:number;
  loss:number|null;
  rms:number|null;
  p90:number|null;
}

export interface SpeedOptions {
  minimum:number;
  maximum:number;
  step:number;
  minimumReferences:number;
  minimumDifference:number;
  maximumError:number;
}

function speedMetrics(rows:Comparison[],factor:number, threshold:number):FitMetrics {
  const errors:number[]=[];
  const refs=new Set<string>();
  let weight=0,loss=0,squared=0;
  for(const row of rows) {
    if(row.observed===null || row.weight<=0) continue;
    const error=row.observed-row.difference*factor;
    refs.add(row.beacon);
    errors.push(Math.abs(error));
    weight+=row.weight;
    loss+=row.weight*huber(error,threshold);
    squared+=row.weight*error*error;
  }
  return {
    references:refs.size,pairs:errors.length,loss:weight?loss/weight:null,
    rms:weight?Math.sqrt(squared/weight):null,p90:errors.length?quantile(errors,.9):null,
  };
}

function comparisons(timeline:Timeline,profile:Profile,beacons:Beacon[],minimumDifference:number) {
  const rows:Comparison[]=[];
  for(const beacon of beacons) {
    for(let a=0;a<timeline.channels.length;a++) {
      const left=timeline.channels[a];
      for(let b=a+1;b<timeline.channels.length;b++) {
        const right=timeline.channels[b];
        const difference=distance(beacon.position,right.station)-distance(beacon.position,left.station);
        if(Math.abs(difference)<minimumDifference) continue;
        const measured=measureDelay(left,right,timeline.capture.rate,beacon.start,beacon.length,profile);
        rows.push({beacon:beacon.id,pair:left.station.id+'/'+right.station.id,phase:beacon.use,
          difference,observed:measured.primary?.lag??null,weight:measured.weight});
      }
    }
  }
  return rows;
}

export function speedOptions(input:Partial<SpeedOptions>):SpeedOptions {
  const minimum=real(input.minimum??325,'minimum',290,400);
  const maximum=real(input.maximum??365,'maximum',minimum,400);
  const step=real(input.step??1,'step',.25,20);
  const minimumReferences=integer(input.minimumReferences??2,'minimumReferences',1,20);
  const minimumDifference=real(input.minimumDifference??2,'minimumDifference',.1,1000);
  const maximumError=real(input.maximumError??3,'maximumError',.1,20);
  return {minimum,maximum,step,minimumReferences,minimumDifference,maximumError};
}

export function compareSoundSpeed(timeline:Timeline,profile:Profile,beacons:Beacon[],options:SpeedOptions) {
  // A lower speed grants a wide correlation search regardless of the existing
  // nominal speed. Scoring never re-estimates the peaks for each hypothesized speed.
  const rows=comparisons(timeline,{...profile,speed:Math.min(options.minimum,profile.speed)},
    beacons,options.minimumDifference);
  const fit=rows.filter(row=>row.phase==='fit');
  const check=rows.filter(row=>row.phase==='check');
  const score=(pick:Comparison[],speed:number)=>speedMetrics(pick,timeline.capture.rate/speed,options.maximumError);
  const baseline={speed:profile.speed,fit:score(fit,profile.speed),check:score(check,profile.speed)};
  const profileRange=1+Math.floor((options.maximum-options.minimum)/options.step+1e-10);
  const trials=Array.from({length:profileRange},(_,i)=>{
    const speed=options.minimum+i*options.step;
    return {speed,fit:score(fit,speed)};
  }).sort((a,b)=>(a.fit.loss??Infinity)-(b.fit.loss??Infinity)
    || Math.abs(a.speed-profile.speed)-Math.abs(b.speed-profile.speed) || a.speed-b.speed);
  const best=trials[0];
  const held=score(check,best.speed);
  const acceptable=best.fit.references>=options.minimumReferences && held.references>0 && held.p90!==null
    && held.p90<=options.maximumError && baseline.check.loss!==null && held.loss!<=baseline.check.loss+1e-10;
  const cause=best.fit.references<options.minimumReferences?'fitting-support'
    :held.references===0?'checking-support'
      :!acceptable?'checking-residual':'verified';
  const byPair=new Map<string,{used:number;missing:number;maxAbsDifference:number}>();
  for(const row of rows) {
    const counts=byPair.get(row.pair)??{used:0,missing:0,maxAbsDifference:0};
    counts.used+=Number(row.observed!==null);
    counts.missing+=Number(row.observed===null);
    counts.maxAbsDifference=Math.max(counts.maxAbsDifference,Math.abs(row.difference));
    byPair.set(row.pair,counts);
  }
  return {
    capture:timeline.capture.id,source:timeline.signature,baseline,
    trialCount:trials.length,selectedSpeed:acceptable?best.speed:null,reason:cause,
    bestFit:best,held,estimatedPairs:[...byPair].sort(([a],[b])=>compareIds(a,b)).map(([pair,item])=>({pair,...item})),
  };
}

export function validateReferenceBudget(timeline:Timeline,profile:Profile,beacons:Beacon[]) {
  const n=timeline.capture.stations.length;
  const area=profile.search;
  const cells=(1+Math.floor((area.east-area.west)/area.step))*(1+Math.floor((area.north-area.south)/area.step));
  const pairs=n*(n-1)/2;
  const checks=beacons.filter(beacon=>beacon.use==='check').length;
  expect(cells*pairs*checks<=25_000_000,'beacons','核查的参考声、成对设备与网格组合过大');
  expect(beacons.reduce((sum,b)=>sum+b.length,0)*pairs<=18_000_000,'beacons','合计时差采样超过核查上限');
}

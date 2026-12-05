import { array, compareIds, distance, expect, identifier, integer, object, point, real,
  type Point, type Profile, type Station } from '../capture/schema.js';
import type { Timeline } from '../capture/timeline.js';
import { measureDelay, type Delay } from '../signal/delay.js';
import { quantile } from '../signal/spectrum.js';
import { Search } from '../localize/geometry.js';

export interface Beacon {
  id:string;
  position:Point;
  start:number;
  length:number;
  use:'fit'|'check';
}

export interface CalibrationOptions {
  reference:string;
  maxOffset:number;
  minReferences:number;
  maxResidual:number;
}

export function readBeacons(input:unknown,timeline:Timeline):Beacon[] {
  const beacons=array(input,'beacons',2,80).map((raw,i):Beacon=>{
    const path='beacons['+i+']';
    const row=object(raw,path);
    const start=integer(row.start,path+'.start',0,timeline.capture.length-64);
    const length=integer(row.length,path+'.length',64,Math.min(8192,timeline.capture.length-start));
    expect(row.use==='fit' || row.use==='check',path+'.use','需要 fit 或 check');
    return {id:identifier(row.id,path+'.id'),position:point(row.position,path+'.position'),start,length,use:row.use};
  }).sort((a,b)=>a.start-b.start || compareIds(a.id,b.id));
  expect(new Set(beacons.map(row=>row.id)).size===beacons.length,'beacons','参考声编号重复');
  expect(beacons.some(row=>row.use==='fit') && beacons.some(row=>row.use==='check'),'beacons','训练与独立核查均需要');
  for(let i=1;i<beacons.length;i++) {
    expect(beacons[i].start>=beacons[i-1].start+beacons[i-1].length,'beacons','参考声时间范围不能重合');
  }
  return beacons;
}

export interface ReferenceMeasurement {
  beacon:string;
  station:string;
  use:Beacon['use'];
  observed:number|null;
  expected:number;
  discrepancy:number|null;
  quality:number;
  status:Delay['status'];
}

function measured(timeline:Timeline,profile:Profile,root:Station,station:Station,marker:Beacon):ReferenceMeasurement {
  const left=timeline.channel(root.id),right=timeline.channel(station.id);
  const delay=measureDelay(left,right,timeline.capture.rate,marker.start,marker.length,profile);
  const expected=(distance(marker.position,station)-distance(marker.position,root))*timeline.capture.rate/profile.speed;
  const observed=delay.primary?.lag??null;
  return {beacon:marker.id,station:station.id,use:marker.use,observed,expected,
    discrepancy:observed===null ? null:observed-expected,quality:delay.weight,status:delay.status};
}

interface Metrics {
  used:number;
  skipped:number;
  median:number|null;
  p90:number|null;
  rms:number|null;
}

function residuals(rows: ReferenceMeasurement[], shift:number):Metrics {
  const values=rows.flatMap(row=>row.discrepancy===null ? []:[Math.abs(row.discrepancy-shift)]);
  return {used:values.length,skipped:rows.length-values.length,
    median:values.length ? quantile(values,.5):null,p90:values.length ? quantile(values,.9):null,
    rms:values.length ? Math.sqrt(values.reduce((sum,v)=>sum+v*v,0)/values.length):null};
}

interface Adjustment {
  station:string;
  previousOffset:number;
  correction:number|null;
  proposedOffset:number|null;
  chosenOffset:number;
  reason:'reference'|'accepted'|'not-enough-fit'|'out-of-range'|'not-enough-check'|'not-improved';
  train:Metrics;
  before:Metrics;
  after:Metrics|null;
}

function adjust(station:Station,rows:ReferenceMeasurement[],options:CalibrationOptions):Adjustment {
  const fit=rows.filter(row=>row.use==='fit');
  const check=rows.filter(row=>row.use==='check');
  const available=fit.flatMap(row=>row.discrepancy===null ? []:[row.discrepancy]);
  const before=residuals(check,0);
  const train=residuals(fit,0);
  const common={station:station.id,previousOffset:station.offset,chosenOffset:station.offset,train,before};
  if (available.length<options.minReferences) return {
    ...common,correction:null,proposedOffset:null,after:null,reason:'not-enough-fit',
  };
  const correction=Math.round(quantile(available,.5));
  const proposedOffset=station.offset+correction;
  if(Math.abs(correction)>options.maxOffset || Math.abs(proposedOffset)>32768) {
    return {...common,correction,proposedOffset,after:null,reason:'out-of-range'};
  }
  const after=residuals(check,correction);
  if(!after.used) return {...common,correction,proposedOffset,after,reason:'not-enough-check'};
  if(after.p90!>options.maxResidual || (after.rms!>before.rms! && correction!==0)) {
    return {...common,correction,proposedOffset,after,reason:'not-improved'};
  }
  return {...common,correction,proposedOffset,after,chosenOffset:proposedOffset,reason:'accepted'};
}

export function calibrate(timeline:Timeline,profile:Profile,beacons:Beacon[],options:CalibrationOptions) {
  const root=timeline.channel(options.reference).station;
  const rows:ReferenceMeasurement[]=[];
  const devices:Adjustment[]=[];
  for(const station of timeline.capture.stations) {
    if(station.id===root.id) {
      const empty=residuals([],0);
      devices.push({station:station.id,previousOffset:station.offset,proposedOffset:station.offset,
        chosenOffset:station.offset,correction:0,reason:'reference',train:empty,before:empty,after:empty});
      continue;
    }
    const stationRows=beacons.map(beacon=>measured(timeline,profile,root,station,beacon));
    rows.push(...stationRows);
    devices.push(adjust(station,stationRows,options));
  }
  const choices=Object.fromEntries(devices.map(mic=>[mic.station,mic.chosenOffset]));
  return {capture:timeline.capture.id,source:timeline.signature,reference:root.id,
    scheme:'fixed-offset',devices,measurements:rows,choices};
}

export function beaconLocalization(timeline:Timeline,profile:Profile,beacons:Beacon[]) {
  const search=new Search(timeline.capture.stations,timeline.capture.rate,profile);
  const output=[];
  for(const beacon of beacons.filter(row=>row.use==='check')) {
    const pairs:Delay[]=[];
    for(let i=0;i<timeline.channels.length;i++) {
      for(let j=i+1;j<timeline.channels.length;j++) {
        pairs.push(measureDelay(timeline.channels[i],timeline.channels[j],timeline.capture.rate,
          beacon.start,beacon.length,profile));
      }
    }
    const predicted=search.solve(pairs);
    output.push({
      id:beacon.id,reference:beacon.position,status:predicted.status,
      estimate:predicted.status==='located' ? predicted.best:null,
      error:predicted.status==='located' && predicted.best ? distance(predicted.best,beacon.position):null,
      measure:search.inspect(beacon.position,pairs),
      usable:pairs.filter(pair=>pair.primary).length,
    });
  }
  const errors=output.flatMap(row=>row.error===null?[]:[row.error]);
  return {capture:timeline.capture.id,source:timeline.signature,cases:output,
    located:errors.length,unknown:output.length-errors.length,
    median:errors.length ? quantile(errors,.5):null,p90:errors.length ? quantile(errors,.9):null};
}

export function calibrationOptions(value:unknown, capture:Timeline):CalibrationOptions {
  const v=object(value,'calibration');
  const reference=identifier(v.reference??capture.channels[0].station.id,'reference');
  capture.channel(reference);
  return {
    reference,
    maxOffset:integer(v.maxOffset??8,'maxOffset',0,2048),
    minReferences:integer(v.minReferences??2,'minReferences',1,24),
    maxResidual:real(v.maxResidual??2,'maxResidual',.05,32),
  };
}

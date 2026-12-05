import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { distance,readCapture,readProfile,type Point,type Station,type Block } from '../src/capture/schema.js';
import { Timeline } from '../src/capture/timeline.js';

export const mics:Station[]=[
  {id:'pine',x:0,y:0,offset:3,gain:1,region:'west'},
  {id:'ridge',x:28,y:0,offset:-4,gain:1,region:'east'},
  {id:'fern',x:0,y:26,offset:7,gain:1,region:'west'},
  {id:'brook',x:28,y:26,offset:1,gain:1,region:'east'},
];

export const chirps=[
  {start:500,position:{x:8,y:11},seed:17},
  {start:3400,position:{x:21,y:18},seed:23},
  {start:6250,position:{x:12,y:6},seed:73},
];

const rate=4000;
const length=8192;

function noise(seed:number) {
  let value=seed>>>0;
  return ()=>{
    value=(Math.imul(value,1664525)+1013904223)>>>0;
    return ((value>>>8)/0xffffff)*2-1;
  };
}

function signal(t:number,variant:number):number {
  if(t<0 || t>=640) return 0;
  const scale=Math.sin(Math.PI*t/640)**2;
  const chirp=2*Math.PI*((430+variant%53)*t/rate+2.2*t*t/(rate*2));
  const upper=2*Math.PI*(1100*t/rate+1.6*t*t/(rate*2));
  return scale*(Math.sin(chirp)*.75+Math.sin(upper+.25)*.19+Math.sin(2*Math.PI*768*t/rate)*.13);
}

type Options={
  mics?:Station[];
  sourceSpeed?:number;
  sounds?:typeof chirps;
  offset?:Record<string,number>;
  mute?:string[];
  gaps?:{station:string;from:number;to:number}[];
};

export function buildCapture(options:Options={}) {
  const stations=options.mics??mics;
  const sounds=options.sounds??chirps;
  const base=options.sourceSpeed??343;
  const blocks:Block[]=stations.map((mic,i)=>{
    const sample=Array.from({length},()=>{
      return 0;
    }) as (number|null)[];
    const next=noise(27+i);
    for(let t=0;t<length;t++) sample[t]=Math.round(next()*45);
    for(const call of sounds) {
      if(options.mute?.includes(mic.id)) continue;
      const travel=Math.round(distance(call.position,mic)*rate/base);
      const delay=options.offset?.[mic.id]??0;
      for(let t=0;t<640;t++) {
        const index=call.start+travel+t+delay;
        if(index>=0 && index<length) sample[index]=Math.round(sample[index]!+12000*signal(t,call.seed));
      }
    }
    for(const gap of options.gaps??[]) {
      if(gap.station!==mic.id) continue;
      for(let t=gap.from;t<gap.to;t++) sample[t]=null;
    }
    return {station:mic.id,start:mic.offset,pcm:sample};
  });
  return {id:'forest-study',rate,length,stations,blocks};
}

export function profileInput() {
  return {
    frame:256,hop:64,low:390,high:1450,quorum:3,minCoverage:.75,
    energyRatio:5,absoluteFloor:.00018,mergeGap:128,minimumFrames:2,
    speed:343,minimumPairs:3,maximumResidual:3.5,ambiguityLoss:.32,separation:9,episodeGap:500,
    search:{west:0,east:28,south:0,north:26,step:1,closures:[] as {west:number;east:number;south:number;north:number}[]},
  };
}

export function field(options:Options={},changes:Partial<ReturnType<typeof profileInput>>={}) {
  const input=readCapture(buildCapture(options));
  const timeline=new Timeline(input);
  return {input,timeline,profile:readProfile({...profileInput(),...changes},input)};
}

export function references() {
  return chirps.map((sound,i)=>({id:'reference-'+i,position:sound.position,start:sound.start-64,length:1200,
    use:i<2?'fit' as const:'check' as const}));
}

export function labels() {
  return chirps.map((sound,i)=>({id:'call-'+i,start:sound.start,end:sound.start+1100,position:sound.position}));
}

export function regions() {
  const box=(id:string,west:number,east:number)=>({id,polygon:[
    {x:west,y:0},{x:east,y:0},{x:east,y:26},{x:west,y:26},
  ]});
  return [box('east',14,28),box('west',0,14)];
}

export function saveInputs(directory:string) {
  const set={
    capture:buildCapture(),profile:profileInput(),beacons:references(),labels:labels(),regions:regions(),
    profiles:[{id:'full',profile:profileInput()},{id:'strict',profile:{...profileInput(),absoluteFloor:.3}}],
  };
  for(const [key,value] of Object.entries(set)) {
    writeFileSync(join(directory,key+'.json'),JSON.stringify(value));
  }
  return set;
}

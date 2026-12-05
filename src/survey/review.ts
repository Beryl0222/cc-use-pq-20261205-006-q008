import { array, compareIds, distance, expect, identifier, integer, object, point, real,
  type Point, type Profile } from '../capture/schema.js';
import type { Timeline } from '../capture/timeline.js';
import { evaluate, type Analysis, type Event } from '../localize/events.js';
import { quantile } from '../signal/spectrum.js';

export interface Label {
  id:string;
  start:number;
  end:number;
  position:Point|null;
}

export interface Match {
  label:string;
  event:string|null;
  state:'match'|'position-miss'|'review'|'missing';
  overlap:number;
  error:number|null;
}

export function readLabels(value:unknown,length:number):Label[] {
  const labels=array(value,'labels',0,500).map((raw,i)=>{
    const name='labels['+i+']';
    const v=object(raw,name);
    const start=integer(v.start,name+'.start',0,length-1);
    const end=integer(v.end,name+'.end',start+1,length);
    return {id:identifier(v.id,name+'.id'),start,end,
      position:v.position==null ? null:point(v.position,name+'.position')};
  }).sort((a,b)=>a.start-b.start || compareIds(a.id,b.id));
  expect(new Set(labels.map(row=>row.id)).size===labels.length,'labels','标注标识重复');
  for(let i=1;i<labels.length;i++) {
    expect(labels[i].start>=labels[i-1].end,'labels','标注窗口在时间上必须互不重叠');
  }
  return labels;
}

function overlap(a:Label,b:Event):number {
  const common=Math.max(0,Math.min(a.end,b.group.end)-Math.max(a.start,b.group.start));
  const union=Math.max(a.end,b.group.end)-Math.min(a.start,b.group.start);
  return common/union;
}

function match(label:Label,event:Event|null,share:number,tolerance:number):Match {
  if(!event) return {label:label.id,event:null,state:'missing',overlap:0,error:null};
  const position=event.position.status==='located' ? event.position.best:null;
  const error=label.position && position ? distance(label.position,position):null;
  const state=event.position.status!=='located' ? 'review':error!==null && error>tolerance ? 'position-miss':'match';
  return {label:label.id,event:event.id,state,overlap:share,error};
}

export function review(analysis:Analysis,labels:Label[],settings:{minOverlap?:number;distance?:number}={}) {
  const minOverlap=real(settings.minOverlap??.2,'minOverlap',.01,1);
  const tolerance=real(settings.distance??12,'distance',0,10000);
  const proposals=[];
  for(const label of labels) {
    for(const event of analysis.events) {
      const share=overlap(label,event);
      if(share>=minOverlap) proposals.push({label,event,share});
    }
  }
  proposals.sort((a,b)=>b.share-a.share || compareIds(a.label.id,b.label.id) || compareIds(a.event.id,b.event.id));
  const linked=new Set<string>(),selected=new Map<string,{event:Event;share:number}>();
  for(const {label,event,share} of proposals) {
    if(linked.has(event.id) || selected.has(label.id)) continue;
    selected.set(label.id,{event,share});
    linked.add(event.id);
  }
  const matches=labels.map(label=>{
    const row=selected.get(label.id);
    return match(label,row?.event??null,row?.share??0,tolerance);
  });
  const geolocated=matches.filter(row=>row.error!==null);
  const missing=matches.filter(row=>row.state==='missing').length;
  const correct=matches.filter(row=>row.state==='match').length;
  return {source:analysis.source,minOverlap,tolerance,labels:labels.length,
    matched:matches.length-missing,missing,correct,located:geolocated.length,
    positionMedian:geolocated.length ? quantile(geolocated.map(row=>row.error!),.5):null,
    falseAlarms:analysis.events.filter(row=>!linked.has(row.id)).map(row=>row.id),matches};
}

export function compareProfiles(timeline:Timeline,candidates:{id:string;profile:Profile}[],labels:Label[],
                                settings:{minOverlap?:number;distance?:number}={}) {
  expect(candidates.length>=2 && candidates.length<=6,'profiles','需要 2 至 6 组对照');
  expect(new Set(candidates.map(row=>row.id)).size===candidates.length,'profiles','配置编号重复');
  const results=candidates.map(row=>({id:row.id,result:review(evaluate(timeline,row.profile),labels,settings)}));
  const shared=labels.filter(label=>label.position && results.every(candidate=>
    candidate.result.matches.some(row=>row.label===label.id && row.error!==null))).map(row=>row.id);
  const sharedSet=new Set(shared);
  const scores=results.map(candidate=>{
    const matchSet=candidate.result.matches.filter(row=>sharedSet.has(row.label));
    const positionP90=matchSet.length?quantile(matchSet.map(row=>row.error!),.9):null;
    return {...candidate,positionP90};
  }).sort((a,b)=>b.result.correct-a.result.correct || a.result.falseAlarms.length-b.result.falseAlarms.length
    || (a.positionP90 ?? Infinity)-(b.positionP90 ?? Infinity) || compareIds(a.id,b.id));
  return {mode:'matched-labels',source:timeline.signature,commonPositionLabels:shared,
    selected:scores[0].result.correct ? scores[0].id:null,scores};
}

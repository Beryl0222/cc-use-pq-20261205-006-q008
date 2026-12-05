import { type Point,compareIds,expect,identifier,object,point,array } from '../capture/schema.js';
import type { Analysis,Event } from '../localize/events.js';

export interface Region {
  id:string;
  polygon:Point[];
}

function edge(a:Point,b:Point,p:Point):boolean {
  const cross=(p.x-a.x)*(b.y-a.y)-(p.y-a.y)*(b.x-a.x);
  if(Math.abs(cross)>1e-8) return false;
  return p.x>=Math.min(a.x,b.x)-1e-8 && p.x<=Math.max(a.x,b.x)+1e-8
    && p.y>=Math.min(a.y,b.y)-1e-8 && p.y<=Math.max(a.y,b.y)+1e-8;
}

export function inside(region:Region,p:Point):'inside'|'outside'|'edge' {
  let present=false;
  const points=region.polygon;
  for(let i=0;i<points.length;i++) {
    const a=points[i],b=points[(i+1)%points.length];
    if(edge(a,b,p)) return 'edge';
    if((p.y<a.y)===(p.y<b.y)) continue;
    const limit=(b.x-a.x)*(p.y-a.y)/(b.y-a.y)+a.x;
    if(p.x<limit) present=!present;
  }
  return present?'inside':'outside';
}

export function readRegions(input:unknown):Region[] {
  const regions=array(input,'regions',1,32).map((entry,i)=>{
    const key='regions['+i+']';
    const row=object(entry,key);
    const polygon=array(row.polygon,key+'.polygon',3,32).map((p,j)=>point(p,key+'.polygon['+j+']'));
    let size=0;
    for(let j=0;j<polygon.length;j++) {
      const a=polygon[j],b=polygon[(j+1)%polygon.length];
      expect(a.x!==b.x || a.y!==b.y,key,'区域包含重复相邻顶点');
      size+=a.x*b.y-a.y*b.x;
    }
    expect(Math.abs(size)>1e-8,key,'面积必须非零，坐标按边界顺序提供');
    return {id:identifier(row.id,key+'.id'),polygon};
  }).sort((a,b)=>compareIds(a.id,b.id));
  expect(new Set(regions.map(row=>row.id)).size===regions.length,'regions','区域编号重复');
  return regions;
}

function positionOf(event:Event,regions:Region[]) {
  if(event.position.status!=='located' || !event.position.best) {
    return {event:event.id,state:'unresolved',members:[] as string[]};
  }
  const position=event.position.best;
  const inRegions=regions.map(zone=>({id:zone.id,status:inside(zone,position)})).filter(row=>row.status!=='outside');
  const members=inRegions.map(row=>row.id);
  const state=inRegions.length===0?'outside':inRegions.length>1?'overlap'
    :inRegions[0].status==='edge'?'boundary':'region';
  return {event:event.id,state,members};
}

export function regional(analysis:Analysis,regions:Region[]) {
  const rows=analysis.events.map(event=>positionOf(event,regions));
  const counts=regions.map(region=>{
    const matching=rows.filter(row=>row.members.includes(region.id));
    return {region:region.id,confirmed:matching.filter(row=>row.state==='region').length,
      boundary:matching.filter(row=>row.state==='boundary').length,
      overlap:matching.filter(row=>row.state==='overlap').length};
  });
  return {source:analysis.source,counts,rows,
    unresolved:rows.filter(row=>row.state==='unresolved').length,
    outside:rows.filter(row=>row.state==='outside').length};
}

function cell(value:string|number|null) {
  if(value===null) return '';
  const raw=String(value);
  return /[,\r\n"]/.test(raw) ? '"'+raw.replaceAll('"','""')+'"' : raw;
}

export function eventCsv(analysis:Analysis) {
  const output=['event,start_sample,end_sample,status,x_m,y_m,confidence_radius_m,station_count,pair_count'];
  for(const event of analysis.events) {
    const position=event.position.status==='located' ? event.position.best:null;
    const radius=position ? event.position.confidence?.radius??null:null;
    const values=[event.id,event.group.start,event.group.end,event.position.status,
      position?.x??null,position?.y??null,radius,event.group.detections.length,event.position.usedPairs];
    output.push(values.map(cell).join(','));
  }
  return output.join('\n')+'\n';
}

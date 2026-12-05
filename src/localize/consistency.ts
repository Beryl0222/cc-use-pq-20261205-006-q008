import { compareIds,expect,integer,real } from '../capture/schema.js';
import type { Event } from './events.js';
import type { Delay } from '../signal/delay.js';
import { quantile } from '../signal/spectrum.js';

interface Edge {
  first:number;
  second:number;
  value:number;
  weight:number;
  source:Delay;
}

interface Residual {
  pair:string;
  observed:number;
  expected:number;
  residual:number;
  weight:number;
}

interface Component {
  devices:string[];
  reference:string;
  offsets:Record<string,number>;
  residuals:Residual[];
  cycles:number;
  residualP90:number|null;
  converged:boolean;
}

function edgesFrom(event:Event,ids:string[]):Edge[] {
  const positions=new Map(ids.map((id,i)=>[id,i]));
  const edges:Edge[]=[];
  for(const source of event.delays) {
    const first=positions.get(source.left),second=positions.get(source.right);
    if(first===undefined || second===undefined || !source.primary || source.weight<=0) continue;
    edges.push({first,second,value:source.primary.lag,weight:source.weight,source});
  }
  return edges;
}

function components(size:number,edges:Edge[]):number[][] {
  const neighbors:number[][]=Array.from({length:size},()=>[]);
  const groups:number[][]=[];
  for(const edge of edges) {
    neighbors[edge.first].push(edge.second);
    neighbors[edge.second].push(edge.first);
  }
  const seen=new Set<number>();
  for(let i=0;i<size;i++) {
    if(seen.has(i)) continue;
    const group=[i];
    seen.add(i);
    for(let j=0;j<group.length;j++) {
      for(const next of neighbors[group[j]]) {
        if(!seen.has(next)) {
          seen.add(next);
          group.push(next);
        }
      }
    }
    groups.push(group.sort((a,b)=>a-b));
  }
  return groups;
}

function relax(group:number[],edges:Edge[],size:number,tolerance:number,maxSteps:number,omit?:Edge) {
  const potential=new Float64Array(size);
  const trace:{step:number;deviation:number}[]=[];
  const included=edges.filter(edge=>edge!==omit);
  const adjacent=group.map(index=>included.flatMap(edge=>{
    if(edge.first===index) return [{neighbor:edge.second,diff:-edge.value,weight:edge.weight}];
    if(edge.second===index) return [{neighbor:edge.first,diff:edge.value,weight:edge.weight}];
    return [];
  }));
  for(let step=0;step<maxSteps;step++) {
    let deviation=0;
    for(let i=1;i<group.length;i++) {
      const index=group[i],neighbors=adjacent[i];
      let sum=0,weight=0;
      for(const row of neighbors) {
        sum+=row.weight*(potential[row.neighbor]+row.diff);
        weight+=row.weight;
      }
      if(!weight) continue;
      const next=sum/weight;
      deviation=Math.max(deviation,Math.abs(next-potential[index]));
      potential[index]=next;
    }
    if(step===0 || (step+1)%8===0 || step===maxSteps-1 || deviation<tolerance) {
      trace.push({step:step+1,deviation});
    }
    if(deviation<tolerance) return {potential,converged:true,trace};
  }
  return {potential,converged:false,trace};
}

function describe(group:number[],ids:string[],edges:Edge[],tolerance:number,maxSteps:number):Component {
  const solved=relax(group,edges,ids.length,tolerance,maxSteps);
  const offsets=Object.fromEntries(group.map(index=>[ids[index],solved.potential[index]]));
  const residuals=edges.map(edge=>{
    const pair=edge.source.left+'/'+edge.source.right;
    const expected=solved.potential[edge.second]-solved.potential[edge.first];
    return {pair,observed:edge.value,expected,residual:edge.value-expected,weight:edge.weight};
  }).sort((a,b)=>Math.abs(b.residual)-Math.abs(a.residual) || compareIds(a.pair,b.pair));
  return {devices:group.map(index=>ids[index]),reference:ids[group[0]],offsets,residuals,
    cycles:Math.max(0,edges.length-group.length+1),converged:solved.converged,
    residualP90:residuals.length ? quantile(residuals.map(row=>Math.abs(row.residual)),.9):null};
}

function alternatePath(group:number[],edges:Edge[],held:Edge):boolean {
  const reached=new Set([held.first]);
  let changed=true;
  while(changed && reached.size<group.length) {
    changed=false;
    for(const edge of edges) {
      if(edge===held) continue;
      if(reached.has(edge.first) && !reached.has(edge.second)) {
        reached.add(edge.second);
        changed=true;
      } else if(reached.has(edge.second) && !reached.has(edge.first)) {
        reached.add(edge.first);
        changed=true;
      }
    }
  }
  return reached.has(held.second);
}

export function graphCheck(event:Event,opts:{threshold?:number;maximumIterations?:number;leavePairs?:boolean}={}) {
  const tolerance=.00001;
  const threshold=real(opts.threshold??2,'threshold',.01,64);
  const maxSteps=integer(opts.maximumIterations??400,'iterations',8,2000);
  const ids=[...new Set(event.group.detections.map(row=>row.station))].sort(compareIds);
  const edges=edgesFrom(event,ids);
  const regions=components(ids.length,edges);
  expect(!opts.leavePairs || edges.length<=48,'leavePairs','成对留出最多允许 48 条边');
  const reports:Component[]=[];
  const checks:{pair:string;available:boolean;error:number|null;observed:number;prediction:number|null}[]=[];
  for(const group of regions) {
    const members=new Set(group);
    const relevant=edges.filter(edge=>members.has(edge.first) && members.has(edge.second));
    reports.push(describe(group,ids,relevant,tolerance,maxSteps));
    if(!opts.leavePairs) continue;
    for(const edge of relevant) {
      const pair=edge.source.left+'/'+edge.source.right;
      if(!alternatePath(group,relevant,edge)) {
        checks.push({pair,available:false,error:null,observed:edge.value,prediction:null});
        continue;
      }
      const solved=relax(group,relevant,ids.length,tolerance,maxSteps,edge);
      const prediction=solved.converged ? solved.potential[edge.second]-solved.potential[edge.first]:null;
      checks.push({pair,available:prediction!==null,error:prediction===null ? null:edge.value-prediction,
        observed:edge.value,prediction});
    }
  }
  const violations=reports.flatMap(report=>report.residuals.filter(row=>Math.abs(row.residual)>threshold)
    .map(row=>row.pair));
  return {event:event.id,threshold,components:reports,checkedPairs:edges.length,violations,
    leaveChecks:checks,unknown:reports.filter(report=>report.devices.length===1).flatMap(report=>report.devices)};
}

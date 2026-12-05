import { distance, type Point, type Profile, type SearchArea, type Station } from '../capture/schema.js';
import type { Delay } from '../signal/delay.js';

export interface Vote {
  edge:Delay;
  left:Station;
  right:Station;
  indexA:number;
  indexB:number;
}

export interface Trial extends Point {
  loss:number;
  rms:number;
  maximum:number;
  mass:number;
}

export interface Bandwidth {
  covariance: [number,number,number];
  center: Point;
  radius: number;
  effectiveCells: number;
}

export interface Position {
  status:'located'|'insufficient'|'poor-geometry'|'inconsistent'|'ambiguous'|'excluded';
  reason:string;
  best:Trial|null;
  alternatives:Trial[];
  confidence:Bandwidth|null;
  usedPairs:number;
  rejectedPairs:number;
  evaluated:number;
  geometry:number;
  evidence:{left:string;right:string;observed:number;expected:number;error:number;weight:number}[];
}

type AreaPoint=Point & {allowed:boolean};

export function grid(area:SearchArea):AreaPoint[] {
  const nx=1+Math.floor((area.east-area.west)/area.step+1e-10);
  const ny=1+Math.floor((area.north-area.south)/area.step+1e-10);
  const rows:AreaPoint[]=[];
  for(let y=0;y<ny;y++) {
    for(let x=0;x<nx;x++) {
      const pos={x:area.west+x*area.step,y:area.south+y*area.step};
      rows.push({...pos,allowed:!area.closures.some(box=>pos.x>=box.west && pos.x<=box.east
        && pos.y>=box.south && pos.y<=box.north)});
    }
  }
  return rows;
}

export function huber(error:number, threshold:number):number {
  const abs=Math.abs(error);
  return abs<=threshold ? .5*abs*abs:threshold*(abs-.5*threshold);
}

function population(mics:Station[]):number {
  if(mics.length<3) return 0;
  const count=mics.length;
  const meanX=mics.reduce((acc,row)=>acc+row.x,0)/count;
  const meanY=mics.reduce((acc,row)=>acc+row.y,0)/count;
  let xx=0,xy=0,yy=0;
  for(const mic of mics) {
    const x=mic.x-meanX, y=mic.y-meanY;
    xx+=x*x;
    xy+=x*y;
    yy+=y*y;
  }
  const total=xx+yy;
  return total ? Math.max(0,Math.min(1,4*(xx*yy-xy*xy)/(total*total))):0;
}

function supportingVotes(edges:Delay[],stations:readonly Station[]) {
  const lookup=new Map(stations.map((station,index)=>[station.id,{station,index}]));
  const votes:Vote[]=[];
  const used=new Set<number>();
  for(const edge of edges) {
    if(!edge.primary || edge.weight<=0) continue;
    const left=lookup.get(edge.left),right=lookup.get(edge.right);
    if(!left || !right || left.index===right.index) continue;
    used.add(left.index);
    used.add(right.index);
    votes.push({edge,left:left.station,right:right.station,indexA:left.index,indexB:right.index});
  }
  return {votes,geometry:population([...used].map(i=>stations[i]))};
}

function trial(position:Point,transfers:Float64Array,votes:Vote[],cutoff:number):Trial {
  let loss=0,squares=0,weight=0,maximum=0,mass=0;
  for(const vote of votes) {
    const expected=transfers[vote.indexB]-transfers[vote.indexA];
    const error=vote.edge.primary!.lag-expected;
    const strength=vote.edge.weight;
    loss+=strength*huber(error,cutoff);
    squares+=strength*error*error;
    maximum=Math.max(maximum,Math.abs(error));
    weight+=strength;
    if(Math.abs(error)<=cutoff) mass+=strength;
  }
  return {...position,loss:loss/weight,rms:Math.sqrt(squares/weight),maximum,mass:mass/weight};
}

function trialOrder(a:Trial,b:Trial):number {
  return a.loss-b.loss || a.rms-b.rms || a.x-b.x || a.y-b.y;
}

function bandwidth(options:Trial[],best:Trial,tolerance:number,step:number):Bandwidth {
  const width=Math.max(.05,tolerance);
  let weight=0,mx=0,my=0,squaredWeight=0;
  for(const opt of options) {
    const mass=Math.exp(-(opt.loss-best.loss)/width);
    weight+=mass;
    squaredWeight+=mass*mass;
    mx+=mass*opt.x;
    my+=mass*opt.y;
  }
  const center={x:mx/weight,y:my/weight};
  let xx=0,xy=0,yy=0,radius=0;
  for(const opt of options) {
    const mass=Math.exp(-(opt.loss-best.loss)/width);
    xx+=mass*(opt.x-center.x)**2;
    xy+=mass*(opt.x-center.x)*(opt.y-center.y);
    yy+=mass*(opt.y-center.y)**2;
    radius=Math.max(radius,distance(opt,best));
  }
  const discretization=step*step/12;
  return {center,covariance:[xx/weight+discretization,xy/weight,yy/weight+discretization],
    radius:radius+step/Math.sqrt(2),effectiveCells:weight*weight/squaredWeight};
}

export class Search {
  readonly points:AreaPoint[];
  private readonly transfers:Float64Array[];
  constructor(readonly stations: readonly Station[],readonly rate:number,readonly profile:Profile) {
    this.points=grid(profile.search);
    const factor=rate/profile.speed;
    this.transfers=this.points.map(p=>Float64Array.from(stations,s=>distance(p,s)*factor));
  }

  solve(edges:Delay[]):Position {
    const {votes,geometry}=supportingVotes(edges,this.stations);
    const metadata={usedPairs:votes.length,rejectedPairs:edges.length-votes.length,geometry};
    const empty={...metadata,best:null,alternatives:[],confidence:null,evaluated:0,evidence:[]};
    if(votes.length<this.profile.minimumPairs) {
      return {...empty,status:'insufficient',reason:'可使用的成对时差不足'};
    }
    if(geometry<.015) {
      return {...empty,status:'poor-geometry',reason:'有效设备布局无法分辨平面位置'};
    }
    const cutoff=this.profile.maximumResidual;
    const trials=this.points.map((p,i)=>trial({x:p.x,y:p.y},this.transfers[i],votes,cutoff));
    const options=trials.filter((_,i)=>this.points[i].allowed).sort(trialOrder);
    const outcome={...empty,evaluated:trials.length};
    const best=options[0];
    if(!best) return {...outcome,status:'excluded',reason:'搜索区全部在禁用范围'};
    const dominant=trials.reduce((a,b)=>trialOrder(a,b)<=0?a:b);
    const factor=this.rate/this.profile.speed;
    const evidence=votes.map(v=>{
      const expected=(distance(best,v.right)-distance(best,v.left))*factor;
      return {left:v.left.id,right:v.right.id,observed:v.edge.primary!.lag,expected,
        error:v.edge.primary!.lag-expected,weight:v.edge.weight};
    });
    const shared={...outcome,best,evidence};
    if(dominant.loss+this.profile.ambiguityLoss<best.loss) {
      return {...shared,status:'excluded',reason:'更相容的解落在禁用区域',alternatives:[dominant]};
    }
    if(best.rms>cutoff || best.mass<.68) {
      return {...shared,status:'inconsistent',reason:'时差残差超过复核上限'};
    }
    const comparable=options.filter(row=>row.loss<=best.loss+this.profile.ambiguityLoss);
    const nearby=comparable.filter(row=>distance(best,row)<this.profile.separation);
    const far=comparable.filter(row=>distance(best,row)>=this.profile.separation);
    const alternatives:Trial[]=[];
    for(const point of far) {
      if(alternatives.every(other=>distance(other,point)>=this.profile.separation)) {
        alternatives.push(point);
        if(alternatives.length===4) break;
      }
    }
    const confidence=bandwidth(nearby,best,this.profile.ambiguityLoss,this.profile.search.step);
    if(alternatives.length) {
      return {...shared,status:'ambiguous',reason:'不同片区存在相近的残差',alternatives,confidence};
    }
    return {...shared,status:'located',reason:'成对时差及可辨性满足复核要求',confidence};
  }

  expected(point:Point, left:string,right:string):number {
    const a=this.stations.find(s=>s.id===left);
    const b=this.stations.find(s=>s.id===right);
    if(!a || !b || a===b) throw new RangeError('设备对不存在');
    return (distance(point,b)-distance(point,a))*this.rate/this.profile.speed;
  }

  inspect(point:Point,edges:Delay[]) {
    const {votes,geometry}=supportingVotes(edges,this.stations);
    const transfers=Float64Array.from(this.stations,s=>distance(point,s)*this.rate/this.profile.speed);
    if(!votes.length) return {geometry,votes:0,estimate:null,allowed:false};
    const s=this.profile.search;
    const allowed=point.x>=s.west && point.x<=s.east && point.y>=s.south && point.y<=s.north
      && !s.closures.some(box=>point.x>=box.west && point.x<=box.east && point.y>=box.south && point.y<=box.north);
    return {geometry,votes:votes.length,estimate:trial(point,transfers,votes,this.profile.maximumResidual),allowed};
  }
}

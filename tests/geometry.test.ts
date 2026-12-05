import assert from 'node:assert/strict';
import { test } from 'node:test';
import { distance } from '../src/capture/schema.js';
import { Search,grid,huber } from '../src/localize/geometry.js';
import { evaluate,locateEvidence,episodeList,summary } from '../src/localize/events.js';
import { groupDelays,loops } from '../src/localize/association.js';
import { graphCheck } from '../src/localize/consistency.js';
import { dropout,pairAudit } from '../src/survey/sensitivity.js';
import { qualification } from '../src/survey/quality.js';
import { type Delay } from '../src/signal/delay.js';
import { field,chirps,mics,profileInput } from './fixture.js';

function graph(search:Search,point:{x:number;y:number}) {
  const ids=search.stations.map(station=>station.id);
  const rows:Delay[]=[];
  for(let a=0;a<ids.length;a++) {
    for(let b=a+1;b<ids.length;b++) {
      rows.push({left:ids[a],right:ids[b],status:'measured',maximumLag:700,
        primary:{lag:search.expected(point,ids[a],ids[b]),score:1,coverage:1},
        alternatives:[],weight:1,ambiguity:0,window:{start:500,length:1200}});
    }
  }
  return rows;
}

test('几何反演还原成对延迟，闭环和相同解的方差有独立证据',()=>{
  const {timeline,profile}=field();
  const search=new Search(timeline.capture.stations,timeline.capture.rate,profile);
  const location={x:8,y:11};
  const delays=graph(search,location);
  const result=search.solve(delays);
  assert.equal(result.status,'located');
  assert.equal(result.usedPairs,6);
  assert.equal(result.evaluated,29*27);
  assert.equal(result.best?.x,location.x);
  assert.equal(result.best?.y,location.y);
  assert.ok(result.best!.rms<1e-10);
  assert.ok(result.confidence!.radius>0);
  assert.equal(result.alternatives.length,0);
  assert.ok(search.inspect(location,delays).estimate!.loss<1e-15);
  assert.equal(search.inspect({x:-3,y:2},delays).allowed,false);
  assert.ok(loops(delays).every(triangle=>Math.abs(triangle.residual)<1e-10));
  assert.throws(()=>search.expected(location,'ridge','ridge'),/设备对不存在/);
  assert.equal(huber(3,2),4);
  assert.equal(huber(-.5,2),.125);
});

test('撤去设备、激烈冲突与只能使用禁区有不同状态',()=>{
  const {timeline,profile}=field();
  const search=new Search(timeline.capture.stations,timeline.capture.rate,profile);
  const target={x:8,y:11};
  const delays=graph(search,target);
  assert.equal(search.solve(delays.slice(0,2)).status,'insufficient');
  const wrong=delays.map((row,index)=>({...row,primary:{...row.primary!,lag:row.primary!.lag+(index%2?45:-40)}}));
  const invalid=search.solve(wrong);
  assert.equal(invalid.status,'inconsistent');
  assert.ok(invalid.best!.rms>3.5);
  assert.ok(loops(wrong).some(triangle=>triangle.combinedWeight===1 && Math.abs(triangle.residual)>30));
  const closed={...profile,search:{...profile.search,closures:[{west:4,east:13,south:7,north:16}]}};
  const review=new Search(timeline.capture.stations,timeline.capture.rate,closed).solve(delays);
  assert.equal(review.status,'excluded');
  assert.equal(review.alternatives[0].x,target.x);
  assert.equal(review.alternatives[0].y,target.y);
  const allClosed={...profile.search,closures:[{west:0,east:28,south:0,north:26}]};
  assert.ok(grid(allClosed).every(row=>!row.allowed));
  assert.equal(new Search(timeline.capture.stations,timeline.capture.rate,{...profile,search:allClosed})
    .solve(delays).best,null);
});

test('共线设备不会凭偏低的时差残差给出可靠位置',()=>{
  const {timeline,profile}=field({mics:mics.map(mic=>({...mic,y:0,x:mic.x+(mic.y===0 ? 0:12)}))});
  const search=new Search(timeline.capture.stations,timeline.capture.rate,profile);
  const report=search.solve(graph(search,{x:8,y:11}));
  assert.equal(report.geometry,0);
  assert.equal(report.status,'poor-geometry');
  assert.equal(report.best,null);
  assert.equal(report.evaluated,0);
});

test('多时段合成采集由真实算子定位，每个时段能回查设备及相对时差',()=>{
  const {timeline,profile}=field();
  const report=evaluate(timeline,profile);
  const totals=summary(report);
  assert.equal(totals.counts.located,3);
  assert.equal(totals.episodes,3);
  assert.equal(report.events.length,3);
  assert.equal(totals.coverage,1);
  for(let i=0;i<report.events.length;i++) {
    const one=report.events[i];
    assert.equal(one.group.detections.length,4);
    assert.equal(one.position.usedPairs,6);
    assert.ok(distance(one.position.best!,chirps[i].position)<=2);
    assert.ok(one.position.best!.rms<=3.5);
    const evidence=locateEvidence(report,one.id)!;
    assert.equal(evidence.pairStats.measured,6);
    assert.equal(evidence.episode,report.episodes[i].id);
    assert.equal(evidence.source,timeline.signature);
    assert.equal(evidence.position.status,'located');
    assert.equal(evidence.channels.length,4);
  }
  assert.equal(locateEvidence(report,'nonexistent'),null);
});

test('失去双站后时段保留为待核，其他时段与旧报告一致',()=>{
  const baseline=field();
  const damaged=field({gaps:[{station:'pine',from:470,to:1650},{station:'brook',from:470,to:1650}]});
  const full=evaluate(baseline.timeline,baseline.profile);
  const partial=evaluate(damaged.timeline,damaged.profile);
  assert.equal(partial.events.length,full.events.length);
  assert.equal(partial.events[0].position.status,'insufficient');
  assert.equal(partial.events[0].group.detections.length,2);
  assert.equal(partial.events[0].position.best,null);
  assert.equal(partial.episodes[0].state,'needs-review');
  assert.ok(partial.events.slice(1).every(event=>event.position.status==='located'));
  assert.notEqual(partial.source,full.source);
  assert.ok(summary(partial).coverage<1);
});

test('固定组移除一站后仍可追踪时差，移除两站跨过资格上限',()=>{
  const {timeline,profile}=field();
  const report=evaluate(timeline,profile);
  const first=report.events[0];
  const known=pairAudit(timeline,report,first.id);
  assert.equal(known.identical,true);
  assert.equal(known.readings.length,6);
  assert.ok(known.readings.every(item=>item.archived===item.captured));
  const result=dropout(timeline,report,first.id,profile,2);
  assert.equal(result.outcomes.length,10);
  assert.equal(result.outcomes.filter(row=>row.status==='insufficient').length,6);
  for(const row of result.outcomes.filter(row=>row.missing.length===1)) {
    assert.equal(row.pairs,3);
    assert.ok(row.disagreements.length>=3);
  }
  assert.throws(()=>dropout(field({mute:['brook']}).timeline,report,first.id,profile,1),/不匹配/);
  assert.equal(groupDelays(timeline,first.group,profile).length,6);
});

test('相对时钟图能复原连通关系，单条桥没有独立残差核对',()=>{
  const {timeline,profile}=field();
  const report=evaluate(timeline,profile);
  const event=report.events[0];
  const complete=graphCheck(event,{leavePairs:true});
  assert.equal(complete.checkedPairs,6);
  assert.equal(complete.components.length,1);
  assert.equal(complete.components[0].cycles,3);
  assert.equal(complete.components[0].converged,true);
  assert.equal(complete.unknown.length,0);
  assert.equal(complete.leaveChecks.length,6);
  assert.ok(complete.leaveChecks.every(row=>row.available));
  const single={...event,delays:event.delays.filter(row=>row.left==='brook')};
  const result=graphCheck(single,{leavePairs:true});
  assert.equal(result.components.length,1);
  assert.equal(result.components[0].cycles,0);
  assert.ok(result.leaveChecks.every(row=>!row.available && row.prediction===null));
  const split=graphCheck({...single,delays:single.delays.slice(0,1)},{leavePairs:true});
  assert.equal(split.components.length,3);
  assert.equal(split.unknown.length,2);
});

test('相近时段错开片区则不合并，失去定位仍有候选支撑说明',()=>{
  const {timeline,profile}=field();
  const report=evaluate(timeline,profile);
  const first=report.events[0];
  const other={...first,id:'other',group:{...first.group,start:first.group.end+5,end:first.group.end+55},
    position:{...first.position,best:{...first.position.best!,x:27,y:25}}};
  assert.equal(episodeList([first,other],{...profile,separation:7}).length,2);
  const combined=episodeList([first,{...other,position:{...other.position,status:'insufficient'}}],
    {...profile,episodeGap:50});
  assert.equal(combined.length,1);
  assert.equal(combined[0].state,'needs-review');
  assert.deepEqual(combined[0].events,[first.id,'other']);
  assert.equal(combined[0].openEvents,1);
  assert.ok(combined[0].center);
});

test('设备资格区分实测占比不足与充足但没有候选',()=>{
  const {timeline,profile}=field({mute:['fern'],gaps:[{station:'pine',from:0,to:4900}]});
  const report=evaluate(timeline,{...profileInput(),...profile});
  const result=qualification(timeline,report,.72);
  const pine=result.records.find(row=>row.station==='pine')!;
  const fern=result.records.find(row=>row.station==='fern')!;
  assert.ok(pine.flags.includes('limited-samples'));
  assert.equal(fern.sampleCoverage,1);
  assert.ok(fern.flags.includes('no-candidate'));
  assert.equal(fern.locatedPairs,0);
  assert.ok(result.qualifying.includes('brook'));
  assert.equal(result.source,report.source);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync,readFileSync,rmSync,symlinkSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { evaluate } from '../src/localize/events.js';
import { calibrate,calibrationOptions,readBeacons,beaconLocalization } from '../src/survey/calibration.js';
import { compareSoundSpeed,speedOptions } from '../src/survey/propagation.js';
import { compareProfiles,readLabels,review } from '../src/survey/review.js';
import { contrast } from '../src/survey/contrasts.js';
import { Archive } from '../src/output/reports.js';
import { eventCsv,inside,readRegions,regional } from '../src/output/tables.js';
import { pairAudit } from '../src/survey/sensitivity.js';
import { field,labels,references,regions } from './fixture.js';

test('时钟校准用独立参考复查，偏移方向和已登记时钟相容',()=>{
  const {timeline,profile}=field({offset:{pine:4,ridge:-3}});
  const markers=readBeacons(references(),timeline);
  const fit=calibrate(timeline,profile,markers,calibrationOptions({reference:'brook'},timeline));
  const pine=fit.devices.find(device=>device.station==='pine')!;
  const ridge=fit.devices.find(device=>device.station==='ridge')!;
  assert.equal(fit.devices.find(device=>device.station==='brook')?.reason,'reference');
  assert.equal(pine.reason,'accepted');
  assert.equal(ridge.reason,'accepted');
  assert.ok(Math.abs(pine.correction!-4)<=1);
  assert.ok(Math.abs(ridge.correction!+3)<=1);
  assert.equal(pine.chosenOffset,pine.previousOffset+pine.correction!);
  assert.ok(pine.after!.rms!<pine.before.rms!);
  assert.equal(pine.train.used,2);
  assert.equal(pine.after?.used,1);
  assert.equal(fit.source,timeline.signature);
});

test('独立核查缺测时不给设备修改偏移，超界请求保持原值',()=>{
  const {timeline,profile}=field({offset:{pine:6},gaps:[{station:'pine',from:6180,to:7386}]});
  const markers=readBeacons(references(),timeline);
  const options=calibrationOptions({reference:'brook',maxOffset:12},timeline);
  const item=calibrate(timeline,profile,markers,options).devices.find(device=>device.station==='pine')!;
  assert.equal(item.reason,'not-enough-check');
  assert.equal(item.chosenOffset,item.previousOffset);
  assert.equal(item.before.used,0);
  const tight=calibrate(timeline,profile,markers,{...options,maxOffset:2}).devices.find(device=>device.station==='pine')!;
  assert.equal(tight.reason,'out-of-range');
  assert.ok(Math.abs(tight.correction!)>2);
  const marker=[...references(),{...references()[0],id:'collision'}];
  assert.throws(()=>readBeacons(marker,timeline),/时间范围不能重合/);
});

test('实测参考位置支持声速偏差检查，训练不足时不许给出选型',()=>{
  const {timeline,profile}=field({sourceSpeed:353});
  const markers=readBeacons(references(),timeline);
  const base=speedOptions({minimum:330,maximum:365,step:1});
  const report=compareSoundSpeed(timeline,profile,markers,base);
  assert.equal(report.reason,'verified');
  assert.ok(Math.abs(report.selectedSpeed!-353)<=3);
  assert.ok(report.held.rms!<report.baseline.check.rms!);
  assert.equal(report.bestFit.fit.references,2);
  assert.equal(report.held.references,1);
  const rejected=compareSoundSpeed(timeline,profile,markers,{...base,minimumReferences:3});
  assert.equal(rejected.selectedSpeed,null);
  assert.equal(rejected.reason,'fitting-support');
  const errors=beaconLocalization(timeline,{...profile,speed:353},markers);
  assert.equal(errors.cases.length,1);
  assert.equal(errors.located,1);
  assert.ok(errors.cases[0].error!<=2);
});

test('标注匹配把漏检和错误方位分开，覆盖不足的配置不能靠少测获胜',()=>{
  const {timeline,profile}=field();
  const known=readLabels(labels(),timeline.capture.length);
  const analysis=evaluate(timeline,profile);
  const assessed=review(analysis,known);
  assert.equal(assessed.labels,3);
  assert.equal(assessed.matched,3);
  assert.equal(assessed.correct,3);
  assert.equal(assessed.missing,0);
  assert.deepEqual(assessed.falseAlarms,[]);
  const shifted=known.map((row,i)=>i===0?{...row,position:{x:27,y:26}}:row);
  assert.equal(review(analysis,shifted,{distance:4}).matches[0].state,'position-miss');
  const search=compareProfiles(timeline,[{id:'sensitive',profile},{id:'strict',profile:{...profile,absoluteFloor:.9}}],known);
  assert.equal(search.selected,'sensitive');
  assert.equal(search.scores[0].result.correct,3);
  assert.equal(search.scores[1].result.missing,3);
  assert.deepEqual(search.commonPositionLabels,[]);
  assert.throws(()=>readLabels([...known,{...known[0],id:'overlap'}],timeline.capture.length),/必须互不重叠/);
});

test('审计归档可重开、重复保存具有幂等性、篡改后保留诊断',t=>{
  const directory=mkdtempSync(join(tmpdir(),'forest-reports-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const archive=new Archive(directory);
  const {timeline,profile}=field();
  const report=evaluate(timeline,profile);
  const first=archive.put('baseline',report);
  assert.deepEqual(archive.put('baseline',report),first);
  const read=archive.get('baseline');
  assert.equal(read.content.source,timeline.signature);
  assert.deepEqual(read.content.events[0].position,report.events[0].position);
  assert.equal(pairAudit(timeline,read.content,read.content.events[0].id).identical,true);
  const other=evaluate(timeline,{...profile,maximumResidual:1.5});
  assert.throws(()=>archive.put('baseline',other),/同一标识已有不同内容/);
  archive.put('calibrated',other);
  const compar=archive.compare('baseline','calibrated');
  assert.equal(compar.source,report.source);
  assert.equal(archive.list().filter(row=>row.state==='verified').length,2);
  const object=join(directory,'objects',first.hash+'.json');
  writeFileSync(object,readFileSync(object,'utf8')+' ');
  assert.throws(()=>archive.get('baseline'),/摘要不一致/);
  assert.equal(archive.list().find(row=>row.key==='baseline')?.state,'damaged');
  assert.equal(archive.get('calibrated').content.source,report.source);
  assert.throws(()=>archive.get('../../outside'),/标识/);
});

test('索引读取拒绝链接，不把无关文件当成证据',t=>{
  const directory=mkdtempSync(join(tmpdir(),'forest-index-'));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const archive=new Archive(directory);
  const {timeline,profile}=field();
  archive.put('good',evaluate(timeline,profile));
  const root=join(directory,'names');
  symlinkSync(join(root,'good.json'),join(root,'shortcut.json'));
  assert.throws(()=>archive.get('shortcut'),/普通文件/);
  assert.deepEqual(archive.list().map(row=>row.key),['good']);
});

test('报告对照可定位同一候选、两份采集不能互相冒充',()=>{
  const {timeline,profile}=field();
  const one=evaluate(timeline,profile);
  const two=evaluate(timeline,{...profile,hop:96});
  const results=contrast(one,two);
  assert.equal(results.source,one.source);
  assert.equal(results.pairs.length,3);
  assert.ok(results.pairs.every(row=>row.overlap>=.22));
  assert.ok(results.pairs.every(row=>row.commonPairs.length===6));
  assert.deepEqual(results.missing,[]);
  assert.deepEqual(results.extra,[]);
  const damaged=field({mute:['brook']});
  assert.throws(()=>contrast(one,evaluate(damaged.timeline,damaged.profile)),/同一采集/);
});

test('地理汇总保留边界和未知身份，CSV 不为待核事件写坐标',()=>{
  const {timeline,profile}=field({gaps:[{station:'pine',from:0,to:1750},{station:'brook',from:0,to:1750}]});
  const report=evaluate(timeline,profile);
  const areas=readRegions(regions());
  assert.equal(inside(areas[0],{x:14,y:13}),'edge');
  assert.equal(inside(areas[0],{x:15,y:13}),'inside');
  assert.equal(inside(areas[0],{x:12,y:13}),'outside');
  const result=regional(report,areas);
  assert.equal(result.unresolved,1);
  assert.equal(result.counts.reduce((sum,zone)=>sum+zone.confirmed,0),2);
  const rows=eventCsv(report).trim().split('\n');
  assert.equal(rows.length,4);
  const unresolved=rows[1].split(',');
  assert.equal(unresolved[3],'insufficient');
  assert.deepEqual(unresolved.slice(4,7),['','','']);
  assert.throws(()=>readRegions([{id:'line',polygon:[{x:0,y:0},{x:1,y:1},{x:2,y:2}]}]),/面积必须非零/);
});

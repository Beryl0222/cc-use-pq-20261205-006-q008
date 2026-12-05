import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { saveInputs } from './fixture.js';

const executable=fileURLToPath(new URL('../src/cli.js',import.meta.url));
const directory=mkdtempSync(join(tmpdir(),'forest-acceptance-'));
function call(command:string,...args:string[]) {
  const ran=spawnSync(process.execPath,[executable,command,...args],{encoding:'utf8',timeout:25000,
    maxBuffer:4*1024*1024});
  assert.equal(ran.status,0,ran.stderr || String(ran.error));
  return JSON.parse(ran.stdout);
}

try {
  const inputs=saveInputs(directory);
  const data=['--data',join(directory,'capture.json')];
  const profile=['--profile',join(directory,'profile.json')];
  const archive=['--archive',join(directory,'archive')];
  const report=call('analyze',...data,...profile,'--full');
  assert.equal(report.events.length,3);
  assert.ok(report.events.every((event:{position:{status:string}})=>event.position.status==='located'));
  assert.equal(report.episodes.length,3);
  const event=report.events[0].id;
  const estimate=report.events[0].position.best;
  const inspect=call('event',...data,...profile,'--event',event);
  assert.equal(inspect.pairStats.measured,6);
  assert.ok(inspect.loops.length>=3);
  const graph=call('check-graph',...data,...profile,'--event',event,'--leave');
  assert.equal(graph.leaveChecks.length,6);
  assert.ok(graph.leaveChecks.every((row:{available:boolean})=>row.available));
  const explanation=call('explain',...data,...profile,'--event',event,'--x',String(estimate.x),'--y',String(estimate.y));
  assert.ok(Math.abs(explanation.comparison.estimate.loss-estimate.loss)<1e-10);
  const calibrated=call('calibrate',...data,...profile,'--beacons',join(directory,'beacons.json'),'--reference','brook');
  assert.equal(calibrated.source,report.source);
  assert.equal(calibrated.devices.length,4);
  const comparison=call('compare',...data,'--profiles',join(directory,'profiles.json'),
    '--labels',join(directory,'labels.json'));
  assert.equal(comparison.selected,'full');
  const archived=call('save',...data,...profile,...archive,'--key','full');
  const restored=call('read',...archive,'--key','full');
  assert.equal(archived.entry.hash,restored.entry.hash);
  const replay=call('check-pairs',...data,...archive,'--key','full','--event',event);
  assert.equal(replay.identical,true);
  const labels=call('regions',...archive,'--key','full','--regions',join(directory,'regions.json'));
  assert.equal(labels.counts.reduce((sum:number,row:{confirmed:number})=>sum+row.confirmed,0),3);
  const mute=inputs.capture.blocks.find(block=>block.station==='pine')!;
  mute.pcm.splice(600,400,...new Array<null>(400).fill(null));
  const path=join(directory,'with-gap.json');
  writeFileSync(path,JSON.stringify(inputs.capture));
  const coverage=call('coverage','--data',path,'--quorum','4','--length','256');
  assert.equal(coverage.uncovered,400);
  const mismatch=spawnSync(process.execPath,[executable,'check-pairs','--data',path,...archive,'--key','full',
    '--event',event],{encoding:'utf8'});
  assert.equal(mismatch.status,1);
  assert.match(mismatch.stderr,/不匹配/);
  const conflict={station:mute.station,start:mute.start+23,pcm:[mute.pcm[23]===0?1:0]};
  inputs.capture.blocks.push(conflict);
  writeFileSync(path,JSON.stringify(inputs.capture));
  const rejected=spawnSync(process.execPath,[executable,'inspect','--data',path],{encoding:'utf8'});
  assert.equal(rejected.status,1);
  assert.match(rejected.stderr,/收到冲突数据/);
  console.log(JSON.stringify({定位候选:report.events.length,晨鸣段:report.episodes.length,
    成对证据:inspect.pairStats.measured,已核验报告:restored.entry.hash,
    共同缺测采样:coverage.uncovered,旧报告拒绝错版:true,冲突采样拒绝:true},null,2));
} finally {
  rmSync(directory,{recursive:true,force:true});
}

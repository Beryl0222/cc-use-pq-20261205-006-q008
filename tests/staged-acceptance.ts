import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildStagedWorld } from './staged-fixture.js';

/**
 * 端到端增量值班台验收：真实 CLI 逐批接收两组设备交错上传，
 * 依次核对中间初判、跨块桥接合并、错开声明下的冻结门、合规晚到、
 * 违反原冻结声明的补报与独立复核，最后与完整材料一次性运行同口径对照。
 */
const executable = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const directory = mkdtempSync(join(tmpdir(), 'forest-staged-'));

function call(command: string, ...args: string[]) {
  const ran = spawnSync(process.execPath, [executable, command, ...args], {
    encoding: 'utf8', timeout: 40000, maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(ran.status, 0, `${command} 失败：${ran.stderr || String(ran.error)}`);
  return JSON.parse(ran.stdout) as any;
}
function writeJson(name: string, value: unknown) {
  writeFileSync(join(directory, name), JSON.stringify(value));
}
const updateFile = (index: number) => join(directory, `u${String(index).padStart(2, '0')}.json`);

try {
  const world = buildStagedWorld();
  const expected = world.expected;
  writeJson('study.json', world.studyJson);
  writeJson('profile.json', world.profileJson);
  world.updates.forEach((update, i) => writeJson(`u${String(i + 1).padStart(2, '0')}.json`, update));
  writeJson('full-capture.json', world.fullCaptureJson);

  const desk = join(directory, 'desk');
  const deskArg = ['--desk', desk];
  const studyArg = ['--study', join(directory, 'study.json')];
  const profileArg = ['--profile', join(directory, 'profile.json')];
  const dataArg = ['--data', join(directory, 'full-capture.json')];

  const init = call('staged-init', ...deskArg, ...studyArg, ...profileArg);
  assert.equal(init.stations.length, 4);

  const candidate = (verdict: any, id: string) =>
    verdict.candidates.find((row: any) => row.id === id);

  // ---- 第一块轮次（两组设备交错）后的中间初判 ----
  let middle: any;
  for (let i = 1; i <= 4; i++) {
    const verdict = call('staged-step', ...deskArg, '--update', updateFile(i));
    if (i === 4) middle = verdict;
  }
  const midC1 = candidate(middle, expected.candidates.c1);
  const midC2 = candidate(middle, expected.candidates.c2);
  assert.equal(midC1.eventIds[0], expected.c1Event);
  assert.equal(midC1.state, 'preliminary');
  assert.deepEqual([midC1.position.x, midC1.position.y], [expected.c1Position.x, expected.c1Position.y]);
  assert.equal(midC2.eventIds[0], expected.c2TailEvent);
  assert.equal(midC2.state, 'pending-review');
  assert.equal(middle.summary.counts.located, 1);
  assert.equal(middle.summary.counts.insufficient, 1);

  // ---- 第二块交错到达：尾段与下一块强峰桥接合并 ----
  let bridge: any;
  for (let i = 5; i <= 8; i++) {
    const verdict = call('staged-step', ...deskArg, '--update', updateFile(i));
    if (i === 8) bridge = verdict;
  }
  const shownC2 = call('staged-show', ...deskArg, '--candidate', expected.candidates.c2);
  assert.deepEqual(shownC2.candidate.eventIds, [expected.c2TailEvent, expected.c2PeakEvent]);
  assert.equal(shownC2.candidate.state, 'bridge-linked');
  assert.deepEqual(shownC2.candidate.links, ['lnk-01']);
  assert.equal(call('staged-show', ...deskArg, '--candidate', expected.candidates.absorbed).candidate.state, 'merged');

  // ---- 各站声明错开推进：冻结门逐级阻挡，齐备后冻结 ----
  const freezeBlocked = (index: number, pattern: RegExp) => {
    call('staged-step', ...deskArg, '--update', updateFile(index));
    const attempt = call('staged-freeze', ...deskArg, '--candidate', expected.candidates.c1);
    assert.equal(attempt.ok, false, `u${index} 后不应可冻结`);
    assert.match(attempt.decision.blockers.join('；'), pattern);
  };
  freezeBlocked(9, /maple/);            // 仅 alder 声明
  freezeBlocked(10, /willow|oak/);      // alder+maple
  freezeBlocked(11, /oak/);             // 再加 willow，缺 oak
  call('staged-step', ...deskArg, '--update', updateFile(12));
  const freezeC1 = call('staged-freeze', ...deskArg, '--candidate', expected.candidates.c1);
  const freezeC2 = call('staged-freeze', ...deskArg, '--candidate', expected.candidates.c2);
  assert.equal(freezeC1.ok, true);
  assert.equal(freezeC2.ok, true);
  assert.equal(freezeC1.record.id, 'frz-cand-01');
  assert.equal(freezeC2.record.id, 'frz-cand-02');
  assert.equal(freezeC2.record.events.length, 2);
  assert.equal(freezeC2.record.declarations.length, 4);
  for (const [station, decl] of Object.entries(expected.declarations)) {
    const check = freezeC2.record.decision.checks.find((row: any) => row.station === station);
    assert.equal(check.declarationId, decl.id);
    assert.equal(check.declaredPublicThrough, decl.publicThrough);
    assert.equal(check.covered, true);
  }

  // 冻结结论可查当时各站承诺与支撑记录。
  const trace = call('staged-show', ...deskArg, '--candidate', expected.candidates.c2);
  assert.equal(trace.freeze.recordHash, freezeC2.record.recordHash);
  assert.equal(Object.keys(trace.freeze.stationFingerprints).length, 4);
  assert.equal(trace.freeze.blocks.length, 8);
  const frozenArtifact = JSON.parse(readFileSync(join(desk, 'frozen', 'frz-cand-02.json'), 'utf8'));
  assert.equal(frozenArtifact.record.recordHash, freezeC2.record.recordHash);

  // ---- 合规晚到：超出 willow 最新声明边界，只登记新待核候选，不产生异常 ----
  const lateVerdict = call('staged-step', ...deskArg, '--update', updateFile(13));
  assert.equal(lateVerdict.anomalies.length, 0);
  const lateShown = call('staged-show', ...deskArg, '--candidate', expected.candidates.late);
  assert.equal(lateShown.candidate.eventIds[0], expected.lateEvent);
  assert.equal(lateShown.anomalies.length, 0);

  // ---- 违反原冻结声明的补报：异常 + 关联 + 独立复核，冻结记录不变 ----
  const hashAfterFreeze = freezeC2.record.recordHash;
  const suppVerdict = call('staged-step', ...deskArg, '--update', updateFile(14));
  assert.equal(suppVerdict.anomalies.length, 1);
  const anomaly = suppVerdict.anomalies[0];
  assert.equal(anomaly.id, 'anm-1');
  assert.equal(anomaly.station, 'maple');
  assert.deepEqual(anomaly.range, { start: 6100, end: 7200 });
  const relationIds = anomaly.associations.map((link: any) => `${link.type}:${link.id}`);
  assert.ok(relationIds.includes('declaration:decl-maple-1'));
  assert.ok(relationIds.includes('freeze:frz-cand-01'));
  assert.ok(relationIds.includes('freeze:frz-cand-02'));
  assert.ok(relationIds.includes(`candidate:${expected.candidates.hidden}`));
  assert.ok(relationIds.includes('review:rev-1'));
  assert.equal(suppVerdict.reviews[0].status, 'open');

  const review = call('staged-review-run', ...deskArg, '--review', 'rev-1');
  assert.equal(review.review.status, 'reviewed');
  assert.match(review.review.conclusion, /保持不变/);
  assert.ok(review.findings.filter((f: any) => f.kind === 'freeze-replay').every((f: any) => f.ok));
  assert.ok(review.findings.some((f: any) => f.kind === 'integrity' && f.ok));
  const traceAfter = call('staged-show', ...deskArg, '--candidate', expected.candidates.c2);
  assert.equal(traceAfter.freeze.recordHash, hashAfterFreeze);
  const ledger = call('staged-ledger', ...deskArg);
  assert.equal(ledger.chainValid, true);
  assert.equal(ledger.counts.anomalies, 1);
  assert.equal(ledger.counts.reviews, 1);

  // ---- 同口径对照：值班台谱系 vs 完整材料一次性 analyze ----
  const comparison = call('staged-compare', ...deskArg, ...dataArg, ...profileArg);
  assert.equal(comparison.unmatchedOneShotEvents.length, 0);
  const rows = Object.fromEntries(comparison.rows.map((row: any) => [row.candidateId, row]));
  assert.equal(rows[expected.candidates.c1].agrees, true);
  assert.equal(rows[expected.candidates.c2].agrees, true);
  assert.equal(rows[expected.candidates.c2].mergeMatchesEpisode, true);
  assert.equal(rows[expected.candidates.late].eventRows[0].eventId, expected.lateEvent);
  assert.equal(rows[expected.candidates.hidden].eventRows[0].eventId, expected.hiddenEvent);
  assert.equal(comparison.summary.frozen, 2);

  const oneShot = call('analyze', ...dataArg, ...profileArg, '--full');
  assert.equal(oneShot.events.length, 5);
  assert.equal(oneShot.episodes.length, 4);
  const oneShotC1 = oneShot.events.find((e: any) => e.id === expected.c1Event);
  assert.equal(oneShotC1.position.status, 'located');
  assert.ok(Math.abs(oneShotC1.position.best.x - 8) < 1e-9);
  assert.ok(Math.abs(oneShotC1.position.best.y - 11) < 1e-9);
  for (const id of [expected.c2TailEvent, expected.c2PeakEvent]) {
    const event = oneShot.events.find((e: any) => e.id === id);
    assert.equal(event.position.status, 'located');
    assert.ok(Math.abs(event.position.best.x - 14) < 1e-9);
    assert.ok(Math.abs(event.position.best.y - 13) < 1e-9);
  }
  assert.equal(oneShot.events.find((e: any) => e.id === expected.lateEvent).position.status, 'insufficient');
  assert.equal(oneShot.events.find((e: any) => e.id === expected.hiddenEvent).position.status, 'insufficient');

  console.log(JSON.stringify({
    中间初判: {
      C1_早班初判: 'call-alder-704=located@(8,11)',
      C2_尾部片段: `${expected.c2TailEvent}=pending-review（0/6 对时差可测）`,
    },
    跨块桥接合并: {
      候选: expected.candidates.c2,
      合并事件: [expected.c2TailEvent, expected.c2PeakEvent],
      位置: '(14,13)',
      桥接链接: ledger.links.map((link: any) => ({
        id: link.id, gapSamples: link.gapSamples, sharedStations: link.sharedStations,
        bridgePeak: link.bridgePeak ? `${link.bridgePeak.station}@${link.bridgePeak.peak}` : null,
      })),
    },
    声明与冻结: {
      声明顺序: ['u09 alder H=4928', 'u10 maple H=7200', 'u11 willow H=4928(offset-3)', 'u12 oak H=4928'],
      冻结记录: ['frz-cand-01', 'frz-cand-02'],
      逐级阻挡: ['u09 缺 maple/willow/oak', 'u10 缺 willow/oak', 'u11 缺 oak'],
    },
    合规晚到: { 更新: 'u13-willow-late', 候选: expected.candidates.late, 状态: 'insufficient 待后续站数', 异常: 0 },
    违规补报: {
      更新: 'u14-maple-supplement',
      异常: anomaly.id,
      范围: anomaly.range,
      关联: relationIds,
      独立复核: review.review.id,
      复核结论: review.review.conclusion,
      冻结摘要未变: traceAfter.freeze.recordHash === hashAfterFreeze,
    },
    同口径对照: comparison.summary,
    完整材料一次性运行: { 事件: oneShot.events.length, 晨鸣段: oneShot.episodes.length },
    哈希链完整: ledger.chainValid,
  }, null, 2));
} finally {
  rmSync(directory, { recursive: true, force: true });
}

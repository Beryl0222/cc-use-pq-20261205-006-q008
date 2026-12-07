import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCapture, readProfile } from '../src/capture/schema.js';
import { Timeline } from '../src/capture/timeline.js';
import { evaluate } from '../src/localize/events.js';
import { StagedDesk } from '../src/intake/desk.js';
import { readStudy } from '../src/intake/schema.js';
import { chainValid, compareWithAnalysis } from '../src/intake/compare.js';
import { coverageForStation } from '../src/intake/gate.js';
import { digest } from '../src/intake/hash.js';
import { buildStagedWorld } from './staged-fixture.js';
import type { DeclarationRecord } from '../src/intake/types.js';

const world = buildStagedWorld();
const expected = world.expected;

function newDesk() {
  const study = readStudy(world.studyJson);
  const profile = readProfile(world.profileJson, study);
  return { study, profile, desk: StagedDesk.createInMemory(study, profile) };
}

/** 推进到声明齐备并完成 C1/C2 冻结；过程中保留三次被承诺缺口阻挡的冻结尝试。 */
function runToFreeze() {
  const { study, profile, desk } = newDesk();
  const blocked: { after: string; blockers: string[] }[] = [];
  for (const update of world.updates.slice(0, 8)) desk.ingest(update);
  for (const index of [8, 9, 10, 11]) {
    desk.ingest(world.updates[index]);
    const attempt = desk.freeze(expected.candidates.c1);
    if (!attempt.ok) blocked.push({ after: world.updates[index].id, blockers: attempt.decision.blockers });
  }
  const f1 = desk.freeze(expected.candidates.c1);
  assert.equal(f1.ok, true, JSON.stringify(f1));
  const f2 = desk.freeze(expected.candidates.c2);
  assert.equal(f2.ok, true, JSON.stringify(f2));
  return { study, profile, desk, f1: f1.record, f2: f2.record, blocked };
}

test('中间初判：第一块轮次后 C1 已定位，横跨尾部的 C2 片段仍待核', () => {
  const { desk } = newDesk();
  const verdicts = new Map<string, ReturnType<StagedDesk['ingest']>>();
  for (const update of world.updates.slice(0, 4)) verdicts.set(update.id, desk.ingest(update));
  const middle = verdicts.get(expected.middleUpdate)!;

  const c1 = desk.state.candidates.find(row => row.id === expected.candidates.c1)!;
  const c2 = desk.state.candidates.find(row => row.id === expected.candidates.c2)!;
  assert.equal(c1.eventIds[0], expected.c1Event);
  assert.equal(c1.state, 'preliminary');
  assert.deepEqual([c1.position!.x, c1.position!.y], [expected.c1Position.x, expected.c1Position.y]);
  assert.equal(middle.summary.counts.located, 1);

  assert.equal(c2.eventIds[0], expected.c2TailEvent);
  assert.equal(c2.state, 'pending-review');
  assert.equal(c2.position, null);
  assert.equal(middle.summary.counts.insufficient, 1);

  const { analysis } = desk.runAnalysis();
  const tail = analysis.events.find(event => event.id === expected.c2TailEvent)!;
  assert.equal(tail.position.status, 'insufficient');
  assert.ok(tail.delays.length === 6 && tail.delays.every(delay => delay.primary === null));
  assert.ok(c2.trail.length >= 1);
});

test('交错第二块后，下一块强峰把尾段与续峰准确合并，与一次性 episode 同口径', () => {
  const { desk } = newDesk();
  for (const update of world.updates.slice(0, 8)) desk.ingest(update);

  const c2 = desk.state.candidates.find(row => row.id === expected.candidates.c2)!;
  const absorbed = desk.state.candidates.find(row => row.id === expected.candidates.absorbed)!;
  assert.deepEqual(c2.eventIds, [expected.c2TailEvent, expected.c2PeakEvent]);
  assert.equal(absorbed.state, 'merged');
  assert.equal(absorbed.mergedInto, expected.candidates.c2);
  assert.equal(c2.state, 'bridge-linked');
  assert.equal(c2.links.length, 1);

  const link = desk.state.links[0];
  assert.equal(link.survivorId, expected.candidates.c2);
  assert.equal(link.absorbedId, expected.candidates.absorbed);
  assert.equal(link.gapSamples, 192);
  assert.ok(link.sharedStations.length >= 3);
  assert.ok(link.positionDistance !== null && link.positionDistance < 1e-9);
  assert.ok(link.bridgePeak && link.bridgePeak.eventId === expected.c2PeakEvent);
  assert.ok(/有效峰/.test(link.evidence));

  const { analysis } = desk.runAnalysis();
  const report = compareWithAnalysis(desk.state, analysis);
  const row = report.rows.find(item => item.candidateId === expected.candidates.c2)!;
  assert.equal(row.eventRows.length, 2);
  assert.ok(row.eventRows.every(event => event.found && event.status === 'located'));
  assert.equal(row.mergeMatchesEpisode, true);
  assert.equal(row.agrees, true);
  assert.ok(row.episode && row.episode.id === 'episode-call-alder-2048');
});

test('声明按站错开推进时冻结被承诺缺口阻挡，齐备后冻结并留存各站承诺与支撑', () => {
  const { desk, f1, f2, blocked } = runToFreeze();
  assert.equal(blocked.length, 3);
  assert.match(blocked[0].blockers.join('；'), /maple/);
  assert.match(blocked[1].blockers.join('；'), /willow/);
  assert.match(blocked[2].blockers.join('；'), /oak/);

  assert.equal(f1.id, 'frz-cand-01');
  assert.equal(f2.id, 'frz-cand-02');
  assert.equal(f1.events.length, 1);
  assert.equal(f2.events.length, 2);
  assert.equal(f2.decision.ready, true);
  assert.equal(f2.decision.checks.length, 4);

  const byStation = Object.fromEntries(f2.decision.checks.map(check => [check.station, check]));
  for (const [station, decl] of Object.entries(expected.declarations)) {
    const check = byStation[station];
    assert.equal(check.declarationId, decl.id);
    assert.equal(check.throughLocal, decl.throughLocal);
    assert.equal(check.declaredPublicThrough, decl.publicThrough);
    assert.equal(check.covered, true);
    assert.ok(check.margin !== null && check.margin >= 0);
    assert.ok(check.travelSamples > 0);
    assert.ok(check.requiredPublicEnd > 0);
  }
  // willow 的登记偏移为 -3：本地 4925 必须换算成公共 4928，直接比本地坐标会错位。
  assert.equal(byStation.willow.offset, -3);
  assert.equal(byStation.willow.declaredPublicThrough!, 4928);
  assert.equal(byStation.willow.declaredPublicThrough!,
    byStation.willow.throughLocal! - byStation.willow.offset);

  assert.equal(Object.keys(f1.stationFingerprints).length, 4);
  assert.ok(Object.values(f1.stationFingerprints).every(hash => /^[a-f0-9]{64}$/.test(hash)));
  assert.equal(f1.blocks.length, 8);
  assert.equal(f1.declarations.length, 4);
  // 冻结摘要覆盖除 recordHash 外的全部记录内容。
  const { recordHash: _h1, ...body1 } = f1;
  assert.equal(digest(body1), f1.recordHash);
  const { recordHash: _h2, ...body2 } = f2;
  assert.equal(digest(body2), f2.recordHash);
  assert.equal(chainValid(desk.state), true);

  const again = desk.freeze(expected.candidates.c1);
  assert.equal(again.ok, true);
  if (again.ok) assert.equal(again.reused, true);
});

test('时钟偏移方向与传播余量进入冻结核算，紧边界下结论随换算翻转', () => {
  const { profile, study } = newDesk();
  void study;
  const center = { x: 10, y: 0 };
  const ranges = [{ start: 1000, end: 1200 }];
  const base = {
    id: 'd-t', station: 't', seq: 1, updateId: 'u', at: null,
  } satisfies Partial<DeclarationRecord>;
  const decl = (offset: number, throughLocal: number): DeclarationRecord => ({
    ...base, throughLocal, offset, publicThrough: throughLocal - offset,
  } as DeclarationRecord);
  const stationNeg = { id: 't', x: 0, y: 0, offset: -3, gain: 1, region: 'r' };
  const stationPos = { ...stationNeg, offset: 4 };

  const tightNeg = coverageForStation({
    station: stationNeg, declaration: decl(-3, 1394), detectionRanges: ranges,
    center, rate: 4000, profile, pairTravelMax: 117,
  });
  assert.equal(tightNeg.travelSamples, 117);   // ceil(10*4000/343)
  assert.equal(tightNeg.windowPad, 181);      // min(256, 117+64)
  assert.equal(tightNeg.clockGuard, 16);       // ceil(hop/4)
  assert.equal(tightNeg.requiredPublicEnd, 1397);
  assert.equal(tightNeg.declaredPublicThrough, 1397);
  assert.equal(tightNeg.covered, true);        // 负偏移把本地边界抬到公共轴

  const tightPos = coverageForStation({
    station: stationPos, declaration: decl(4, 1394), detectionRanges: ranges,
    center, rate: 4000, profile, pairTravelMax: 117,
  });
  assert.equal(tightPos.declaredPublicThrough, 1390);
  assert.equal(tightPos.covered, false);       // 同一本地值在正偏移下不足
  assert.match(tightPos.reasons[0], /声明公共边界 1390 早于候选所需 1397/);

  const faster = coverageForStation({
    station: stationNeg, declaration: decl(-3, 1400), detectionRanges: ranges,
    center, rate: 4000, profile: { ...profile, speed: 400 }, pairTravelMax: 100,
  });
  assert.equal(faster.travelSamples, 100);
  assert.equal(faster.requiredPublicEnd, 1380); // 传播变快，余量需求同步下降
  assert.equal(faster.covered, true);
});

test('合规晚到只登记新候选；违规补报产生异常、关联与独立复核，冻结结果不变并同口径对照', () => {
  const { desk, f1, f2 } = runToFreeze();
  const hashesBefore = desk.state.freezes.map(freeze => freeze.recordHash);

  const lateVerdict = desk.ingest(world.updates[12]);
  assert.equal(lateVerdict.anomalies.length, 0);
  const lateCandidate = desk.state.candidates.find(row => row.id === expected.candidates.late)!;
  assert.equal(lateCandidate.eventIds[0], expected.lateEvent);
  assert.equal(lateCandidate.state, 'pending-review');

  const supplementVerdict = desk.ingest(world.updates[13]);
  assert.equal(supplementVerdict.anomalies.length, 1);
  const anomaly = supplementVerdict.anomalies[0];
  assert.equal(anomaly.kind, 'supplement-inside-declaration');
  assert.equal(anomaly.station, 'maple');
  assert.deepEqual(anomaly.range, { start: 6100, end: 7200 });
  assert.equal(anomaly.declarationId, expected.declarations.maple.id);
  const relationIds = anomaly.associations.map(link => `${link.type}:${link.id}`);
  assert.ok(relationIds.includes('declaration:decl-maple-1'));
  assert.ok(relationIds.includes('freeze:frz-cand-01'));
  assert.ok(relationIds.includes('freeze:frz-cand-02'));
  assert.ok(relationIds.includes(`candidate:${expected.candidates.hidden}`));
  assert.ok(relationIds.includes('review:rev-1'));
  assert.equal(supplementVerdict.reviews.length, 1);
  assert.equal(desk.state.reviews[0].status, 'open');

  // 已经冻结的结论字节级摘要不变。
  assert.deepEqual(desk.state.freezes.map(freeze => freeze.recordHash), hashesBefore);
  assert.equal(desk.state.freezes.find(f => f.id === f1.id)!.recordHash, f1.recordHash);
  assert.equal(desk.state.freezes.find(f => f.id === f2.id)!.recordHash, f2.recordHash);

  const reviewResult = desk.runReview('rev-1');
  assert.equal(reviewResult.review.status, 'reviewed');
  assert.match(reviewResult.review.conclusion ?? '', /保持不变/);
  assert.ok(reviewResult.findings.some(finding => finding.kind === 'integrity' && finding.ok));
  const replays = reviewResult.findings.filter(finding => finding.kind === 'freeze-replay');
  assert.ok(replays.length >= 3 && replays.every(finding => finding.ok));
  assert.equal(desk.state.anomalies[0].status, 'reviewed');

  const fullCapture = readCapture(world.fullCaptureJson);
  const profile = readProfile(world.profileJson, fullCapture);
  const report = desk.compareWithCapture(fullCapture, profile);
  assert.equal(report.unmatchedOneShotEvents.length, 0);
  const rows = Object.fromEntries(report.rows.map(row => [row.candidateId, row]));
  assert.equal(rows[expected.candidates.c1].agrees, true);
  assert.equal(rows[expected.candidates.c2].agrees, true);
  assert.equal(rows[expected.candidates.c2].mergeMatchesEpisode, true);
  assert.equal(rows[expected.candidates.late].eventRows[0].eventId, expected.lateEvent);
  assert.equal(rows[expected.candidates.late].agrees, true);
  assert.equal(rows[expected.candidates.hidden].eventRows[0].eventId, expected.hiddenEvent);
  assert.equal(rows[expected.candidates.hidden].agrees, true);
  assert.equal(report.summary.frozen, 2);
  assert.equal(chainValid(desk.state), true);
});

test('落盘重开后状态、冻结工件与独立复核记录可查，哈希链完整', t => {
  const directory = mkdtempSync(join(tmpdir(), 'staged-desk-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const study = readStudy(world.studyJson);
  const profile = readProfile(world.profileJson, study);
  const first = StagedDesk.initAt(directory, study, profile);
  for (const update of world.updates.slice(0, 12)) first.ingest(update);
  first.freeze(expected.candidates.c1);
  first.freeze(expected.candidates.c2);
  first.ingest(world.updates[12]);
  first.ingest(world.updates[13]);
  first.runReview('rev-1');

  const reopened = StagedDesk.open(directory);
  assert.equal(reopened.state.freezes.length, 2);
  assert.equal(reopened.state.anomalies.length, 1);
  assert.equal(reopened.state.reviews[0].status, 'reviewed');
  assert.equal(chainValid(reopened.state), true);
  const freezeArtifact = JSON.parse(readFileSync(join(directory, 'frozen', 'frz-cand-02.json'), 'utf8'));
  assert.equal(freezeArtifact.record.recordHash, reopened.state.freezes[1].recordHash);
  const reviewArtifact = readFileSync(join(directory, 'reviews', 'rev-1.json'), 'utf8');
  assert.match(reviewArtifact, /独立复核/);
  const ledger = reopened.ledgerView();
  assert.equal(ledger.counts.blocks, 10);
  assert.equal(ledger.counts.declarations, 4);
  assert.equal(ledger.chainValid, true);
});

test('完整材料一次性运行：5 个事件、4 个晨鸣段，定位与分阶段冻结同口径', () => {
  const full = readCapture(world.fullCaptureJson);
  const profile = readProfile(world.profileJson, full);
  const analysis = evaluate(new Timeline(full), profile);
  assert.equal(analysis.events.length, 5);
  assert.equal(analysis.episodes.length, 4);

  const c1 = analysis.events.find(event => event.id === expected.c1Event)!;
  assert.equal(c1.position.status, 'located');
  assert.deepEqual([c1.position.best!.x, c1.position.best!.y],
    [expected.c1Position.x, expected.c1Position.y]);
  const c2a = analysis.events.find(event => event.id === expected.c2TailEvent)!;
  const c2b = analysis.events.find(event => event.id === expected.c2PeakEvent)!;
  assert.equal(c2a.position.status, 'located');
  assert.equal(c2b.position.status, 'located');
  assert.deepEqual([c2a.position.best!.x, c2a.position.best!.y], [expected.c2Position.x, expected.c2Position.y]);
  assert.deepEqual([c2b.position.best!.x, c2b.position.best!.y], [expected.c2Position.x, expected.c2Position.y]);

  assert.equal(analysis.events.find(event => event.id === expected.lateEvent)!.position.status, 'insufficient');
  assert.equal(analysis.events.find(event => event.id === expected.hiddenEvent)!.position.status, 'insufficient');

  const bridgeEpisode = analysis.episodes.find(episode =>
    episode.events.includes(expected.c2TailEvent) && episode.events.includes(expected.c2PeakEvent))!;
  assert.equal(bridgeEpisode.state, 'located');
  assert.ok(Math.abs(bridgeEpisode.center!.x - expected.c2Position.x) < 1e-9);
  assert.ok(Math.abs(bridgeEpisode.center!.y - expected.c2Position.y) < 1e-9);
});

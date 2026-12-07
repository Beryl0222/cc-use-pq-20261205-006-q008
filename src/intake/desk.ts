import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { InputError, compareIds, type Capture, type Profile } from '../capture/schema.js';
import { Timeline } from '../capture/timeline.js';
import { evaluate, summary, type Analysis, type Event } from '../localize/events.js';
import { groupDelays } from '../localize/association.js';
import { freezeReadiness } from './gate.js';
import { compareWithAnalysis, chainValid } from './compare.js';
import { canonical, digest } from './hash.js';
import { readUpdate, type StudySpec, type UpdateInput } from './schema.js';
import type {
  AnomalyRecord, Association, BridgeLink, CandidateRecord, ComparisonReport, DeskState,
  FreezeDecision, FreezeRecord, LogEntry, ReviewFinding, ReviewRecord, StageVerdict, StoredBlock,
} from './types.js';

const TRAIL_LIMIT = 8;

function weightedCenter(events: Event[]): { x: number; y: number } | null {
  let sx = 0, sy = 0, total = 0;
  for (const event of events) {
    const best = event.position.best;
    if (event.position.status !== 'located' || !best) continue;
    const weight = 1 / (1 + best.rms);
    sx += best.x * weight;
    sy += best.y * weight;
    total += weight;
  }
  return total ? { x: sx / total, y: sy / total } : null;
}

function worstStatus(events: Event[]): string {
  const order = ['located', 'insufficient', 'poor-geometry', 'inconsistent', 'ambiguous', 'excluded'];
  let worst = 0;
  for (const event of events) worst = Math.max(worst, order.indexOf(event.position.status));
  return order[worst] ?? 'insufficient';
}

function writeOnce(path: string, body: string): void {
  if (existsSync(path)) {
    if (readFileSync(path, 'utf8') !== body) throw new InputError('desk', '冻结工件已存在且内容不同：' + path);
    return;
  }
  const tmp = path + '.tmp-' + process.pid;
  writeFileSync(tmp, body, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  renameSync(tmp, path);
}

function writeAtomic(path: string, body: string): void {
  const tmp = path + '.tmp-' + process.pid;
  writeFileSync(tmp, body, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  renameSync(tmp, path);
}

export class StagedDesk {
  constructor(readonly state: DeskState, readonly dir: string | null) {}

  static createInMemory(study: StudySpec, profile: Profile): StagedDesk {
    const profileHash = digest(profile);
    const state: DeskState = {
      version: 1,
      deskId: 'desk-' + digest(study.id + profileHash).slice(0, 12),
      study, profile, profileHash, actionSeq: 0,
      blocks: [], declarations: [], updates: [], candidates: [], links: [],
      freezes: [], anomalies: [], reviews: [], log: [], chainHead: '',
    };
    return new StagedDesk(state, null);
  }

  static initAt(directory: string, study: StudySpec, profile: Profile): StagedDesk {
    const dir = resolve(directory);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const deskFile = join(dir, 'desk.json');
    if (existsSync(deskFile)) return StagedDesk.open(dir);
    const profileHash = digest(profile);
    const state: DeskState = {
      version: 1,
      deskId: 'desk-' + digest(study.id + profileHash).slice(0, 12),
      study, profile, profileHash, actionSeq: 0,
      blocks: [], declarations: [], updates: [], candidates: [], links: [],
      freezes: [], anomalies: [], reviews: [], log: [], chainHead: '',
    };
    mkdirSync(join(dir, 'frozen'), { recursive: true, mode: 0o700 });
    mkdirSync(join(dir, 'reviews'), { recursive: true, mode: 0o700 });
    const desk = new StagedDesk(state, dir);
    desk.save();
    return desk;
  }

  static open(directory: string): StagedDesk {
    const dir = resolve(directory);
    const raw = JSON.parse(readFileSync(join(dir, 'desk.json'), 'utf8')) as DeskState;
    if (raw.version !== 1) throw new InputError('desk', '值班台状态版本不兼容');
    return new StagedDesk(raw, dir);
  }

  save(): void {
    if (!this.dir) return;
    const body = JSON.stringify(this.state, null, 2) + '\n';
    const tmp = join(this.dir, 'desk.json.tmp-' + process.pid);
    writeFileSync(tmp, body, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    renameSync(tmp, join(this.dir, 'desk.json'));
  }

  profile(): Profile {
    return this.state.profile;
  }

  toCapture(): Capture {
    return {
      id: this.state.study.id,
      rate: this.state.study.rate,
      length: this.state.study.length,
      stations: this.state.study.stations,
      blocks: this.state.blocks.map(block => ({ station: block.station, start: block.start, pcm: block.pcm })),
    };
  }

  runAnalysis(): { timeline: Timeline; analysis: Analysis } {
    const timeline = new Timeline(this.toCapture());
    return { timeline, analysis: evaluate(timeline, this.state.profile) };
  }

  private appendLog(kind: string, title: string, detail?: string): LogEntry {
    const index = this.state.log.length + 1;
    const normalizedDetail = detail ?? null;
    const entry: LogEntry = {
      index, actionSeq: this.state.actionSeq, at: null, kind, title,
      detail: normalizedDetail, prevHash: this.state.chainHead, hash: '',
    };
    entry.hash = digest({
      index: entry.index, actionSeq: entry.actionSeq, at: entry.at, kind: entry.kind,
      title: entry.title, detail: entry.detail, prevHash: entry.prevHash,
    });
    this.state.log.push(entry);
    this.state.chainHead = entry.hash;
    return entry;
  }

  // ---------------------------------------------------------------- ingestion

  ingest(rawUpdate: unknown): StageVerdict {
    const update: UpdateInput = readUpdate(rawUpdate, this.state.study);
    if (this.state.updates.some(row => row.id === update.id)) {
      throw new InputError('update.id', '更新标识重复：' + update.id);
    }
    const seq = ++this.state.actionSeq;
    const offsets = new Map(this.state.study.stations.map(station => [station.id, station.offset]));

    const newBlocks: StoredBlock[] = update.blocks.map((block, i) => ({
      id: `${update.id}#block-${i}`,
      updateId: update.id,
      seq,
      station: block.station,
      start: block.start,
      pcm: block.pcm,
      sha256: digest(block.pcm),
    }));
    const newDeclarations = update.declarations.map((declaration, i) => {
      const offset = offsets.get(declaration.station)!;
      return {
        id: declaration.id ?? `decl-${update.id}-${i}`,
        station: declaration.station,
        throughLocal: declaration.through,
        publicThrough: declaration.through - offset,
        offset,
        seq,
        updateId: update.id,
        at: declaration.at ?? update.at ?? null,
        note: declaration.note,
      };
    });

    // 先用合并后的材料跑同一套检测/定位管线；冲突等错误在提交状态前抛出。
    const tentative: Capture = {
      id: this.state.study.id,
      rate: this.state.study.rate,
      length: this.state.study.length,
      stations: this.state.study.stations,
      blocks: [...this.state.blocks, ...newBlocks].map(block =>
        ({ station: block.station, start: block.start, pcm: block.pcm })),
    };
    const analysis = evaluate(new Timeline(tentative), this.state.profile);

    this.state.blocks.push(...newBlocks);
    this.state.declarations.push(...newDeclarations);
    this.state.updates.push({ id: update.id, seq, at: update.at ?? null, kind: update.kind });
    this.appendLog('step', `接收更新 ${update.id}（${update.kind}）`,
      `录音块 ${update.blocks.length}，声明 ${update.declarations.length}，source ${analysis.source.slice(0, 16)}`);

    const newLinks = this.reconcile(analysis, seq);
    const newAnomalies = this.detectAnomalies(seq);
    const readiness = this.readiness(analysis);
    this.save();

    return {
      seq, updateId: update.id, at: update.at ?? null, kind: update.kind,
      source: analysis.source,
      summary: summary(analysis),
      candidates: this.state.candidates.map(candidate => ({ ...candidate, trail: [...candidate.trail] })),
      newLinks,
      readiness,
      anomalies: newAnomalies,
      reviews: this.state.reviews.filter(review => review.openedSeq === seq),
      chainValid: chainValid(this.state),
    };
  }

  // ------------------------------------------------------- candidate registry

  private reconcile(analysis: Analysis, seq: number): BridgeLink[] {
    const active = this.state.candidates.filter(candidate => !candidate.mergedInto && candidate.state !== 'frozen');
    // 已冻结候选的事件身份属于不可变冻结记录；后续更新不得为它们重复登记候选。
    const frozenEventIds = new Set(
      this.state.candidates.filter(candidate => candidate.state === 'frozen')
        .flatMap(candidate => candidate.eventIds));
    const assignments = new Map<string, CandidateRecord>();
    const scored: { candidate: CandidateRecord; event: Event; score: number }[] = [];
    for (const candidate of active) {
      for (const event of analysis.events) {
        let score = 0;
        if (candidate.eventIds.includes(event.id)) score += 100;
        const overlap = Math.max(0,
          Math.min(candidate.range.end, event.group.end) - Math.max(candidate.range.start, event.group.start));
        const union = Math.max(candidate.range.end, event.group.end)
          - Math.min(candidate.range.start, event.group.start);
        if (union > 0) score += 40 * overlap / union;
        const candidateStations = new Set(candidate.stations);
        const eventStations = new Set(event.group.detections.map(detection => detection.station));
        let shared = 0;
        for (const station of candidateStations) if (eventStations.has(station)) shared++;
        const jaccard = shared / (candidateStations.size + eventStations.size - shared);
        score += 25 * jaccard;
        const best = event.position.best;
        if (candidate.position && best && event.position.status === 'located') {
          score += 10 / (1 + Math.hypot(candidate.position.x - best.x, candidate.position.y - best.y));
        }
        if (score >= 25) scored.push({ candidate, event, score });
      }
    }
    scored.sort((a, b) => b.score - a.score || compareIds(a.event.id, b.event.id));
    const eventsByCandidate = new Map<string, Event[]>();
    for (const row of scored) {
      if (assignments.has(row.event.id)) continue;
      assignments.set(row.event.id, row.candidate);
      eventsByCandidate.set(row.candidate.id, [...(eventsByCandidate.get(row.candidate.id) ?? []), row.event]);
    }

    for (const candidate of active) {
      const events = (eventsByCandidate.get(candidate.id) ?? [])
        .sort((a, b) => a.group.start - b.group.start || compareIds(a.id, b.id));
      if (!events.length) continue;
      this.applyEvents(candidate, events, analysis.source, seq);
    }

    for (const event of analysis.events) {
      if (assignments.has(event.id) || frozenEventIds.has(event.id)) continue;
      const candidate: CandidateRecord = {
        id: `cand-${String(this.state.candidates.length + 1).padStart(2, '0')}`,
        label: null,
        firstSeq: seq,
        lastSeq: seq,
        state: event.position.status === 'located' ? 'preliminary' : 'pending-review',
        eventIds: [event.id],
        range: { start: event.group.start, end: event.group.end },
        stations: [...new Set(event.group.detections.map(detection => detection.station))].sort(compareIds),
        position: event.position.best ? { x: event.position.best.x, y: event.position.best.y } : null,
        status: event.position.status,
        links: [],
        mergedInto: null,
        frozenId: null,
        trail: [],
      };
      candidate.trail.push(this.trailPoint(seq, candidate, analysis.source));
      this.state.candidates.push(candidate);
      this.appendLog('candidate', `登记候选 ${candidate.id}（${event.id}，${event.position.status}）`);
    }

    return this.linkPass(analysis, seq);
  }

  private applyEvents(candidate: CandidateRecord, events: Event[], source: string, seq: number): void {
    candidate.lastSeq = seq;
    candidate.eventIds = events.map(event => event.id);
    candidate.range = {
      start: Math.min(...events.map(event => event.group.start)),
      end: Math.max(...events.map(event => event.group.end)),
    };
    candidate.stations = [...new Set(events.flatMap(event =>
      event.group.detections.map(detection => detection.station)))].sort(compareIds);
    candidate.position = weightedCenter(events);
    candidate.status = worstStatus(events);
    const allLocated = events.every(event => event.position.status === 'located');
    if (candidate.links.length > 0 && allLocated) {
      candidate.state = 'bridge-linked';
    } else if (allLocated && candidate.stations.length >= this.state.profile.quorum) {
      candidate.state = 'preliminary';
    } else {
      candidate.state = 'pending-review';
    }
    candidate.trail.push(this.trailPoint(seq, candidate, source));
    if (candidate.trail.length > TRAIL_LIMIT) candidate.trail.splice(0, candidate.trail.length - TRAIL_LIMIT);
  }

  private trailPoint(seq: number, candidate: CandidateRecord, source: string) {
    return {
      seq, eventIds: [...candidate.eventIds], status: candidate.status, state: candidate.state,
      x: candidate.position?.x ?? null, y: candidate.position?.y ?? null, source,
    };
  }

  /**
   * 桥接合并：新块中的有效峰使两个已登记候选在时间邻接、设备交集与位置上相容时，
   * 把被吸收候选并入保留候选，并留下带峰证据的链接记录。
   */
  private linkPass(analysis: Analysis, seq: number): BridgeLink[] {
    const created: BridgeLink[] = [];
    for (let guard = 0; guard < 16; guard++) {
      const active = this.state.candidates.filter(candidate => !candidate.mergedInto && !candidate.frozenId);
      let chosen: { survivor: CandidateRecord; absorbed: CandidateRecord; gap: number; shared: string[]; distance: number | null; a: Event; b: Event } | null = null;
      for (let i = 0; i < active.length; i++) {
        for (let j = i + 1; j < active.length; j++) {
          const a = active[i], b = active[j];
          const ea = a.eventIds.map(id => analysis.events.find(event => event.id === id)).filter((e): e is Event => Boolean(e));
          const eb = b.eventIds.map(id => analysis.events.find(event => event.id === id)).filter((e): e is Event => Boolean(e));
          if (!ea.length || !eb.length) continue;
          if (!ea.every(e => e.position.status === 'located') || !eb.every(e => e.position.status === 'located')) continue;
          let gap = Infinity;
          let pairA = ea[0], pairB = eb[0];
          for (const x of ea) for (const y of eb) {
            const g = Math.max(0, Math.max(x.group.start, y.group.start) - Math.min(x.group.end, y.group.end));
            if (g < gap) { gap = g; pairA = x; pairB = y; }
          }
          if (gap > this.state.profile.episodeGap) continue;
          const stationsA = new Set(a.stations), stationsB = new Set(b.stations);
          const shared = [...stationsA].filter(station => stationsB.has(station)).sort(compareIds);
          if (shared.length < this.state.profile.quorum) continue;
          const ca = a.position ?? weightedCenter(ea);
          const cb = b.position ?? weightedCenter(eb);
          const distance = ca && cb ? Math.hypot(ca.x - cb.x, ca.y - cb.y) : null;
          if (distance !== null && distance > this.state.profile.separation * 2) continue;
          if (!chosen || gap < chosen.gap) {
            const survivor = a.firstSeq <= b.firstSeq ? a : b;
            const absorbed = survivor === a ? b : a;
            chosen = { survivor, absorbed, gap, shared, distance, a: pairA, b: pairB };
          }
        }
      }
      if (!chosen) break;
      const { survivor, absorbed, gap, shared, distance, a, b } = chosen;
      const later = a.group.start <= b.group.start ? b : a;
      const peakDetection = later.group.detections
        .map(detection => ({ detection, energy: detection.peakEnergy }))
        .sort((x, y) => y.energy - x.energy)[0]?.detection ?? null;
      const link: BridgeLink = {
        id: `lnk-${String(this.state.links.length + 1).padStart(2, '0')}`,
        seq,
        survivorId: survivor.id,
        absorbedId: absorbed.id,
        fromEvent: a.id,
        toEvent: b.id,
        gapSamples: gap,
        sharedStations: shared,
        positionDistance: distance,
        bridgePeak: peakDetection ? {
          station: peakDetection.station,
          eventId: later.id,
          peak: peakDetection.peak,
          centerHz: peakDetection.centerHz,
          peakEnergy: peakDetection.peakEnergy,
        } : null,
        evidence: `下一块有效峰 ${peakDetection ? peakDetection.station + '@' + peakDetection.peak : ''} `
          + `使尾段候选 ${a.id} 与续峰候选 ${b.id} 时间间隙 ${gap} 样本、共用 ${shared.length} 台设备、`
          + `定位相距 ${distance === null ? '未知' : distance.toFixed(2) + ' 米'}，判定为同一鸣叫的跨块片段`,
      };
      this.state.links.push(link);
      survivor.eventIds = [...new Set([...survivor.eventIds, ...absorbed.eventIds])]
        .sort((x, y) => {
          const ex = analysis.events.find(event => event.id === x);
          const ey = analysis.events.find(event => event.id === y);
          return (ex?.group.start ?? 0) - (ey?.group.start ?? 0) || compareIds(x, y);
        });
      survivor.range = {
        start: Math.min(survivor.range.start, absorbed.range.start),
        end: Math.max(survivor.range.end, absorbed.range.end),
      };
      survivor.stations = [...new Set([...survivor.stations, ...absorbed.stations])].sort(compareIds);
      survivor.links.push(link.id);
      survivor.position = weightedCenter(
        survivor.eventIds.map(id => analysis.events.find(event => event.id === id)).filter((e): e is Event => Boolean(e)));
      survivor.status = 'located';
      survivor.state = 'bridge-linked';
      survivor.lastSeq = seq;
      survivor.trail.push(this.trailPoint(seq, survivor, analysis.source));
      if (survivor.trail.length > TRAIL_LIMIT) survivor.trail.splice(0, survivor.trail.length - TRAIL_LIMIT);
      absorbed.state = 'merged';
      absorbed.mergedInto = survivor.id;
      absorbed.lastSeq = seq;
      absorbed.trail.push(this.trailPoint(seq, absorbed, analysis.source));
      this.appendLog('bridge-merge', `桥接合并 ${absorbed.id} -> ${survivor.id}`, link.evidence);
      created.push(link);
    }
    return created;
  }

  private readiness(analysis: Analysis) {
    return this.state.candidates
      .filter(candidate => !candidate.mergedInto && !candidate.frozenId)
      .map(candidate => {
        const decision = freezeReadiness({
          candidate, analysis,
          declarations: this.state.declarations,
          stations: this.state.study.stations,
          profile: this.state.profile,
          profileHash: this.state.profileHash,
        });
        if (decision.ready) candidate.state = 'ready';
        return decision;
      });
  }

  // ------------------------------------------------------------- anomalies

  private coveredIntervals(station: string, beforeSeq: number): [number, number][] {
    const offset = this.state.study.stations.find(s => s.id === station)?.offset ?? 0;
    const intervals: [number, number][] = [];
    for (const block of this.state.blocks) {
      if (block.station !== station || block.seq >= beforeSeq) continue;
      const start = block.start - offset;
      intervals.push([start, start + block.pcm.length]);
    }
    intervals.sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [];
    for (const interval of intervals) {
      const last = merged.at(-1);
      if (last && interval[0] <= last[1]) last[1] = Math.max(last[1], interval[1]);
      else merged.push([...interval] as [number, number]);
    }
    return merged;
  }

  private hasNewSamples(station: string, range: { start: number; end: number }, beforeSeq: number): boolean {
    const intervals = this.coveredIntervals(station, beforeSeq);
    let cursor = range.start;
    for (const [start, end] of intervals) {
      if (end <= cursor) continue;
      if (start > cursor) return true; // 区间内存在未被旧块覆盖的段
      cursor = Math.max(cursor, end);
      if (cursor >= range.end) return false;
    }
    return cursor < range.end;
  }

  private detectAnomalies(seq: number): AnomalyRecord[] {
    const created: AnomalyRecord[] = [];
    const currentBlocks = this.state.blocks.filter(block => block.seq === seq);
    for (const block of currentBlocks) {
      const offset = this.state.study.stations.find(station => station.id === block.station)?.offset ?? 0;
      const p0 = block.start - offset;
      const p1 = p0 + block.pcm.length;
      const priorDeclarations = this.state.declarations
        .filter(declaration => declaration.station === block.station && declaration.seq < seq)
        .sort((a, b) => b.seq - a.seq);
      for (const declaration of priorDeclarations) {
        const overlapStart = Math.max(p0, 0);
        const overlapEnd = Math.min(p1, declaration.publicThrough);
        if (overlapEnd <= overlapStart) continue;
        const range = { start: overlapStart, end: overlapEnd };
        if (!this.hasNewSamples(block.station, range, seq)) continue;

        const n = this.state.anomalies.length + 1;
        const anomalyId = `anm-${n}`;
        const reviewId = `rev-${n}`;
        const associations: Association[] = [
          { type: 'declaration', id: declaration.id, relation: '补报区间落在该站此前声明的已上传范围内，承诺与实收不一致' },
        ];
        for (const freeze of this.state.freezes) {
          if (freeze.declarations.some(item => item.id === declaration.id)) {
            associations.push({ type: 'freeze', id: freeze.id, relation: '该冻结结论的当时承诺快照包含此站声明，需独立复核' });
          }
        }
        for (const candidate of this.state.candidates) {
          if (candidate.mergedInto || candidate.frozenId) continue;
          const overlapsStation = candidate.stations.includes(block.station);
          const overlapsRange = candidate.range.end >= range.start && candidate.range.start <= range.end;
          if (overlapsStation && (candidate.firstSeq === seq || overlapsRange)) {
            associations.push({ type: 'candidate', id: candidate.id, relation: '补报录音形成或改变该待核候选' });
          }
        }
        associations.push({ type: 'review', id: reviewId, relation: '由异常自动开立的独立复核记录' });

        const anomaly: AnomalyRecord = {
          id: anomalyId, seq, at: this.state.updates.find(u => u.seq === seq)?.at ?? null,
          kind: 'supplement-inside-declaration',
          title: `${block.station} 在已声明范围内补报漏报段`,
          detail: `补报块 ${block.id} 公共区间 [${p0}, ${p1}) 与声明 ${declaration.id} 的公共边界 `
            + `${declaration.publicThrough}（本地 through=${declaration.throughLocal}，offset=${offset}）重叠 `
            + `[${range.start}, ${range.end})；该段此前未送达值班台。冻结结果不自动改写。`,
          station: block.station,
          blockId: block.id,
          blockSha256: block.sha256,
          range,
          declarationId: declaration.id,
          declarationPublicThrough: declaration.publicThrough,
          associations,
          reviewId,
          status: 'open',
        };
        const review: ReviewRecord = {
          id: reviewId, anomalyId, kind: 'independent-review', status: 'open',
          openedSeq: seq, conductedSeq: null, profileHash: this.state.profileHash,
          findings: [], conclusion: null, recordHash: '',
        };
        review.recordHash = digest({ ...review });
        this.state.anomalies.push(anomaly);
        this.state.reviews.push(review);
        this.appendLog('anomaly', anomaly.title, anomaly.detail);
        this.appendLog('review-open', `开立独立复核 ${reviewId}`, `关联异常 ${anomalyId}`);
        created.push(anomaly);
      }
    }
    return created;
  }

  // ----------------------------------------------------------------- freeze

  freeze(candidateId: string): { ok: true; reused: boolean; record: FreezeRecord; decision: FreezeDecision }
    | { ok: false; decision: FreezeDecision } {
    const candidate = this.state.candidates.find(row => row.id === candidateId);
    if (!candidate) throw new InputError('candidate', '候选不存在 ' + candidateId);
    if (candidate.frozenId) {
      const record = this.state.freezes.find(row => row.id === candidate.frozenId);
      if (record) return { ok: true, reused: true, record, decision: record.decision };
    }
    if (candidate.mergedInto) {
      throw new InputError('candidate', `候选已并入 ${candidate.mergedInto}，请冻结保留候选`);
    }
    const { analysis } = this.runAnalysis();
    const decision = freezeReadiness({
      candidate, analysis,
      declarations: this.state.declarations,
      stations: this.state.study.stations,
      profile: this.state.profile,
      profileHash: this.state.profileHash,
    });
    if (!decision.ready) {
      this.appendLog('freeze-blocked', `冻结被阻挡：${candidate.id}`, decision.blockers.join('；'));
      this.save();
      return { ok: false, decision };
    }
    const seq = ++this.state.actionSeq;
    const events = candidate.eventIds
      .map(id => analysis.events.find(event => event.id === id))
      .filter((event): event is Event => Boolean(event));
    const episode = analysis.episodes.find(ep =>
      ep.events.length === candidate.eventIds.length && candidate.eventIds.every(id => ep.events.includes(id)))
      ?? analysis.episodes.find(ep => candidate.eventIds.some(id => ep.events.includes(id))) ?? null;
    const timeline = new Timeline(this.toCapture());
    const body: Omit<FreezeRecord, 'recordHash'> = {
      id: `frz-${candidate.id}`,
      candidateId: candidate.id,
      seq,
      at: this.state.updates.find(u => u.seq === candidate.firstSeq)?.at ?? null,
      studyId: this.state.study.id,
      rate: this.state.study.rate,
      length: this.state.study.length,
      source: analysis.source,
      profileHash: this.state.profileHash,
      decision,
      candidate: {
        id: candidate.id,
        state: 'frozen',
        eventIds: [...candidate.eventIds],
        range: { ...candidate.range },
        stations: [...candidate.stations],
        position: candidate.position ? { ...candidate.position } : null,
        links: [...candidate.links],
      },
      events,
      episode: episode ? {
        id: episode.id, state: episode.state, events: [...episode.events],
        center: episode.center ? { ...episode.center } : null, radius: episode.radius,
      } : null,
      declarations: this.state.declarations.map(declaration => ({ ...declaration })),
      stationFingerprints: Object.fromEntries(timeline.channels.map(channel => [channel.station.id, channel.fingerprint])),
      blocks: this.state.blocks.map(block => ({ id: block.id, station: block.station, start: block.start, sha256: block.sha256 })),
    };
    const record: FreezeRecord = { ...body, recordHash: digest(body) };
    this.state.freezes.push(record);
    candidate.state = 'frozen';
    candidate.frozenId = record.id;
    candidate.lastSeq = seq;
    this.appendLog('freeze', `冻结候选 ${candidate.id} -> ${record.id}`,
      `事件 ${events.map(event => event.id).join('+')}，承诺 ${this.state.declarations.length} 条，摘要 ${record.recordHash.slice(0, 16)}`);
    if (this.dir) {
      writeOnce(join(this.dir, 'frozen', record.id + '.json'),
        JSON.stringify({ version: 1, record }, null, 2) + '\n');
    }
    this.save();
    return { ok: true, reused: false, record, decision };
  }

  // ------------------------------------------------------- independent review

  runReview(reviewId: string): { review: ReviewRecord; report: ComparisonReport; findings: ReviewFinding[] } {
    const review = this.state.reviews.find(row => row.id === reviewId);
    if (!review) throw new InputError('review', '复核记录不存在 ' + reviewId);
    const anomaly = this.state.anomalies.find(row => row.id === review.anomalyId);
    if (!anomaly) throw new InputError('review', '复核记录缺少关联异常');
    const { timeline, analysis } = this.runAnalysis();
    const findings: ReviewFinding[] = [];

    for (const association of anomaly.associations.filter(item => item.type === 'freeze')) {
      const freeze = this.state.freezes.find(row => row.id === association.id);
      if (!freeze) continue;
      const { recordHash: _hash, ...body } = freeze;
      const integrityOk = digest(body) === freeze.recordHash;
      findings.push({
        kind: 'integrity', subject: freeze.id, ok: integrityOk,
        detail: `冻结工件摘要 ${freeze.recordHash.slice(0, 12)} 复算${integrityOk ? '一致' : '不一致'}，冻结内容未被值班台改写`,
      });
      for (const frozenEvent of freeze.events) {
        // 独立复核面对的是追加材料后的新时间线（source 已变），因此不复用要求同源的
        // pairAudit 入口，而是用冻结时同一 group 与同一 profile 重算配对并逐项比对。
        const replayed = groupDelays(timeline, frozenEvent.group, this.state.profile);
        const archived = new Map(frozenEvent.delays.map(delay => [`${delay.left}/${delay.right}`, delay]));
        const readings = replayed.map(edge => {
          const key = `${edge.left}/${edge.right}`;
          const earlier = archived.get(key);
          return { key, repeat: earlier !== undefined && canonical(edge) === canonical(earlier) };
        });
        const identical = readings.length === archived.size && readings.every(row => row.repeat);
        findings.push({
          kind: 'freeze-replay', subject: `${freeze.id}/${frozenEvent.id}`, ok: identical,
          detail: `从追加后的累计材料按冻结分组复算 ${readings.length} 对时差（归档 ${archived.size} 对），完全一致=${identical}`,
        });
        const current = analysis.events.find(event => event.id === frozenEvent.id);
        const before = frozenEvent.position.best;
        const after = current?.position.best ?? null;
        const shift = before && after ? Math.hypot(before.x - after.x, before.y - after.y) : null;
        const ok = shift !== null && shift <= 1 && current?.position.status === frozenEvent.position.status;
        findings.push({
          kind: 'position-compare', subject: frozenEvent.id, ok,
          detail: `冻结定位 (${before?.x ?? '?'},${before?.y ?? '?'}) 同口径复算 (${after?.x ?? '?'},${after?.y ?? '?'})，位移 ${shift === null ? '缺失' : shift.toFixed(3) + ' 米'}`,
        });
      }
    }

    const report = compareWithAnalysis(this.state, analysis);
    findings.push({
      kind: 'comparison', subject: 'current-material',
      ok: report.summary.matched === report.summary.candidates && report.unmatchedOneShotEvents.length === 0,
      detail: `当前材料一次性对照：活动候选 ${report.summary.candidates}，身份全部对齐 ${report.summary.matched}，`
        + `位置一致 ${report.summary.agreeing}，一次性管线未被候选引用的事件 ${report.unmatchedOneShotEvents.length}`,
    });
    for (const row of report.rows) {
      if (row.state === 'frozen' || row.frozenId) continue;
      const underQuorum = row.eventRows.some(event => event.status === 'insufficient');
      findings.push({
        kind: 'new-candidate', subject: row.candidateId, ok: true,
        detail: `补报后登记候选 ${row.candidateId}（${row.eventRows.map(e => e.eventId + ':' + e.status).join(',')}）`
          + (underQuorum ? '站数/时差不足，按规则不得冻结，已列入后续声明与采集跟进（不回写冻结结论）'
            : '证据状态满足复核口径'),
      });
    }

    // 复核结论只由冻结证据的完整性/复算/对照决定；新候选不足是已正确分流的跟进项。
    const frozenFindings = findings.filter(finding =>
      finding.kind === 'integrity' || finding.kind === 'freeze-replay'
      || finding.kind === 'position-compare' || finding.kind === 'comparison');
    const allOk = frozenFindings.every(finding => finding.ok);
    const seq = ++this.state.actionSeq;
    review.status = 'reviewed';
    review.conductedSeq = seq;
    review.profileHash = this.state.profileHash;
    review.findings = findings;
    review.conclusion = allOk
      ? '独立复核完成：关联冻结结论的摘要、成对时差与定位在追加材料后同口径复算一致，已冻结结果保持不变；'
        + '违规补报仅形成异常、关联与本复核记录，其中新增证据不足法定站数，另列跟进，不回写冻结结论。'
      : '独立复核发现冻结证据复算不一致或对照缺口，冻结结论维持原记录，须按升级复核流程处理。';
    review.recordHash = digest({ ...review });
    anomaly.status = 'reviewed';
    this.appendLog('review-run', `完成独立复核 ${review.id}`, review.conclusion);
    if (this.dir) {
      writeAtomic(join(this.dir, 'reviews', review.id + '.json'),
        JSON.stringify({ version: 1, review }, null, 2) + '\n');
    }
    this.save();
    return { review, report, findings };
  }

  // ------------------------------------------------------------- comparison

  compareWithCapture(capture: Capture, profile?: Profile): ComparisonReport {
    const effectiveProfile = profile ?? this.state.profile;
    const analysis = evaluate(new Timeline(capture), effectiveProfile);
    return compareWithAnalysis(this.state, analysis);
  }

  ledgerView() {
    return {
      deskId: this.state.deskId,
      chainValid: chainValid(this.state),
      actionSeq: this.state.actionSeq,
      counts: {
        updates: this.state.updates.length,
        blocks: this.state.blocks.length,
        declarations: this.state.declarations.length,
        candidates: this.state.candidates.length,
        activeCandidates: this.state.candidates.filter(c => !c.mergedInto && !c.frozenId).length,
        frozen: this.state.freezes.length,
        anomalies: this.state.anomalies.length,
        reviews: this.state.reviews.length,
        links: this.state.links.length,
      },
      log: this.state.log,
      links: this.state.links,
      anomalies: this.state.anomalies,
      reviews: this.state.reviews,
    };
  }
}

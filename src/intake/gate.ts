import { distance, type Point, type Profile, type Station } from '../capture/schema.js';
import type { Analysis } from '../localize/events.js';
import { digest } from './hash.js';
import type {
  CandidateRecord, DeclarationRecord, FreezeDecision, StationCoverageCheck,
} from './types.js';

/** 采样钟换算余量：取 hop 的四分之一（至少 1 个采样），覆盖取整与声明边界误差。 */
export function clockGuardSamples(profile: Profile): number {
  return Math.max(1, Math.ceil(profile.hop / 4));
}

/** 支撑设备两两之间的最大传播样本数（与关联/时差窗同一口径）。 */
export function maxPairTravel(stations: readonly Station[], rate: number, speed: number): number {
  let max = 0;
  for (let a = 0; a < stations.length; a++) {
    for (let b = a + 1; b < stations.length; b++) {
      max = Math.max(max, Math.ceil(distance(stations[a], stations[b]) * rate / speed));
    }
  }
  return max;
}

export interface StationCoverageArgs {
  station: Station;
  declaration: DeclarationRecord | null;
  detectionRanges: { start: number; end: number }[];
  center: Point;
  rate: number;
  profile: Profile;
  pairTravelMax: number;
}

/**
 * 单个支撑站的冻结覆盖核算。
 * 声明边界以站点本地坐标给出，先按登记时钟偏移换算到公共轴（P = L - offset）；
 * 候选位置到该站的传播延迟用于把检测片段反推到声源端，再加回传播与分析窗余量。
 */
export function coverageForStation(args: StationCoverageArgs): StationCoverageCheck {
  const { station, declaration, detectionRanges, center, rate, profile, pairTravelMax } = args;
  const travelSamples = Math.ceil(distance(center, station) * rate / profile.speed);
  const windowPad = Math.min(profile.frame, pairTravelMax + profile.hop);
  const clockGuard = clockGuardSamples(profile);
  const sourceEndEstimate = Math.max(...detectionRanges.map(range => range.end - travelSamples));
  const requiredPublicEnd = sourceEndEstimate + travelSamples + windowPad + clockGuard;
  const declaredPublicThrough = declaration ? declaration.publicThrough : null;
  const margin = declaredPublicThrough === null ? null : declaredPublicThrough - requiredPublicEnd;
  const reasons: string[] = [];
  if (!declaration) {
    reasons.push(`设备 ${station.id} 尚未声明上传完成边界`);
  } else if (margin === null || margin < 0) {
    reasons.push(`设备 ${station.id} 声明公共边界 ${declaredPublicThrough} 早于候选所需 ${requiredPublicEnd}`
      + `（本地 through=${declaration.throughLocal}，offset=${station.offset}，传播 ${travelSamples} 样本）`);
  }
  return {
    station: station.id,
    offset: station.offset,
    declarationId: declaration?.id ?? null,
    declaredSeq: declaration?.seq ?? null,
    throughLocal: declaration?.throughLocal ?? null,
    declaredPublicThrough,
    travelSamples,
    sourceEndEstimate,
    windowPad,
    clockGuard,
    requiredPublicEnd,
    margin,
    covered: reasons.length === 0,
    reasons,
  };
}

function weightedCenter(events: Analysis['events']): Point | null {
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

export interface FreezeReadinessArgs {
  candidate: CandidateRecord;
  analysis: Analysis;
  declarations: readonly DeclarationRecord[];
  stations: readonly Station[];
  profile: Profile;
  profileHash: string;
}

export function freezeReadiness(args: FreezeReadinessArgs): FreezeDecision {
  const { candidate, analysis, declarations, stations, profile, profileHash } = args;
  const blockers: string[] = [];
  const events = candidate.eventIds
    .map(id => analysis.events.find(event => event.id === id))
    .filter((event): event is Analysis['events'][number] => Boolean(event));
  if (events.length !== candidate.eventIds.length) {
    const missing = candidate.eventIds.filter(id => !analysis.events.some(event => event.id === id));
    blockers.push('当前分析缺少候选事件：' + missing.join(', '));
  }

  let positionStatus = events.length ? events[0].position.status : 'missing';
  const centers: Point[] = [];
  for (const event of events) {
    if (event.position.status !== 'located' || !event.position.best) {
      blockers.push(`事件 ${event.id} 定位状态为 ${event.position.status}（${event.position.reason}），不能冻结`);
    } else {
      centers.push({ x: event.position.best.x, y: event.position.best.y });
    }
    if (event.position.status !== positionStatus) positionStatus = 'mixed';
  }
  const center = weightedCenter(events);
  if (centers.length > 1) {
    for (let i = 1; i < centers.length; i++) {
      const spread = distance(centers[0], centers[i]);
      if (spread > profile.separation * 2) {
        blockers.push(`桥接各片位置相距 ${spread.toFixed(1)} 米，超过片区尺度 ${profile.separation * 2} 米`);
      }
    }
  }
  if (!center && events.length) blockers.push('候选没有可冻结的定位中心');

  const stationById = new Map(stations.map(station => [station.id, station]));
  const rangesByStation = new Map<string, { start: number; end: number }[]>();
  const support = new Set<string>();
  for (const event of events) {
    for (const detection of event.group.detections) {
      support.add(detection.station);
      const list = rangesByStation.get(detection.station) ?? [];
      list.push({ start: detection.start, end: detection.end });
      rangesByStation.set(detection.station, list);
    }
  }
  const supportStations = [...support].sort();
  if (supportStations.length < profile.quorum) {
    blockers.push(`支撑设备 ${supportStations.length} 台少于法定 quorum=${profile.quorum}`);
  }
  const pairTravelMax = maxPairTravel(supportStations.map(id => stationById.get(id)!).filter(Boolean),
    analysis.rate, profile.speed);

  const latestDeclaration = new Map<string, DeclarationRecord>();
  for (const declaration of declarations) {
    const current = latestDeclaration.get(declaration.station);
    if (!current || declaration.seq > current.seq) latestDeclaration.set(declaration.station, declaration);
  }

  const checks: StationCoverageCheck[] = [];
  for (const stationId of supportStations) {
    const station = stationById.get(stationId);
    if (!station) continue;
    const check = coverageForStation({
      station,
      declaration: latestDeclaration.get(stationId) ?? null,
      detectionRanges: rangesByStation.get(stationId) ?? [],
      center: center ?? { x: 0, y: 0 },
      rate: analysis.rate,
      profile,
      pairTravelMax,
    });
    checks.push(check);
    if (!check.covered) blockers.push(...check.reasons);
  }

  return {
    candidateId: candidate.id,
    ready: blockers.length === 0,
    blockers,
    checks,
    positionStatus,
    eventCount: events.length,
    linked: candidate.links.length > 0,
    center,
    source: analysis.source,
    profileHash,
  };
}

export function freezeRecordHash(record: Omit<import('./types.js').FreezeRecord, 'recordHash'>): string {
  return digest(record);
}

import type { Point, Profile } from '../capture/schema.js';
import type { Analysis, Event } from '../localize/events.js';

export type CandidateState =
  | 'preliminary'      // 证据不足的初判
  | 'pending-review'   // 有多站证据但定位/合并尚未达标，待核
  | 'bridge-linked'    // 迟到峰把两片候选连成同一鸣叫
  | 'ready'            // 当前声明与证据满足冻结门
  | 'frozen'           // 已冻结，记录不可变
  | 'merged';          // 该候选谱系已并入另一个候选

export interface DeclarationRecord {
  id: string;
  station: string;
  /** 站点本地坐标声明边界（不含） */
  throughLocal: number;
  /** 换算到公共采样轴后的边界：throughLocal - station.offset */
  publicThrough: number;
  offset: number;
  /** 所属更新的动作序号 */
  seq: number;
  updateId: string;
  at: number | null;
  note?: string;
}

export interface StoredBlock {
  id: string;
  updateId: string;
  seq: number;
  station: string;
  start: number;
  pcm: (number | null)[];
  sha256: string;
}

export interface TrailPoint {
  seq: number;
  eventIds: string[];
  status: string;
  state: CandidateState;
  x: number | null;
  y: number | null;
  source: string;
}

export interface BridgePeak {
  station: string;
  eventId: string;
  peak: number;
  centerHz: number | null;
  peakEnergy: number;
}

export interface BridgeLink {
  id: string;
  seq: number;
  /** 合并后保留的候选 */
  survivorId: string;
  /** 被并入的候选（可能与 survivor 相同：同一候选吸收新事件片） */
  absorbedId: string;
  fromEvent: string;
  toEvent: string;
  gapSamples: number;
  sharedStations: string[];
  positionDistance: number | null;
  bridgePeak: BridgePeak | null;
  evidence: string;
}

export interface CandidateRecord {
  id: string;
  label: string | null;
  firstSeq: number;
  lastSeq: number;
  state: CandidateState;
  /** 当前分析中构成该候选的事件（桥接后可有多片） */
  eventIds: string[];
  /** 最近一次归并使用的公共时间范围与设备集合 */
  range: { start: number; end: number };
  stations: string[];
  position: Point | null;
  status: string;
  links: string[];
  mergedInto: string | null;
  frozenId: string | null;
  trail: TrailPoint[];
}

export interface StationCoverageCheck {
  station: string;
  offset: number;
  declarationId: string | null;
  declaredSeq: number | null;
  throughLocal: number | null;
  declaredPublicThrough: number | null;
  /** 候选位置到该站的传播样本数（ceil(距离*rate/speed)） */
  travelSamples: number;
  /** 由各片检测反推的声源端最晚样本 */
  sourceEndEstimate: number;
  /** 分析窗/互相关余量（样本） */
  windowPad: number;
  /** 采样钟换算余量（样本） */
  clockGuard: number;
  /** 冻结要求该站公共轴覆盖到的最晚样本 */
  requiredPublicEnd: number;
  margin: number | null;
  covered: boolean;
  reasons: string[];
}

export interface FreezeDecision {
  candidateId: string;
  ready: boolean;
  blockers: string[];
  checks: StationCoverageCheck[];
  positionStatus: string;
  eventCount: number;
  linked: boolean;
  center: Point | null;
  source: string;
  profileHash: string;
}

export interface FreezeRecord {
  id: string;
  candidateId: string;
  seq: number;
  at: number | null;
  studyId: string;
  rate: number;
  length: number;
  source: string;
  profileHash: string;
  decision: FreezeDecision;
  candidate: {
    id: string;
    state: CandidateState;
    eventIds: string[];
    range: { start: number; end: number };
    stations: string[];
    position: Point | null;
    links: string[];
  };
  /** 冻结时点的完整事件证据（时差、闭环、定位） */
  events: Event[];
  episode: {
    id: string;
    state: string;
    events: string[];
    center: Point | null;
    radius: number | null;
  } | null;
  /** 冻结时值班台已知的全部站点承诺（当时各站声明快照） */
  declarations: DeclarationRecord[];
  /** 各设备样本指纹，支撑记录可复算 */
  stationFingerprints: Record<string, string>;
  blocks: { id: string; station: string; start: number; sha256: string }[];
  recordHash: string;
}

export interface Association {
  type: 'declaration' | 'freeze' | 'candidate' | 'review';
  id: string;
  relation: string;
}

export interface AnomalyRecord {
  id: string;
  seq: number;
  at: number | null;
  kind: 'supplement-inside-declaration';
  title: string;
  detail: string;
  station: string;
  blockId: string;
  blockSha256: string;
  range: { start: number; end: number };
  declarationId: string;
  declarationPublicThrough: number;
  associations: Association[];
  reviewId: string;
  status: 'open' | 'reviewed';
}

export interface ReviewFinding {
  kind: 'freeze-replay' | 'position-compare' | 'new-candidate' | 'comparison' | 'integrity';
  subject?: string;
  detail: string;
  ok: boolean;
}

export interface ReviewRecord {
  id: string;
  anomalyId: string;
  kind: 'independent-review';
  status: 'open' | 'reviewed';
  openedSeq: number;
  conductedSeq: number | null;
  profileHash: string | null;
  findings: ReviewFinding[];
  conclusion: string | null;
  recordHash: string;
}

export interface LogEntry {
  index: number;
  actionSeq: number;
  at: number | null;
  kind: string;
  title: string;
  detail: string | null;
  prevHash: string;
  hash: string;
}

export interface UpdateRecord {
  id: string;
  seq: number;
  at: number | null;
  kind: string;
}

export interface DeskState {
  version: 1;
  deskId: string;
  study: { id: string; rate: number; length: number; stations: import('../capture/schema.js').Station[] };
  profile: Profile;
  profileHash: string;
  actionSeq: number;
  blocks: StoredBlock[];
  declarations: DeclarationRecord[];
  updates: UpdateRecord[];
  candidates: CandidateRecord[];
  links: BridgeLink[];
  freezes: FreezeRecord[];
  anomalies: AnomalyRecord[];
  reviews: ReviewRecord[];
  log: LogEntry[];
  chainHead: string;
}

export interface StageVerdict {
  seq: number;
  updateId: string;
  at: number | null;
  kind: string;
  source: string;
  summary: ReturnType<typeof import('../localize/events.js').summary>;
  candidates: CandidateRecord[];
  newLinks: BridgeLink[];
  readiness: FreezeDecision[];
  anomalies: AnomalyRecord[];
  reviews: ReviewRecord[];
  chainValid: boolean;
}

export interface ComparisonRow {
  candidateId: string;
  state: CandidateState;
  frozenId: string | null;
  eventRows: {
    eventId: string;
    found: boolean;
    status: string;
    x: number | null;
    y: number | null;
    rms: number | null;
  }[];
  episode: { id: string; state: string; x: number | null; y: number | null } | null;
  positionDistance: number | null;
  agrees: boolean;
  mergeMatchesEpisode: boolean;
}

export interface ComparisonReport {
  source: string;
  profileHash: string;
  toleranceMeters: number;
  rows: ComparisonRow[];
  unmatchedOneShotEvents: string[];
  oneShotEvents: { id: string; status: string; x: number | null; y: number | null }[];
  summary: {
    candidates: number;
    matched: number;
    agreeing: number;
    frozen: number;
    mergeEquivalent: number;
    unmatched: number;
  };
}

export type { Analysis };

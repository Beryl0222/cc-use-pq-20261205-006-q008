import { readCapture, type Block, type Station } from '../src/capture/schema.js';
import type { UpdateInput } from '../src/intake/schema.js';

/**
 * 增量上传验收场景：两组设备（西侧 alder/willow、东侧 maple/oak）交错上传一段横跨
 * 两块传输边界的长鸣句；随后是错开的站点声明、一段合规晚到录音与一段违反原声明的补报。
 * 全部声音为虚构合成信号，参数与既有 field fixture 同一合成口径。
 */
export const stagedRate = 4000;
export const stagedLength = 8192;

export const stagedStations: Station[] = [
  { id: 'alder', x: 0, y: 0, offset: 4, gain: 1, region: 'west' },
  { id: 'willow', x: 0, y: 26, offset: -3, gain: 1, region: 'west' },
  { id: 'maple', x: 28, y: 0, offset: 6, gain: 1, region: 'east' },
  { id: 'oak', x: 28, y: 26, offset: 1, gain: 1, region: 'east' },
];

export const stagedProfileInput = {
  frame: 256, hop: 64, low: 390, high: 1450, quorum: 3, minCoverage: .75,
  energyRatio: 5, absoluteFloor: .00018, mergeGap: 128, minimumFrames: 2,
  speed: 343, minimumPairs: 3, maximumResidual: 3.5, ambiguityLoss: .32, separation: 9,
  episodeGap: 500,
  search: { west: 0, east: 28, south: 0, north: 26, step: 1, closures: [] as {
    west: number; east: number; south: number; north: number }[] },
};

export const stagedStudyJson = {
  id: 'staged-chorus-study',
  rate: stagedRate,
  length: stagedLength,
  stations: stagedStations,
};

function noise(seed: number) {
  let value = seed >>> 0;
  return () => {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0;
    return ((value >>> 8) / 0xffffff) * 2 - 1;
  };
}

function chirp(t: number, variant: number): number {
  if (t < 0 || t >= 640) return 0;
  const scale = Math.sin(Math.PI * t / 640) ** 2;
  const c = 2 * Math.PI * ((430 + variant % 53) * t / stagedRate + 2.2 * t * t / (stagedRate * 2));
  const upper = 2 * Math.PI * (1100 * t / stagedRate + 1.6 * t * t / (stagedRate * 2));
  return scale * (Math.sin(c) * .75
    + Math.sin(upper + .25) * .19
    + Math.sin(2 * Math.PI * 768 * t / stagedRate) * .13);
}

/** 横跨传输缝的长鸣句：首音节在 b1 尾部，900 样本后的强峰在 b2。 */
function bridgePhrase(u: number): number {
  let value = 0;
  if (u >= 0 && u < 640) value += chirp(u, 5);
  if (u >= 900 && u < 1540) value += chirp(u - 900, 9) * 1.15;
  return value;
}

interface CallSpec {
  id: string; emit: number; x: number; y: number; length: number; fn: (u: number) => number;
}

const calls: CallSpec[] = [
  { id: 'C1-dawn', emit: 620, x: 8, y: 11, length: 640, fn: u => chirp(u, 17) },
  { id: 'C2-bridge', emit: 1900, x: 14, y: 13, length: 1540, fn: bridgePhrase },
  { id: 'C3-compliant-late', emit: 5000, x: 2, y: 24, length: 640, fn: u => chirp(u, 31) },
  { id: 'C4-hidden-supplement', emit: 6300, x: 22, y: 10, length: 640, fn: u => chirp(u, 41) },
];

// 与原型调参一致的每站噪声种子。
const noiseSeeds: Record<string, number> = { alder: 27, willow: 34, maple: 41, oak: 48 };

function buildMasters(): Record<string, number[]> {
  const masters: Record<string, number[]> = {};
  for (const mic of stagedStations) {
    const sample = new Array<number>(stagedLength).fill(0);
    const next = noise(noiseSeeds[mic.id]);
    for (let t = 0; t < stagedLength; t++) sample[t] = Math.round(next() * 45);
    for (const call of calls) {
      const travel = Math.round(Math.hypot(call.x - mic.x, call.y - mic.y) * stagedRate / stagedProfileInput.speed);
      for (let u = 0; u < call.length; u++) {
        const index = call.emit + travel + u;
        if (index >= 0 && index < stagedLength) {
          sample[index] = Math.round(sample[index] + 12000 * call.fn(u));
        }
      }
    }
    masters[mic.id] = sample;
  }
  return masters;
}

const masters = buildMasters();

function sliceBlock(station: string, p0: number, p1: number): Block {
  const mic = stagedStations.find(row => row.id === station)!;
  return { station, start: mic.offset + p0, pcm: masters[station].slice(p0, p1) };
}

export interface StagedWorld {
  studyJson: typeof stagedStudyJson;
  profileJson: typeof stagedProfileInput;
  updates: UpdateInput[];
  fullCaptureJson: ReturnType<typeof readCapture>;
  expected: {
    middleUpdate: string;
    bridgeUpdate: string;
    c1Event: string;
    c2TailEvent: string;
    c2PeakEvent: string;
    lateEvent: string;
    hiddenEvent: string;
    c1Position: { x: number; y: number };
    c2Position: { x: number; y: number };
    candidates: { c1: string; c2: string; absorbed: string; late: string; hidden: string };
    declarations: Record<string, { id: string; throughLocal: number; publicThrough: number }>;
  };
}

export function buildStagedWorld(): StagedWorld {
  const updates: UpdateInput[] = [
    { id: 'u01-alder-b1', at: 10, kind: 'upload', blocks: [sliceBlock('alder', 0, 2400)], declarations: [] },
    { id: 'u02-maple-b1', at: 20, kind: 'upload', blocks: [sliceBlock('maple', 0, 2400)], declarations: [] },
    { id: 'u03-willow-b1', at: 30, kind: 'upload', blocks: [sliceBlock('willow', 0, 2400)], declarations: [] },
    { id: 'u04-oak-b1', at: 40, kind: 'upload', blocks: [sliceBlock('oak', 0, 2400)], declarations: [] },
    { id: 'u05-alder-b2', at: 50, kind: 'upload', blocks: [sliceBlock('alder', 2464, 4928)], declarations: [] },
    { id: 'u06-oak-b2', at: 60, kind: 'upload', blocks: [sliceBlock('oak', 2464, 4928)], declarations: [] },
    { id: 'u07-willow-b2', at: 70, kind: 'upload', blocks: [sliceBlock('willow', 2464, 4928)], declarations: [] },
    { id: 'u08-maple-b2', at: 80, kind: 'upload', blocks: [sliceBlock('maple', 2464, 4928)], declarations: [] },
    {
      id: 'u09-decl-alder', at: 90, kind: 'declaration', blocks: [],
      declarations: [{ id: 'decl-alder-1', station: 'alder', through: 4932 }],
    },
    {
      id: 'u10-decl-maple', at: 100, kind: 'declaration', blocks: [],
      declarations: [{ id: 'decl-maple-1', station: 'maple', through: 7206 }],
    },
    {
      id: 'u11-decl-willow', at: 110, kind: 'declaration', blocks: [],
      declarations: [{ id: 'decl-willow-1', station: 'willow', through: 4925 }],
    },
    {
      id: 'u12-decl-oak', at: 120, kind: 'declaration', blocks: [],
      declarations: [{ id: 'decl-oak-1', station: 'oak', through: 4929 }],
    },
    {
      id: 'u13-willow-late', at: 130, kind: 'late',
      note: 'willow 补送一段延迟到达的录音，时间范围在本站最新声明边界 4928 之后',
      blocks: [sliceBlock('willow', 5000, 5700)], declarations: [],
    },
    {
      id: 'u14-maple-supplement', at: 140, kind: 'supplement',
      note: 'maple 复核发现已声明范围 [0,7200] 内漏报一段，现补报 [6100,7200]',
      blocks: [sliceBlock('maple', 6100, 7200)], declarations: [],
    },
  ];

  const fullCaptureJson = readCapture({
    ...stagedStudyJson,
    blocks: updates.flatMap(update => update.blocks),
  });

  return {
    studyJson: stagedStudyJson,
    profileJson: stagedProfileInput,
    updates,
    fullCaptureJson,
    expected: {
      middleUpdate: 'u04-oak-b1',
      bridgeUpdate: 'u08-maple-b2',
      c1Event: 'call-alder-704',
      c2TailEvent: 'call-alder-2048',
      c2PeakEvent: 'call-alder-2944',
      lateEvent: 'call-willow-4992',
      hiddenEvent: 'call-maple-6336',
      c1Position: { x: 8, y: 11 },
      c2Position: { x: 14, y: 13 },
      candidates: { c1: 'cand-01', c2: 'cand-02', absorbed: 'cand-03', late: 'cand-04', hidden: 'cand-05' },
      declarations: {
        alder: { id: 'decl-alder-1', throughLocal: 4932, publicThrough: 4928 },
        maple: { id: 'decl-maple-1', throughLocal: 7206, publicThrough: 7200 },
        willow: { id: 'decl-willow-1', throughLocal: 4925, publicThrough: 4928 },
        oak: { id: 'decl-oak-1', throughLocal: 4929, publicThrough: 4928 },
      },
    },
  };
}

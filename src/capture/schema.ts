export class InputError extends Error {
  constructor(readonly field: string, reason: string) {
    super(`${field}：${reason}`);
  }
}

export type RecordValue = Record<string, unknown>;

export function object(value: unknown, field: string): RecordValue {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InputError(field, '应为对象');
  }
  return value as RecordValue;
}

export function array(value: unknown, field: string, min: number, max: number): unknown[] {
  if (!Array.isArray(value) || value.length < min || value.length > max) {
    throw new InputError(field, `需要 ${min} 至 ${max} 项`);
  }
  return value;
}

export function real(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new InputError(field, `需要 ${min} 至 ${max} 之间的有限数字`);
  }
  return value === 0 ? 0 : value;
}

export function integer(value: unknown, field: string, min: number, max: number): number {
  const result = real(value, field, min, max);
  if (!Number.isInteger(result)) {
    throw new InputError(field, '需要整数');
  }
  return result;
}

export function identifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(value)) {
    throw new InputError(field, '需要由字母、数字、下划线或连字符组成的标识');
  }
  return value;
}

export function expect(value: boolean, field: string, reason: string): asserts value {
  if (!value) throw new InputError(field, reason);
}

export interface Point { x: number; y: number }

export interface Station extends Point {
  id: string;
  offset: number;
  gain: number;
  region: string;
}

export interface Block {
  station: string;
  start: number;
  pcm: (number | null)[];
}

export interface Capture {
  id: string;
  rate: number;
  length: number;
  stations: Station[];
  blocks: Block[];
}

export interface SearchArea {
  west: number;
  east: number;
  south: number;
  north: number;
  step: number;
  closures: { west: number; east: number; south: number; north: number }[];
}

export interface Profile {
  frame: number;
  hop: number;
  low: number;
  high: number;
  quorum: number;
  minCoverage: number;
  energyRatio: number;
  absoluteFloor: number;
  mergeGap: number;
  minimumFrames: number;
  speed: number;
  minimumPairs: number;
  maximumResidual: number;
  ambiguityLoss: number;
  separation: number;
  episodeGap: number;
  search: SearchArea;
}

export function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function point(value: unknown, path: string): Point {
  const v = object(value, path);
  return {
    x: real(v.x, path + '.x', -10000, 10000),
    y: real(v.y, path + '.y', -10000, 10000),
  };
}

export function readStation(value: unknown, index: number): Station {
  const path = `stations[${index}]`;
  const v = object(value, path);
  return {
    ...point(v, path),
    id: identifier(v.id, path + '.id'),
    region: identifier(v.region, path + '.region'),
    offset: integer(v.offset ?? 0, path + '.offset', -32768, 32768),
    gain: real(v.gain ?? 1, path + '.gain', .01, 100),
  };
}

export function readBlock(value: unknown, index: number, length: number): Block {
  const path = `blocks[${index}]`;
  const v = object(value, path);
  return {
    station: identifier(v.station, path + '.station'),
    start: integer(v.start, path + '.start', -32768, length + 32768),
    pcm: array(v.pcm, path + '.pcm', 1, length).map((item, i) =>
      item === null ? null : integer(item, path + `.pcm[${i}]`, -32768, 32767)),
  };
}

export function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function readCapture(value: unknown): Capture {
  const v = object(value, 'capture');
  const rate = integer(v.rate, 'rate', 1000, 48000);
  const length = integer(v.length, 'length', 256, Math.min(1000000, rate * 60));
  const stations = array(v.stations, 'stations', 2, 16).map((stationValue, i) => readStation(stationValue, i)).sort((a,b) => compareIds(a.id,b.id));
  const ids = new Set(stations.map(mic => mic.id));
  expect(ids.size === stations.length, 'stations', '设备编号重复');
  expect(length * stations.length <= 4_000_000, 'length', '设备与采样点组合超出上限');
  const blocks = array(v.blocks, 'blocks', 1, 256).map((raw, i) => readBlock(raw, i, length));
  let received = 0;
  for (const entry of blocks) {
    expect(ids.has(entry.station), 'blocks.station', '数据来自未登记设备 ' + entry.station);
    received += entry.pcm.length;
    expect(received <= 6_000_000, 'blocks.pcm', '累计输入超出上限');
  }
  return {id: identifier(v.id,'id'), rate, length, stations, blocks};
}

function rectangle(value: unknown, path: string): Omit<SearchArea, 'step' | 'closures'> {
  const v = object(value, path);
  const box = {
    west: real(v.west, path + '.west', -10000, 10000),
    east: real(v.east, path + '.east', -10000, 10000),
    south: real(v.south, path + '.south', -10000, 10000),
    north: real(v.north, path + '.north', -10000, 10000),
  };
  expect(box.west <= box.east && box.south <= box.north, path, '边界顺序不正确');
  return box;
}

export function area(value: unknown): SearchArea {
  const v = object(value, 'search');
  const bounds = rectangle(v, 'search');
  const step = real(v.step, 'search.step', .25, 1000);
  const nx = 1 + Math.floor((bounds.east - bounds.west) / step + 1e-10);
  const ny = 1 + Math.floor((bounds.north - bounds.south) / step + 1e-10);
  expect(nx * ny <= 45000, 'search.step', '网格超出 45000 点');
  const closures = array(v.closures ?? [], 'search.closures', 0, 32)
    .map((entry,i)=>rectangle(entry,`search.closures[${i}]`))
    .sort((a,b)=>a.west-b.west || a.south-b.south || a.east-b.east || a.north-b.north);
  return {...bounds, step, closures};
}

export function readProfile(value: unknown, input: Pick<Capture, 'length' | 'rate' | 'stations'>): Profile {
  const v = object(value, 'profile');
  const frame = integer(v.frame ?? 256, 'frame', 64, 2048);
  expect((frame & (frame - 1)) === 0, 'frame', '需要 2 的整数次幂');
  expect(frame <= input.length, 'frame', '窗长超过采集长度');
  const low = real(v.low ?? 350,'low',1,input.rate / 2);
  const high = real(v.high ?? 1300,'high',low,input.rate / 2);
  expect(high - low >= input.rate / frame, 'high', '频带须覆盖至少一个频率间隔');
  const quorum = integer(v.quorum ?? 3, 'quorum', 2, input.stations.length);
  return {
    frame,
    hop: integer(v.hop ?? frame/4, 'hop', Math.floor(frame/16), frame),
    low, high, quorum,
    minCoverage: real(v.minCoverage ?? .8, 'minCoverage', .5, 1),
    energyRatio: real(v.energyRatio ?? 6, 'energyRatio', 1.01, 1000),
    absoluteFloor: real(v.absoluteFloor ?? 1e-5, 'absoluteFloor', 1e-12, 1),
    mergeGap: integer(v.mergeGap ?? frame/2, 'mergeGap', 0, input.rate),
    minimumFrames: integer(v.minimumFrames ?? 2, 'minimumFrames', 1, 32),
    speed: real(v.speed ?? 343, 'speed', 290, 400),
    minimumPairs: integer(v.minimumPairs ?? 3, 'minimumPairs', 1, 120),
    maximumResidual: real(v.maximumResidual ?? 3, 'maximumResidual', .1, 64),
    ambiguityLoss: real(v.ambiguityLoss ?? 1.5,'ambiguityLoss',0,1000),
    separation: real(v.separation ?? 10,'separation',.25,10000),
    episodeGap: integer(v.episodeGap ?? input.rate / 2,'episodeGap',0,input.rate * 5),
    search: area(v.search),
  };
}

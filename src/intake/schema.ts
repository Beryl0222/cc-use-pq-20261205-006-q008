import {
  array, compareIds, expect, identifier, integer, object, readBlock, readStation,
  type Block, type Station,
} from '../capture/schema.js';

/**
 * 增量值班台的学习对象：只登记设备与公共时间轴，录音块随更新逐批到达。
 * 公共采样索引约定与采集文件一致：设备局部编号 L 对应公共索引 P = L - station.offset。
 */
export interface StudySpec {
  id: string;
  rate: number;
  length: number;
  stations: Station[];
}

export type UpdateKind = 'upload' | 'declaration' | 'late' | 'supplement' | 'note';

export interface DeclarationInput {
  id?: string;
  station: string;
  /** 站点本地采样坐标上的声明边界（不含）；公共边界 = through - offset */
  through: number;
  at?: number;
  note?: string;
}

export interface UpdateInput {
  id: string;
  at?: number;
  kind: UpdateKind;
  note?: string;
  blocks: Block[];
  declarations: DeclarationInput[];
}

export function readStudy(value: unknown): StudySpec {
  const v = object(value, 'study');
  const id = identifier(v.id, 'study.id');
  const rate = integer(v.rate, 'study.rate', 1000, 48000);
  const length = integer(v.length, 'study.length', 256, 1_000_000);
  const stations = array(v.stations, 'study.stations', 2, 16)
    .map((row, i) => readStation(row, i))
    .sort((a, b) => compareIds(a.id, b.id));
  expect(new Set(stations.map(station => station.id)).size === stations.length,
    'study.stations', '设备编号重复');
  expect(length * stations.length <= 4_000_000, 'study.length', '设备与采样点组合超出上限');
  return { id, rate, length, stations };
}

const KINDS: readonly UpdateKind[] = ['upload', 'declaration', 'late', 'supplement', 'note'];

export function readUpdate(value: unknown, study: StudySpec): UpdateInput {
  const v = object(value, 'update');
  const id = identifier(v.id, 'update.id');
  const at = v.at === undefined ? undefined : integer(v.at, 'update.at', 0, 1_000_000_000);
  const kindRaw = v.kind ?? 'upload';
  expect(typeof kindRaw === 'string' && KINDS.includes(kindRaw as UpdateKind),
    'update.kind', '未知更新类型 ' + String(kindRaw));
  const kind = kindRaw as UpdateKind;
  const note = v.note === undefined ? undefined : typeof v.note === 'string' ? v.note.slice(0, 2000)
    : (() => { throw new Error('update.note：应为字符串'); })();
  const ids = new Set(study.stations.map(station => station.id));

  const blocks = v.blocks === undefined ? [] : array(v.blocks, 'update.blocks', 0, 256)
    .map((raw, i) => readBlock(raw, i, study.length));
  for (const block of blocks) {
    expect(ids.has(block.station), 'update.blocks', '数据来自未登记设备 ' + block.station);
  }

  const declarations = v.declarations === undefined ? [] : array(v.declarations, 'update.declarations', 0, 16)
    .map((raw, i) => {
      const path = `update.declarations[${i}]`;
      const row = object(raw, path);
      const station = identifier(row.station, path + '.station');
      expect(ids.has(station), path + '.station', '声明来自未登记设备 ' + station);
      const through = integer(row.through, path + '.through', -100_000, 200_000);
      const declAt = row.at === undefined ? at : integer(row.at, path + '.at', 0, 1_000_000_000);
      const declId = row.id === undefined ? undefined : identifier(row.id, path + '.id');
      const declNote = row.note === undefined ? undefined : String(row.note).slice(0, 2000);
      return { id: declId, station, through, at: declAt, note: declNote };
    });
  expect(blocks.length + declarations.length > 0 || kind === 'note',
    'update', '更新至少包含录音块或站点声明');
  return { id, at, kind, note, blocks, declarations };
}

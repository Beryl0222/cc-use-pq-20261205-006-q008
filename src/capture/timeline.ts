import { createHash } from 'node:crypto';
import { compareIds, type Capture, type Station, InputError } from './schema.js';

export interface Channel {
  station: Station;
  samples: Float64Array;
  valid: Uint8Array;
  known: number;
  duplicated: number;
  clipped: number;
  discarded: number;
  fingerprint: string;
}

export interface Window {
  values: Float64Array;
  mask: Uint8Array;
  length: number;
  known: number;
  coverage: number;
  clipped: number;
  mean: number;
  rms: number;
}

export interface Gap { start: number; end: number }

export function extract(channel: Channel, start: number, length: number): Window {
  const values = new Float64Array(length);
  const mask = new Uint8Array(length);
  let known = 0, clipped = 0, sum = 0, squares = 0;
  const from = Math.max(0, start);
  const to = Math.min(channel.samples.length, start + length);
  for (let sample = from; sample < to; sample++) {
    if (!channel.valid[sample]) continue;
    const offset = sample - start;
    const value = channel.samples[sample];
    values[offset] = value;
    mask[offset] = 1;
    known++;
    clipped += Number(Math.abs(value / channel.station.gain) >= 32767 / 32768);
    sum += value;
    squares += value * value;
  }
  const mean = known ? sum / known : 0;
  return {values, mask, length, known, coverage: known / length, clipped,
    mean, rms: known ? Math.sqrt(Math.max(0,squares / known - mean ** 2)) : 0};
}

export function gaps(channel: Channel, start = 0, end = channel.valid.length): Gap[] {
  const output: Gap[] = [];
  let cursor = Math.max(0, start);
  end = Math.min(end, channel.valid.length);
  while (cursor < end) {
    if (channel.valid[cursor]) {
      cursor++;
      continue;
    }
    const from = cursor++;
    while (cursor < end && !channel.valid[cursor]) cursor++;
    output.push({start: from, end: cursor});
  }
  return output;
}

function fingerprint(samples: Int16Array, mask: Uint8Array): string {
  const content = Buffer.alloc(mask.length * 3);
  for (let i=0; i<mask.length; i++) {
    content[3*i] = mask[i];
    content.writeInt16LE(samples[i], 3*i+1);
  }
  return createHash('sha256').update(content).digest('hex');
}

export class Timeline {
  readonly channels: readonly Channel[];
  private readonly byId: ReadonlyMap<string, Channel>;
  readonly signature: string;

  constructor(readonly capture: Capture) {
    const channels = capture.stations.map(station => {
      const integer = new Int16Array(capture.length);
      const valid = new Uint8Array(capture.length);
      let known = 0, duplicated = 0, clipped = 0, discarded = 0;
      for (const block of capture.blocks) {
        if (block.station !== station.id) continue;
        const start = block.start - station.offset;
        for (let i = 0; i < block.pcm.length; i++) {
          const sample = block.pcm[i];
          const pos = start + i;
          if (sample === null) continue;
          if (pos < 0 || pos >= capture.length) {
            discarded++;
            continue;
          }
          if (valid[pos]) {
            if (integer[pos] !== sample) {
              throw new InputError('blocks', `设备 ${station.id} 在公共采样点 ${pos} 收到冲突数据`);
            }
            duplicated++;
            continue;
          }
          integer[pos] = sample;
          valid[pos] = 1;
          known++;
          clipped += Number(Math.abs(sample) >= 32767);
        }
      }
      const samples = Float64Array.from(integer, v=>v * station.gain / 32768);
      return {station, samples, valid, known, duplicated, clipped, discarded,
        fingerprint: fingerprint(integer, valid)};
    }).sort((a,b)=>compareIds(a.station.id,b.station.id));
    this.channels = channels;
    this.byId = new Map(channels.map(channel=>[channel.station.id,channel]));
    this.signature = createHash('sha256').update(JSON.stringify({
      id: capture.id, rate: capture.rate, length: capture.length,
      formats: channels.map(channel=>({station:channel.station,samples:channel.fingerprint})),
    })).digest('hex');
  }

  channel(id: string): Channel {
    const result = this.byId.get(id);
    if (!result) throw new InputError('station', '未知设备 ' + id);
    return result;
  }

  inventory() {
    return this.channels.map(channel=>{
      const missing = gaps(channel);
      return {
        id: channel.station.id, region: channel.station.region,
        known: channel.known, total: this.capture.length,
        duplicated: channel.duplicated, clipped: channel.clipped, discarded: channel.discarded,
        gapCount: missing.length,
        longestGap: missing.reduce((largest,gap)=>Math.max(largest,gap.end-gap.start),0),
        sampleHash: channel.fingerprint,
      };
    });
  }

  windowSummary(id:string, start:number, length:number) {
    const channel=this.channel(id);
    const window=extract(channel,start,length);
    return {
      station:id,start,length,coverage:window.coverage,mean:window.mean,rms:window.rms,
      clipped:window.clipped,gaps:gaps(channel,start,start+length),
    };
  }
}

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readCapture,readProfile } from '../src/capture/schema.js';
import { Timeline,extract,gaps } from '../src/capture/timeline.js';
import { surveyCoverage,recurringGaps } from '../src/capture/coverage.js';
import { fft,hanning,bandStatistics,quantile,transformed } from '../src/signal/spectrum.js';
import { measureDelay } from '../src/signal/delay.js';
import { scan,summarizeScan } from '../src/signal/detection.js';
import { bandDetail,detectionDetails,noiseOverview,spectrogram } from '../src/signal/inspection.js';
import { buildCapture,field,profileInput,chirps } from './fixture.js';

test('时钟偏移归一、补发识别、传输顺序不影响采集摘要',()=>{
  const raw=buildCapture();
  const first=raw.blocks[0];
  raw.blocks.push({station:first.station,start:first.start+40,pcm:first.pcm.slice(40,140)});
  const original=new Timeline(readCapture(raw));
  const reversed=new Timeline(readCapture({...raw,blocks:[...raw.blocks].reverse(),stations:[...raw.stations].reverse()}));
  assert.equal(original.signature,reversed.signature);
  assert.equal(original.channel(first.station).duplicated,100);
  assert.equal(original.channel(first.station).known,raw.length);
  assert.equal(original.channel(first.station).samples[40],first.pcm[40]!/32768);
  assert.deepEqual(reversed.inventory(),original.inventory());
  const conflict={station:first.station,start:first.start+40,pcm:[first.pcm[40]===1 ? 2:1]};
  assert.throws(()=>new Timeline(readCapture({...raw,blocks:[...raw.blocks,conflict]})),/收到冲突数据/);
});

test('收到零采样保持实测身份，文件末尾外的数据不能进入时间线',()=>{
  const raw=buildCapture({gaps:[{station:'pine',from:10,to:12}]});
  const pine=raw.blocks.find(block=>block.station==='pine')!;
  pine.pcm[9]=0;
  raw.blocks.push({station:'pine',start:pine.start-1,pcm:[100]});
  const timeline=new Timeline(readCapture(raw));
  const channel=timeline.channel('pine');
  const summary=extract(channel,8,6);
  assert.equal(channel.discarded,1);
  assert.equal(summary.known,4);
  assert.equal(summary.values[1],0);
  assert.equal(summary.mask[1],1);
  assert.equal(summary.mask[2],0);
  assert.equal(summary.coverage,4/6);
  assert.deepEqual(gaps(channel,0,100),[{start:10,end:12}]);
  assert.deepEqual(timeline.windowSummary('pine',8,6).gaps,[{start:10,end:12}]);
  assert.throws(()=>timeline.channel('unknown'),/未知设备/);
});

test('合同拒绝非法设备、范围、采样值和关联缺口',()=>{
  const raw=buildCapture();
  assert.throws(()=>readCapture({...raw,rate:900}),/rate/);
  assert.throws(()=>readCapture({...raw,stations:[raw.stations[0],raw.stations[0]]}),/设备编号重复/);
  assert.throws(()=>readCapture({...raw,blocks:[{station:'unknown',start:0,pcm:[0]}]}),/未登记设备/);
  assert.throws(()=>readCapture({...raw,blocks:[{station:'pine',start:0,pcm:[3.14]}]}),/整数/);
  assert.throws(()=>readCapture({...raw,blocks:[{station:'pine',start:0,pcm:[32768]}]}),/32767/);
  const input=readCapture(raw);
  const config=profileInput();
  assert.throws(()=>readProfile({...config,frame:192},input),/整数次幂/);
  assert.throws(()=>readProfile({...config,low:1960,high:1964},input),/频率间隔/);
  assert.throws(()=>readProfile({...config,search:{...config.search,west:40}},input),/边界顺序/);
  assert.throws(()=>readProfile({...config,search:{...config.search,east:5000,step:.25}},input),/45000/);
});

test('FFT 往返复原信号，单频正好落入频带时保留能量',()=>{
  const size=128;
  const raw=Float64Array.from({length:size},(_,i)=>.7*Math.cos(2*Math.PI*12*i/size)+.3*Math.sin(2*Math.PI*4*i/size));
  const transformedSignal=transformed(raw);
  const directEnergy=raw.reduce((sum,n)=>sum+n*n,0);
  const spectral=transformedSignal.real.reduce((sum,n,i)=>sum+n*n+transformedSignal.imaginary[i]**2,0);
  assert.ok(Math.abs(directEnergy-spectral/size)<1e-10);
  fft(transformedSignal.real,transformedSignal.imaginary,true);
  assert.ok(raw.every((sample,i)=>Math.abs(sample-transformedSignal.real[i])<1e-12));
  assert.ok(transformedSignal.imaginary.every(value=>Math.abs(value)<1e-12));
  const band=bandStatistics(raw,new Uint8Array(size).fill(1),hanning(size),2048,175,210,0);
  assert.equal(band.peakHz,192);
  assert.ok(band.center!>185 && band.center!<200);
  assert.ok(band.concentration>.6);
  assert.throws(()=>fft(new Float64Array(12),new Float64Array(12)),/长度不匹配/);
  assert.equal(quantile([4,0,2],.25),1);
});

test('时差测量方向与几何差一致，反转设备次序同时反转符号',()=>{
  const {timeline,profile}=field();
  const left=timeline.channel('pine'),right=timeline.channel('ridge');
  const a=measureDelay(left,right,timeline.capture.rate,450,1400,profile);
  const b=measureDelay(right,left,timeline.capture.rate,450,1400,profile);
  const place=chirps[0].position;
  const predicted=(Math.hypot(place.x-right.station.x,place.y-right.station.y)
    -Math.hypot(place.x-left.station.x,place.y-left.station.y))*timeline.capture.rate/profile.speed;
  assert.equal(a.status,'measured');
  assert.equal(b.status,'measured');
  assert.ok(a.primary!.lag>0);
  assert.ok(Math.abs(a.primary!.lag-predicted)<2);
  assert.ok(Math.abs(a.primary!.lag+b.primary!.lag)<1e-8);
  assert.ok(a.weight>0 && a.weight<=1);
  assert.ok(a.alternatives.every(peak=>Math.abs(peak.lag-a.primary!.lag)>=2));
});

test('缺样与物理上不支持的窗分开，单设备停用不能伪造时差',()=>{
  const {timeline,profile}=field({gaps:[{station:'ridge',from:450,to:1600}],mute:['fern']});
  const left=timeline.channel('pine'),right=timeline.channel('ridge');
  const absent=measureDelay(left,right,timeline.capture.rate,450,1300,profile);
  assert.equal(absent.status,'gap');
  assert.equal(absent.primary,null);
  assert.equal(absent.weight,0);
  const short=measureDelay(left,right,timeline.capture.rate,450,128,profile);
  assert.equal(short.status,'unsupported');
  const channel=timeline.channel('fern');
  const quiet=scan(channel,timeline.capture.rate,profile);
  assert.equal(quiet.detections.length,0);
  assert.ok(quiet.background!==null);
  const other=scan(right,timeline.capture.rate,profile);
  assert.ok(other.skipped>=10);
  assert.ok(other.frames.some(row=>row.status==='gap' && row.coverage<.75));
});

test('检测、噪声摘要及频谱按同一采集范围说明依据',()=>{
  const {timeline,profile}=field();
  const mic=timeline.channel('pine');
  const scanned=scan(mic,timeline.capture.rate,profile);
  assert.equal(scanned.detections.length,3);
  const listed=summarizeScan([scanned]);
  assert.equal(listed[0].station,'pine');
  assert.equal(listed[0].detections.length,3);
  const start=scanned.detections[0].start;
  const end=scanned.detections[0].end;
  const detail=detectionDetails(scanned,scanned.detections[0].id)!;
  assert.ok(detail.thresholdFrames.length>=2);
  assert.ok(detail.thresholdFrames.every(row=>row.start>=start && row.end<=end));
  assert.equal(detectionDetails(scanned,'not-present'),null);
  const noise=noiseOverview(mic,256);
  assert.ok(noise.highRms!>noise.quietRms!);
  const spectrum=spectrogram(mic,timeline.capture.rate,profile,{start,end},16,8);
  assert.ok(spectrum.rows.length<=8 && spectrum.rows.length>=2);
  assert.ok(spectrum.rows.every(row=>row.energies.length===16));
  const band=bandDetail(mic,timeline.capture.rate,{start:start+128,end:start+384},390,1450);
  assert.ok(band.concentration>.75);
  assert.ok(band.bandEnergy>.00018);
});

test('共同可用时长低于各设备单独覆盖的简单推断',()=>{
  const {timeline}=field({gaps:[
    {station:'pine',from:0,to:512},{station:'fern',from:256,to:768},
    {station:'ridge',from:1024,to:1500},{station:'brook',from:1024,to:1500},
  ]});
  const result=surveyCoverage(timeline,{width:256,quorum:3,minimumShare:.8});
  assert.equal(result.windows[0].covered,256);
  assert.equal(result.windows[0].status,'full');
  assert.equal(result.windows[1].covered,0);
  assert.equal(result.windows[1].longestShortfall,256);
  assert.equal(result.windows[1].status,'unavailable');
  assert.ok(result.uncovered>=732);
  const groups=recurringGaps(timeline,256);
  assert.deepEqual(groups.windows[1].groups,[{stations:['fern','pine'],samples:256}]);
  assert.deepEqual(groups.windows[4].groups,[{stations:['brook','ridge'],samples:256}]);
  assert.equal(groups.windows[6].affected,0);
});

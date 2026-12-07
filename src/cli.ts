import { graphCheck } from './localize/consistency.js';
import { qualification } from './survey/quality.js';
import { surveyCoverage,recurringGaps } from './capture/coverage.js';
import { compareSoundSpeed,speedOptions,validateReferenceBudget } from './survey/propagation.js';
import { contrast } from './survey/contrasts.js';
import { readFileSync,lstatSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { array,expect,identifier,integer,object,point,readCapture,readProfile,real } from './capture/schema.js';
import { Timeline } from './capture/timeline.js';
import { evaluate,locateEvidence,summary } from './localize/events.js';
import { Search } from './localize/geometry.js';
import { scan } from './signal/detection.js';
import { measureDelay } from './signal/delay.js';
import { bandDetail,detectionDetails,noiseOverview,readRange,spectrogram } from './signal/inspection.js';
import { beaconLocalization,calibrate,calibrationOptions,readBeacons } from './survey/calibration.js';
import { compareProfiles,readLabels,review } from './survey/review.js';
import { dropout,pairAudit } from './survey/sensitivity.js';
import { Archive } from './output/reports.js';
import { eventCsv,readRegions,regional } from './output/tables.js';
import { StagedDesk } from './intake/desk.js';
import { readStudy } from './intake/schema.js';

const commands={
  inspect:'--data FILE',
  qualify:'--data FILE --profile FILE [--share RATE]',
  'check-graph':'--data FILE --profile FILE --event ID [--leave]',
  coverage:'--data FILE [--length N --quorum N --share RATE]',
  gaps:'--data FILE [--length N]',
  'sound-speed':'--data FILE --profile FILE --beacons FILE',
  contrast:'--archive DIR --key ID --other ID',
  analyze:'--data FILE --profile FILE [--full]',
  event:'--data FILE --profile FILE --event ID',
  compare:'--data FILE --profiles FILE --labels FILE',
  review:'--data FILE --profile FILE --labels FILE',
  calibrate:'--data FILE --profile FILE --beacons FILE [--reference ID]',
  'check-beacons':'--data FILE --profile FILE --beacons FILE',
  'wave-window':'--data FILE --station ID --start SAMPLE --length N',
  noise:'--data FILE --station ID [--length N]',
  'band-detail':'--data FILE --station ID --start SAMPLE --end SAMPLE --low HZ --high HZ',
  spectrogram:'--data FILE --profile FILE --station ID [--start SAMPLE --end SAMPLE --bands N --limit N]',
  detection:'--data FILE --profile FILE --station ID --event ID',
  delay:'--data FILE --profile FILE --station ID --peer ID --start SAMPLE --length N',
  explain:'--data FILE --profile FILE --event ID --x METERS --y METERS',
  dropout:'--data FILE --profile FILE --event ID [--depth N]',
  'check-pairs':'--data FILE --archive DIR --key ID --event ID',
  save:'--data FILE --profile FILE --archive DIR --key ID',
  read:'--archive DIR --key ID [--full]',
  list:'--archive DIR',
  'compare-reports':'--archive DIR --key ID --other ID',
  regions:'--archive DIR --key ID --regions FILE',
  csv:'--archive DIR --key ID',
  'staged-init':'--desk DIR --study FILE --profile FILE',
  'staged-step':'--desk DIR --update FILE [--profile FILE]',
  'staged-freeze':'--desk DIR --candidate ID',
  'staged-freeze-all':'--desk DIR',
  'staged-show':'--desk DIR --candidate ID',
  'staged-ledger':'--desk DIR',
  'staged-review-run':'--desk DIR --review ID [--profile FILE]',
  'staged-compare':'--desk DIR --data FILE --profile FILE',
} as const;

const defaults={type:'string'} as const;
const options={
  data:defaults,profile:defaults,profiles:defaults,archive:defaults,key:defaults,other:defaults,
  event:defaults,labels:defaults,regions:defaults,beacons:defaults,reference:defaults,
  station:defaults,peer:defaults,start:defaults,end:defaults,length:defaults,bands:defaults,limit:defaults,
  quorum:defaults,share:defaults,low:defaults,high:defaults,x:defaults,y:defaults,depth:defaults,leave:{type:'boolean'},full:{type:'boolean'},help:{type:'boolean'},
  desk:defaults,update:defaults,study:defaults,candidate:defaults,review:defaults,
} as const;
type Key=keyof typeof options;

function jsonFile(file:string):unknown {
  const info=lstatSync(file);
  expect(info.isFile() && !info.isSymbolicLink(),'file','输入必须是普通文件');
  expect(info.size<=48_000_000,'file','文件超过读取上限');
  return JSON.parse(readFileSync(file,'utf8'));
}

function help():string {
  return ['林间晨鸣阵列复核',
    ...Object.entries(commands).map(([cmd,args])=>'  '+cmd+' '+args)].join('\n')+'\n';
}

export function main(args:string[]) {
  const parsed=parseArgs({args,options,allowPositionals:true,strict:true});
  if(parsed.values.help || parsed.positionals[0]==='help' || args.length===0) return help();
  expect(parsed.positionals.length===1,'command','每次执行一个命令');
  const command=parsed.positionals[0] as keyof typeof commands;
  expect(Object.hasOwn(commands,command),'command','未知命令 '+command);
  const names=new Set(commands[command].match(/--[a-z]+/g)?.map(part=>part.slice(2)));
  for(const key of Object.keys(parsed.values)) expect(names.has(key),key,'该命令没有此选项');
  function val(key:Key) {
    const current=parsed.values[key];
    return typeof current==='string'?current:undefined;
  }
  function required(key:Key):string {
    const current=val(key);
    expect(Boolean(current),key,'需提供此选项');
    return current!;
  }
  function num(key:Key,fallback?:number) {
    const raw=val(key);
    if(raw===undefined && fallback!==undefined) return fallback;
    expect(Boolean(raw?.trim()),key,'需提供数字');
    const value=Number(raw);
    expect(Number.isFinite(value),key,'需要有限数字');
    return value;
  }
  const archive=()=>new Archive(required('archive'));
  const name=()=>identifier(required('key'),'key');
  if(command==='list') return archive().list();
  if(command==='read') {
    const {entry,content}=archive().get(name());
    return {entry,report:parsed.values.full?content:summary(content)};
  }
  if(command==='compare-reports') return archive().compare(name(),required('other'));
  if(command==='contrast') return contrast(archive().get(name()).content,archive().get(required('other')).content);
  if(command==='regions') return regional(archive().get(name()).content,readRegions(jsonFile(required('regions'))));
  if(command==='csv') return eventCsv(archive().get(name()).content);
  if(command.startsWith('staged-')) {
    const deskDir=required('desk');
    if(command==='staged-init') {
      const study=readStudy(jsonFile(required('study')));
      const stagedProfile=readProfile(jsonFile(required('profile')),study);
      const desk=StagedDesk.initAt(deskDir,study,stagedProfile);
      return {desk:desk.state.deskId,actionSeq:desk.state.actionSeq,stations:study.stations.map(station=>station.id)};
    }
    const desk=StagedDesk.open(deskDir);
    if(command==='staged-step') return desk.ingest(jsonFile(required('update')));
    if(command==='staged-freeze') return desk.freeze(required('candidate'));
    if(command==='staged-freeze-all') {
      const ids=desk.state.candidates.filter(candidate=>!candidate.mergedInto && !candidate.frozenId).map(candidate=>candidate.id);
      return {results:ids.map(id=>desk.freeze(id))};
    }
    if(command==='staged-show') {
      const id=required('candidate');
      const candidate=desk.state.candidates.find(row=>row.id===id);
      expect(Boolean(candidate),'candidate','候选不存在 '+id);
      const freeze=candidate!.frozenId
        ? desk.state.freezes.find(row=>row.id===candidate!.frozenId)??null : null;
      const anomalies=desk.state.anomalies.filter(anomaly=>anomaly.associations.some(link=>link.id===id));
      return {candidate,freeze,anomalies};
    }
    if(command==='staged-ledger') return desk.ledgerView();
    if(command==='staged-review-run') return desk.runReview(required('review'));
    if(command==='staged-compare') {
      const stagedCapture=readCapture(jsonFile(required('data')));
      const stagedProfile=readProfile(jsonFile(required('profile')),stagedCapture);
      return desk.compareWithCapture(stagedCapture,stagedProfile);
    }
  }
  const input=readCapture(jsonFile(required('data')));
  const timeline=new Timeline(input);
  if(command==='inspect') {
    return {capture:input.id,source:timeline.signature,rate:input.rate,length:input.length,devices:timeline.inventory()};
  }
  if(command==='coverage') return surveyCoverage(timeline,{width:num('length',256),quorum:num('quorum',Math.min(3,input.stations.length)),minimumShare:num('share',.8)});
  if(command==='gaps') return recurringGaps(timeline,num('length',256));
  const channel=()=>timeline.channel(required('station'));
  if(command==='wave-window') {
    return timeline.windowSummary(required('station'),integer(num('start'),'start',0,input.length-1),
      integer(num('length'),'length',1,input.length));
  }
  if(command==='noise') return noiseOverview(channel(),num('length',256));
  if(command==='band-detail') {
    return bandDetail(channel(),input.rate,readRange(num('start'),num('end'),input.length),num('low'),num('high'));
  }
  if(command==='check-pairs') return pairAudit(timeline,archive().get(name()).content,required('event'));
  const labels=()=>readLabels(jsonFile(required('labels')),input.length);
  if(command==='compare') {
    const profiles=array(jsonFile(required('profiles')),'profiles',2,6).map((row,i)=>{
      const r=object(row,'profiles['+i+']');
      return {id:identifier(r.id,'profile.id'),profile:readProfile(r.profile,input)};
    });
    return compareProfiles(timeline,profiles,labels());
  }
  const profile=readProfile(jsonFile(required('profile')),input);
  if(command==='calibrate' || command==='check-beacons' || command==='sound-speed') {
    const beacons=readBeacons(jsonFile(required('beacons')),timeline);
    validateReferenceBudget(timeline,profile,beacons);
    if(command==='sound-speed') return compareSoundSpeed(timeline,profile,beacons,speedOptions({}));
    if(command==='check-beacons') return beaconLocalization(timeline,profile,beacons);
    return calibrate(timeline,profile,beacons,calibrationOptions({reference:val('reference')},timeline));
  }
  if(command==='spectrogram') {
    return spectrogram(channel(),input.rate,profile,readRange(num('start',0),num('end',input.length),input.length),
      num('bands',16),num('limit',80));
  }
  if(command==='detection') {
    const result=detectionDetails(scan(channel(),input.rate,profile),required('event'));
    expect(result!==null,'event','没有该设备的检测记录');
    return result;
  }
  if(command==='delay') {
    const left=channel(),right=timeline.channel(required('peer'));
    expect(left!==right,'peer','应选择两个不同设备');
    const start=integer(num('start'),'start',0,timeline.capture.length-64);
    const length=integer(num('length'),'length',64,Math.min(8192,input.length-start));
    return measureDelay(left,right,input.rate,start,length,profile);
  }
  const analysis=evaluate(timeline,profile);
  if(command==='analyze') return parsed.values.full ? analysis:summary(analysis);
  if(command==='save') return {entry:archive().put(name(),analysis),summary:summary(analysis)};
  if(command==='review') return review(analysis,labels());
  if(command==='qualify') return qualification(timeline,analysis,num('share',.7));
  const event=required('event');
  if(command==='check-graph') {
    const record=analysis.events.find(row=>row.id===event);
    expect(Boolean(record),'event','没有该事件');
    return graphCheck(record!,{leavePairs:parsed.values.leave});
  }
  if(command==='dropout') return dropout(timeline,analysis,event,profile,num('depth',1));
  if(command==='explain') {
    const record=analysis.events.find(row=>row.id===event);
    expect(Boolean(record),'event','没有该事件');
    const target=point({x:num('x'),y:num('y')},'candidate');
    return {event,target,source:analysis.source,
      comparison:new Search(input.stations,input.rate,profile).inspect(target,record!.delays)};
  }
  const result=locateEvidence(analysis,event);
  expect(result!==null,'event','没有该事件');
  return result;
}

try {
  const result=main(process.argv.slice(2));
  if(typeof result==='string') process.stdout.write(result);
  else process.stdout.write(JSON.stringify(result,null,2)+'\n');
} catch(error) {
  process.stderr.write((error instanceof Error?error.message:String(error))+'\n');
  process.exitCode=1;
}

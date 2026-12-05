import { compareIds,expect,real } from '../capture/schema.js';
import type { Timeline } from '../capture/timeline.js';
import type { Analysis } from '../localize/events.js';
import { surveyCoverage } from '../capture/coverage.js';
import { quantile } from '../signal/spectrum.js';

export function qualification(timeline:Timeline,report:Analysis,limit=.7) {
  expect(timeline.signature===report.source,'source','报告和采集版本不一致');
  real(limit,'limit',.05,1);
  const channels=new Map(report.channels.map(item=>[item.station,item]));
  const delivery=surveyCoverage(timeline,{width:Math.min(timeline.capture.length,report.profile.frame*4),
    quorum:report.profile.quorum,minimumShare:limit});
  const records=timeline.channels.map(channel=>{
    const id=channel.station.id;
    const sampleCoverage=channel.known/timeline.capture.length;
    const scan=channels.get(id);
    const delayScores:number[]=[];
    let candidates=0,isolated=0,weakResults=0,goodResults=0;
    for(const event of report.events) {
      if(!event.group.detections.some(row=>row.station===id)) continue;
      candidates++;
      const pairs=event.delays.filter(pair=>pair.left===id || pair.right===id);
      if(!pairs.length) isolated++;
      for(const pair of pairs) {
        if(!pair.primary) {
          weakResults++;
          continue;
        }
        delayScores.push(pair.primary.score);
        if(event.position.status==='located') goodResults++;
      }
    }
    const relevant=delivery.stations.find(row=>row.station===id);
    const flags:string[]=[];
    if(sampleCoverage<limit) flags.push('limited-samples');
    if(channel.clipped>channel.known/12) flags.push('frequent-clipping');
    if(candidates===0 && sampleCoverage>=limit) flags.push('no-candidate');
    if(candidates>0 && goodResults===0) flags.push('no-located-support');
    return {station:id,sampleCoverage,frames:scan?.frames??0,skipped:scan?.skipped??0,
      candidateEvents:candidates,isolated,weakPairs:weakResults,locatedPairs:goodResults,
      typicalPairScore:delayScores.length?quantile(delayScores,.5):null,coverage:relevant??null,flags};
  }).sort((a,b)=>b.flags.length-a.flags.length || a.sampleCoverage-b.sampleCoverage || compareIds(a.station,b.station));
  return {source:report.source,quorum:report.profile.quorum,limit,
    qualifying:records.filter(record=>record.locatedPairs>0).map(record=>record.station),
    records,uncoveredSamples:delivery.uncovered};
}

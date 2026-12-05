import { createHash,randomUUID } from 'node:crypto';
import { existsSync,linkSync,lstatSync,mkdirSync,readFileSync,readdirSync,realpathSync,unlinkSync,writeFileSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { compareIds,identifier, expect, object } from '../capture/schema.js';
import { summary, type Analysis } from '../localize/events.js';

interface Entry {
  version:1;
  hash:string;
  source:string;
  capture:string;
}

interface Envelope {
  version:1;
  content:Analysis;
}

function fileKey(hash:unknown):string {
  expect(typeof hash==='string' && /^[a-f0-9]{64}$/.test(hash),'hash','无效的报告摘要');
  return hash as string;
}

function safeRead(path:string):string {
  const entry=lstatSync(path);
  expect(entry.isFile() && !entry.isSymbolicLink(),'report','报告必须是普通文件');
  expect(entry.size<=96_000_000,'report','报告文件超过读取上限');
  return readFileSync(path,'utf8');
}

function stable(value:unknown):string {
  return JSON.stringify(value,(_,item)=>{
    if(item && typeof item==='object' && !Array.isArray(item)) {
      return Object.fromEntries(Object.keys(item).sort(compareIds).map(key=>[key,item[key]]));
    }
    return item;
  });
}

function digest(input:string):string {
  return createHash('sha256').update(input,'utf8').digest('hex');
}

function existsError(error:unknown) {
  return typeof error==='object' && error && 'code' in error && error.code==='EEXIST';
}

function immutable(path:string,folder:string,body:string):void {
  const tmp=join(folder,'.stage-'+randomUUID());
  writeFileSync(tmp,body,{encoding:'utf8',flag:'wx',mode:0o600});
  try {
    try {
      linkSync(tmp,path);
    } catch(error) {
      if(!existsError(error)) throw error;
      expect(safeRead(path)===body,'report','同一标识已有不同内容');
    }
  } finally {
    unlinkSync(tmp);
  }
}

function safeDirectory(path:string):string {
  mkdirSync(path,{recursive:true,mode:0o700});
  const status=lstatSync(path);
  expect(status.isDirectory() && !status.isSymbolicLink(),'report','报告目录不能是链接');
  return realpathSync(path);
}

function readEntry(file:string):Entry {
  const payload=object(JSON.parse(safeRead(file)),'index');
  expect(payload.version===1,'index','报告索引版本不兼容');
  return {version:1,hash:fileKey(payload.hash),source:fileKey(payload.source),capture:identifier(payload.capture,'capture')};
}

export class Archive {
  private readonly root:string;
  private readonly objects:string;
  private readonly names:string;

  constructor(root:string) {
    this.root=safeDirectory(resolve(root));
    this.objects=safeDirectory(join(this.root,'objects'));
    this.names=safeDirectory(join(this.root,'names'));
  }

  put(key:string,content:Analysis):Entry {
    key=identifier(key,'report');
    const record:Envelope={version:1,content};
    const body=stable(record);
    expect(Buffer.byteLength(body)<=96_000_000,'report','报告超出保存上限');
    const hash=digest(body);
    const entry:Entry={version:1,hash,source:fileKey(content.source),capture:identifier(content.capture,'capture')};
    const name=join(this.names,key+'.json');
    if(existsSync(name)) {
      const existing=readEntry(name);
      expect(existing.hash===hash && existing.source===entry.source && existing.capture===entry.capture,
        'report','同一标识已有不同内容');
    }
    immutable(join(this.objects,hash+'.json'),this.objects,body);
    immutable(name,this.names,stable(entry));
    return entry;
  }

  get(key:string) {
    const name=join(this.names,identifier(key,'report')+'.json');
    const entry=readEntry(name);
    const body=safeRead(join(this.objects,entry.hash+'.json'));
    expect(digest(body)===entry.hash,'report','报告内容摘要不一致');
    const raw=object(JSON.parse(body),'report');
    expect(raw.version===1,'report','报告格式不兼容');
    const payload=object(raw.content,'content');
    expect(payload.source===entry.source && payload.capture===entry.capture,'report','报告来源与索引不一致');
    return {entry,content:raw.content as Analysis};
  }

  list() {
    return readdirSync(this.names,{withFileTypes:true}).filter(row=>row.isFile() && row.name.endsWith('.json'))
      .map(row=>row.name.slice(0,-5)).filter(key=>/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(key))
      .sort(compareIds).map(key=>{
        try {
          const {entry}=this.get(key);
          return {key,state:'verified',...entry};
        } catch(error) {
          return {key,state:'damaged',reason:error instanceof Error ? error.message:'读取失败'};
        }
      });
  }

  compare(a:string,b:string) {
    const left=this.get(a),right=this.get(b);
    expect(left.entry.source===right.entry.source,'report','只能对照同一采集的报告');
    const one=summary(left.content),two=summary(right.content);
    const keys=new Set([...left.content.events,...right.content.events].map(row=>row.id));
    const rows=[...keys].sort(compareIds).map(id=>{
      const l=left.content.events.find(row=>row.id===id),r=right.content.events.find(row=>row.id===id);
      return {id,left:l?.position.status??null,right:r?.position.status??null,
        residualChange:l?.position.best && r?.position.best ? r.position.best.rms-l.position.best.rms:null,
        stationsLost:l?.group.detections.filter(m=>!r?.group.detections.some(n=>n.station===m.station)).map(m=>m.station)??[],
        stationsGained:r?.group.detections.filter(m=>!l?.group.detections.some(n=>n.station===m.station)).map(m=>m.station)??[]};
    });
    return {source:left.entry.source,left:one,right:two,events:rows};
  }
}

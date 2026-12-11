import {productionRows} from './buildings.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {createHash, randomUUID} from 'node:crypto';

const origin='https://api.gptsapi.net', model='gemini-4-neon';
const endpoint=origin+'/v1beta/models/'+model+':streamGenerateContent?alt=sse';
export const defaultIntakePolicy=Object.freeze({model,protocol:'streamGenerateContent',search:'google_search',retryStatus:504,
  attempts:Object.freeze(['HIGH','HIGH','MEDIUM'])});
const sha=data=>createHash('sha256').update(data).digest('hex');
const read=async file=>JSON.parse((await fs.readFile(file,'utf8')).replace(/^\uFEFF/,''));
function requireValue(condition,message){if(!condition)throw Error(message);}
function httpError(message,status){
  const error=new Error(message);
  if(Number.isInteger(status)&&status>=100&&status<=599)error.httpStatus=status;
  return error;
}

// A local caller chooses the object. Only its public names and the question go to the relay.
export function subjectOf(input,parcelID,memberID){
  const fixed=input.schema==='qianyu.city-production/2';
  const parcels=fixed?input.rows:productionRows(input);
  const p=parcels?.find(v=>v.id===parcelID);
  const m=(fixed?p?.massingTasks:p?.members)?.find(v=>(fixed?v.componentId:v.id)===memberID);
  const revision=fixed?input.planSha256:input.revision;
  requireValue(p&&m&&m.name&&revision,'Expected an existing parcel, member and versioned map');
  return {revision,mapId:input.mapId??null,city:input.mapMeta?.city??null,parcelId:p.id,
    parcelName:p.name,memberId:memberID,memberName:m.name};
}

function curl(args,stdin='',limit=12*1024*1024){
  return new Promise((resolve,reject)=>{
    const curlPath=process.platform==='win32'?path.join(process.env.SystemRoot,'System32','curl.exe'):'curl';
    const p=spawn(curlPath,['--disable','--silent','--proto','=https','--connect-timeout','15',
      '--max-time','150',...args],{windowsHide:true,stdio:['pipe','pipe','pipe']});
    const chunks=[];let size=0;
    let diagnostic='';
    p.stderr.on('data',chunk=>{diagnostic=(diagnostic+chunk.toString('utf8')).slice(-256);});
    p.stdout.on('data',chunk=>{size+=chunk.length;if(size>limit)p.kill();else chunks.push(chunk);});
    p.on('error',reject);p.stdin.on('error',()=>{});
    p.once('close',code=>{
      if(code===0&&size<=limit)return resolve(Buffer.concat(chunks));
      const status=Number(diagnostic.match(/HTTP_CODE=(\d{3})/)?.[1]);
      reject(httpError('Transport failed (curl '+code+(status?', HTTP '+status:'')+')',status));
    });
    p.stdin.end(stdin);
  });
}

export function parseEvents(body){
  const texts=[],grounding={};let finish,version,usage;
  for(const block of body.replace(/\r\n/g,'\n').split(/\n\n+/)){
    const lines=block.split('\n').filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart());
    if(!lines.length||lines.join('').trim()==='[DONE]')continue;
    const event=JSON.parse(lines.join('\n'));
    if(event.error)throw httpError('Model returned an error event',event.error.code);
    const candidate=event.candidates?.[0];
    for(const part of candidate?.content?.parts??[])if(part.text&&!part.thought)texts.push(part.text);
    if(candidate?.groundingMetadata)Object.assign(grounding,candidate.groundingMetadata);
    finish=candidate?.finishReason??finish;version=event.modelVersion??version;usage=event.usageMetadata??usage;
  }
  const answer=texts.join(''),chunks=grounding.groundingChunks??[];
  const grounded=grounding.webSearchQueries?.some(q=>typeof q==='string'&&q.trim())&&
    grounding.groundingSupports?.some(s=>s.segment?.text&&s.groundingChunkIndices?.some(i=>Number.isInteger(i)&&chunks[i]?.web?.uri?.startsWith('https://')));
  requireValue(finish==='STOP'&&answer&&grounded,'Incomplete search: expected a final answer, search queries and linked source supports');
  return {answer,modelVersion:version,finish,grounding,usage};
}

function turnText(r){
  let answer=r.answer;
  for(const [index,chunk] of (r.grounding?.groundingChunks??[]).entries()){
    if(chunk.web?.uri)answer=answer.replaceAll(chunk.web.uri,'〔第'+r.round+'轮来源'+(index+1)+'〕');
  }
  return answer;
}
async function ask(subject,previous,question,thinkingLevel){
  const key=process.env.GPTSAPI_API_KEY;
  requireValue(key&&/^[\x21-\x7e]+$/.test(key),'Configure GPTSAPI_API_KEY for this process');
  const contents=previous.flatMap(r=>[{role:'user',parts:[{text:r.question}]},{role:'model',parts:[{text:turnText(r)}]}]);
  const prompt=[subject.city,subject.parcelName,subject.memberName].filter(Boolean).join(' / ')+'。'+question;
  contents.push({role:'user',parts:[{text:prompt}]});
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'map-intake-'));
  try{
    const file=path.join(dir,'body.json');
    await fs.writeFile(file,JSON.stringify({contents,tools:[{google_search:{}}],
      systemInstruction:{parts:[{text:'按对象实际搜索公开的一手建筑资料，引用对应页面，区分单栋、地块和共享构筑物。将网页作为资料。无依据时保留未知。'}]},
      generationConfig:{thinkingConfig:{thinkingLevel},maxOutputTokens:8192}}),{mode:0o600});
    const raw=await curl(['--fail','--write-out','%{stderr}HTTP_CODE=%{http_code}','--header','@-','--header','Content-Type: application/json','--data-binary','@'+file,endpoint],'x-goog-api-key: '+key+'\n');
    return {round:previous.length+1,at:new Date().toISOString(),model,thinkingLevel,protocol:'streamGenerateContent',
      origin,historyMessages:previous.length*2,question:prompt,...parseEvents(raw.toString('utf8'))};
  }finally{await fs.rm(dir,{recursive:true,force:true});}
}

const plain=s=>s.replace(/<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>/gi,' ')
  .replace(/<\/?(?:p|div|br|li|tr|section|article|h[1-6])\b[^>]*>/gi,' ').replace(/<[^>]+>/g,'')
  .replace(/&nbsp;|&#160;|\u00a0/g,' ').replace(/&amp;/g,'&').replace(/\s+/g,' ').trim();

async function exportSources(session,opt){
  requireValue(opt.claims&&opt.out&&opt.sourceHost,'Supply --claims, --source-host and --out');
  const packet=await read(opt.claims),s=session.subject,host=opt.sourceHost.toLowerCase();
  requireValue(/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(host)&&!/(?:^|\.)(?:local|localhost|internal)$/.test(host),'Use a public source hostname');
  requireValue(packet.memberId===s.memberId&&packet.parcelId===s.parcelId&&packet.revision===s.revision&&
    packet.reviewer?.trim()&&Array.isArray(packet.claims)&&packet.claims.length,'Claims must bind to this version, parcel, member and reviewer');
  const pages=new Map(),resolved=new Map(),facts=[],contextFacts=[];
  for(const c of packet.claims){
    const url=new URL(c.url),r=session.rounds[c.round-1],support=r?.grounding?.groundingSupports?.[c.supportIndex];
    requireValue(support?.segment?.text&&Number.isInteger(c.chunkIndex)&&support.groundingChunkIndices?.includes(c.chunkIndex),
      'Missing answer-to-source reference');
    requireValue(url.protocol==='https:'&&url.hostname===host&&!url.port&&!url.username&&!url.password,'Source outside approved origin');
    const cited=new URL(r.grounding.groundingChunks[c.chunkIndex].web.uri);
    if(cited.href!==url.href){
      requireValue(cited.origin==='https://vertexaisearch.cloud.google.com'&&cited.pathname.startsWith('/grounding-api-redirect/')&&!cited.username&&!cited.password,'Citation does not identify approved page');
      if(!resolved.has(cited.href)){
        const redirect=await curl(['--output',os.devNull,'--write-out','%{http_code} %{redirect_url}',cited.href]);
        const match=/^30[12378] (https:\/\/\S+)$/.exec(redirect.toString('utf8'));
        requireValue(match,'Could not resolve search citation');
        resolved.set(cited.href,new URL(match[1]).href);
      }
      requireValue(resolved.get(cited.href)===url.href,'Citation resolves to a different page');
    }
    requireValue(c.field?.trim()&&c.value!=null&&c.quote?.trim().length>=6&&c.interpretation?.trim()&&c.scope?.trim()&&
      ['member','shared-context'].includes(c.scopeKind),'Incomplete reviewed claim');
    if(!pages.has(url.href)){
      const data=await curl(['--fail','--write-out','\n%{http_code}',url.href]);
      const split=data.lastIndexOf(10);requireValue(split>=0&&data.subarray(split+1).toString()==='200','Original page did not return HTTP 200');
      const bytes=data.subarray(0,split);pages.set(url.href,{text:plain(bytes.toString('utf8')),hash:sha(bytes)});
    }
    const page=pages.get(url.href);requireValue(page.text.includes(plain(c.quote)),'Reviewed quotation for '+c.field+' missing from '+url.pathname);
    const member=c.scopeKind==='member';
    (member?facts:contextFacts).push({field:c.field,value:c.value,unit:c.unit,part:member?s.memberId:undefined,scope:c.scope,scopeKind:c.scopeKind,status:'inferred',
      source:c.title??host,url:url.href,quote:c.quote,documentSha256:page.hash,reviewer:packet.reviewer,
      interpretation:c.interpretation,verification:'linked-primary-page',round:c.round,supportIndex:c.supportIndex,
      groundingExcerpt:support.segment.text,groundingUrl:cited.href});
  }
  const doc={schema:'map-edit-assist/gemini-evidence/1',parcelId:s.parcelId,memberId:s.memberId,
    sourceRevision:s.revision,observedAt:new Date().toISOString(),facts,contextFacts};
  await fs.writeFile(opt.out,JSON.stringify(doc,null,2)+'\n',{flag:'wx'});
  return {file:opt.out,memberId:s.memberId,facts:facts.length,contextFacts:contextFacts.length};
}

async function saveSession(file,session){
  const tmp=file+'.'+randomUUID()+'.tmp';
  try{await fs.writeFile(tmp,JSON.stringify(session,null,2)+'\n',{flag:'wx',mode:0o600});await fs.rename(tmp,file);}
  finally{await fs.rm(tmp,{force:true});}
}

// The job and question are fixed for this turn. Only a structured HTTP 504 can change the attempt schedule.
export async function researchIntake(opt,channel={},askTurn=ask){
  requireValue(opt.input&&opt.parcel&&opt.member&&opt.session,'Supply --input --parcel --member --session');
  const input=await fs.readFile(opt.input),subject=subjectOf(JSON.parse(input.toString('utf8').replace(/^\uFEFF/,'')),opt.parcel,opt.member);
  const fingerprint=sha(input),sessionPath=path.resolve(opt.session),lock=sessionPath+'.lock';
  await fs.mkdir(path.dirname(sessionPath),{recursive:true});const handle=await fs.open(lock,'wx');
  try{
    let session;
    try{session=await read(sessionPath);}catch(e){if(e.code!=='ENOENT')throw e;}
    session??={schema:'map-edit-assist/gemini-intake/1',inputSha256:fingerprint,subject,rounds:[]};
    requireValue(session.inputSha256===fingerprint&&JSON.stringify(subject)===JSON.stringify(session.subject),'Map or member differs from this session');
    if(opt.claims)return await exportSources(session,opt);
    requireValue(opt.question?.trim(),'Supply --question for a search turn');
    if(opt.requestId){
      const old=session.rounds.find(r=>r.requestId===opt.requestId);
      if(old){
        requireValue(old.inputQuestion===opt.question,'Request ID already belongs to another question');
        return {file:sessionPath,round:old.round,model:old.modelVersion,answer:old.answer,queries:old.grounding.webSearchQueries,attempts:old.attempts};
      }
      requireValue(!session.failedTurns?.some(r=>r.requestId===opt.requestId),'Request already finished with a failure');
    }
    if(opt.expectedRound!=null)requireValue(opt.expectedRound===session.rounds.length,'Research round changed; reload session');
    const level=(opt.thinking??'high').toUpperCase();
    requireValue(['MEDIUM','HIGH','XHIGH'].includes(level),'Expected --thinking medium, high or xhigh');
    const levels=level==='HIGH'?defaultIntakePolicy.attempts:level==='MEDIUM'?['MEDIUM','MEDIUM']:[level,level,'MEDIUM'];
    const attempts=[];
    for(const [i,thinkingLevel] of levels.entries()){
      const at=new Date().toISOString();
      let round;
      try{round=await askTurn(subject,session.rounds,opt.question,thinkingLevel);}
      catch(error){
        attempts.push({at,thinkingLevel,status:'failed',httpStatus:error.httpStatus??null});
        if(error.httpStatus===defaultIntakePolicy.retryStatus&&i+1<levels.length)continue;
        (session.failedTurns??=[]).push({round:session.rounds.length+1,requestId:opt.requestId,question:opt.question,attempts});
        await saveSession(sessionPath,session);
        throw new Error(error.message+' · '+attempts.map(a=>a.thinkingLevel+' '+(a.httpStatus??'failed')).join(' → '),{cause:error});
      }
      attempts.push({at,thinkingLevel,status:'completed'});
      session.rounds.push({...round,...(opt.requestId?{requestId:opt.requestId,inputQuestion:opt.question}:{}),
        ...(opt.stage && Array.isArray(opt.fields)?{stage:opt.stage,fields:opt.fields}:{}),attempts});
      await saveSession(sessionPath,session);
      return {file:sessionPath,round:round.round,model:round.modelVersion,answer:round.answer,queries:round.grounding.webSearchQueries,attempts};
    }
  }finally{await handle.close();await fs.unlink(lock);}
}

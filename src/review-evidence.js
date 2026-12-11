import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {need} from './model.js';
import {productionRows} from './buildings.js';

const text=v=>typeof v==='string'&&v.trim().length>0;
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');

export function reviewedEvidence(project,bytes,review) {
  const packet=JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''));
  need(packet.schema==='map-edit-assist/gemini-evidence/1' && packet.sourceRevision===project.revision &&
    review.revision===project.revision && review.evidenceSha256===sha(bytes),'Stale evidence or review digest');
  const entity=productionRows(project).find(e=>e.id===packet.parcelId);
  need(entity && entity.members.some(m=>m.id===packet.memberId) && review.entityId===entity.id &&
    review.memberId===packet.memberId,'Review does not identify this building/member');
  need(['agent','human'].includes(review.actorType)&&text(review.actor)&&text(review.reason) &&
    Array.isArray(review.accept)&&new Set(review.accept).size===review.accept.length,'Expected a signed selection of evidence rows');
  const records=review.accept.map(i=>{
    const f=packet.facts[i];
    need(Number.isInteger(i)&&i>=0&&f?.scopeKind==='member'&&f.part===packet.memberId&&
      f.verification==='linked-primary-page'&&/^[0-9a-f]{64}$/.test(f.documentSha256)&&
      text(f.field)&&text(f.scope)&&text(f.quote)&&text(f.interpretation)&&text(f.reviewer)&&
      /^https:\/\//.test(f.url)&&((typeof f.value==='number'&&Number.isFinite(f.value))||text(f.value)),
      'Invalid scoped evidence at index '+i);
    return {...f,entityId:entity.id,value:String(f.value),sourceReviewer:f.reviewer,reviewer:review.actor,
      actorType:review.actorType,reason:review.reason,evidenceSha256:review.evidenceSha256,evidenceIndex:i};
  });
  return {records,contextFacts:packet.contextFacts??[],unselected:packet.facts.length-records.length};
}

export function importReview(project,opt,claims) {
  if(!opt.evidence&&!opt.review)return claims;
  need(opt.evidence&&opt.review,'Supply --evidence and --review together');
  const review=JSON.parse(fs.readFileSync(opt.review,'utf8').replace(/^\uFEFF/,''));
  const result=reviewedEvidence(project,fs.readFileSync(opt.evidence),review);
  need(Array.isArray(claims.records)&&claims.revision===project.revision,'Invalid existing claims');
  const records=[...claims.records];
  for(const r of result.records)if(!records.some(old=>old.evidenceSha256===r.evidenceSha256&&old.evidenceIndex===r.evidenceIndex))records.push(r);
  return {...claims,records,sourceReview:{...review,contextFacts:result.contextFacts,unselected:result.unselected}};
}

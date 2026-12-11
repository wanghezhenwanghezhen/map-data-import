import {importReview} from './review-evidence.js';
import {productionRows,identity} from './buildings.js';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {validate,need} from './model.js';
import {researchIntake} from './gemini-intake.js';
import {applyClaims} from './source-facts.js';

export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const signature = value => digest(JSON.stringify(value));
const read = file => JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
const stages = ['parcel','white','detail','style'];
const fields = {parcel:['use'],white:['height','roofForm'],detail:['facadeBays','facadeDetail'],style:['materials','palette']};
const routeKinds = {地标建筑:[],商店建筑:['shop-profile','prototype'],装饰建筑:['module','arrangement'],
  居民区:['residential-profile'],公共景观:['landscape-program','landscape-preset']};
const requirements = {'shop-profile':['name','program'],'prototype':['form','parts'],module:['moduleType','dimensions'],
  arrangement:['pattern','parameters'],'residential-profile':['housingType','access','spacing'],
  'landscape-program':['zones','paths'],'landscape-preset':['elements','spacing']};
function checkedFile(base,file){
  need(typeof file==='string' && !path.isAbsolute(file),'Use a relative resource path');
  const abs=fs.realpathSync(path.resolve(base,file));
  const rel=path.relative(fs.realpathSync(base),abs);
  need(rel && rel!=='..' && !rel.startsWith('..'+path.sep) && !path.isAbsolute(rel),'Resource outside catalog');
  return fs.readFileSync(abs);
}

function resolveRoute(p,binding,catalog,base){
  const tags=p.rawTags??{};
  const mapped=[];
  if(tags.shop && tags.shop!=='no')mapped.push('商店建筑');
  if(['residential','apartments','terrace','house','detached'].includes(tags.building))mapped.push('居民区');
  if(['park','garden'].includes(tags.leisure))mapped.push('公共景观');
  const classified=p.classification?.category;
  const category=binding.category??classified??(mapped.length===1?mapped[0]:null);
  const issues=[],sources=[];
  if(!Object.hasOwn(routeKinds,category))issues.push('category-unresolved');
  const alternatives=[...new Set([classified,...mapped].filter(Boolean))];
  if(alternatives.some(c=>c!==category) && !(binding.categoryDecision?.actorType==='human' &&
    binding.categoryDecision.actor?.trim() && binding.categoryDecision.reason?.trim() &&
    binding.categoryDecision.selected===category))issues.push('category-conflict');
  if(binding.category && !binding.basis?.trim())issues.push('category-evidence-missing');
  for(const kind of routeKinds[category]??[]){
    const ref=binding.references?.[kind];
    const matches=catalog.filter(r=>ref && r.kind===kind && r.id===ref.id && r.version===ref.version);
    if(matches.length!==1){issues.push(kind+(matches.length?':ambiguous':':missing-version'));continue;}
    const r=matches[0];
    try{
      const bytes=checkedFile(base,r.file);
      need(digest(bytes)===r.sha256,'digest-mismatch');
      const data=JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''));
      need(data.kind===kind && data.id===ref.id && data.version===ref.version,'identity-mismatch');
      need(requirements[kind].every(k=>data[k]!=null && data[k]!==''),'incomplete-resource');
      if(kind==='prototype')need(Array.isArray(data.assets)&&data.assets.length,'missing-prototype-asset');
      for(const asset of data.assets??[]){
        need(asset.role && asset.sha256===digest(checkedFile(base,asset.file)),'asset-digest-mismatch');
      }
      sources.push({kind,id:r.id,version:r.version,sha256:r.sha256,data});
    }catch(e){issues.push(kind+':'+(e.code??e.message));}
  }
  return {category:category??null,method:category==='地标建筑'?'gemini-stage-gaps':category?'versioned-library':'await-classification',
    basis:binding.basis??p.classification?.basis?.category??(classified?'snapshot.classification':mapped.length?p.sourceRef:null),alternatives,
    decision:binding.categoryDecision??null,sources,issues,
    status:issues.length?'needs-review':category==='地标建筑'?'research-by-gap':'matched'};
}

function shared(p){
  const result=[...(p.facts??[])];
  if(p.use&&!result.some(f=>f.field==='use'&&f.scope==='whole-building'))result.push({field:'use',value:p.use,scope:'whole-building',source:p.sourceRef??p.heightSource,
    status:p.provenance==='adopted-design-proposal'?'design':'observed'});
  if(p.height!=null && !result.some(f=>f.field==='height'&&f.scope==='whole-building'))result.push({field:'height',value:p.height,scope:'whole-building',unit:'axis-vertical',
    source:p.heightSource,status:['osm.height','reviewed.source'].includes(p.heightSource)?'observed':'design'});
  return result;
}

function stageFacts(facts,stage){
  const inputs=facts.filter(f=>fields[stage].includes(f.field));
  const gaps=fields[stage].filter(f=>!inputs.some(x=>x.field===f && ['confirmed','observed'].includes(x.status) &&
    (!['height','use'].includes(f)||x.scope==='whole-building')));
  const conflicts=[];
  for(const f of inputs){
    if(inputs.some(other=>other!==f && other.field===f.field && other.scope===f.scope &&
      ['confirmed','observed'].includes(f.status) && ['confirmed','observed'].includes(other.status) &&
      String(f.value)!==String(other.value)) && !conflicts.includes(f.field))conflicts.push(f.field);
  }
  return {inputs,gaps,conflicts};
}

function checkConfig(config,project){
  need(config.revision===project.revision && Array.isArray(config.bindings),'Production input revision or bindings mismatch');
  const known=new Set(project.parcels.map(p=>p.id)),seen=new Set();
  for(const b of config.bindings){
    need(known.has(b.entityId) && !seen.has(b.entityId),'Unknown or repeated production binding');seen.add(b.entityId);
    for(const name of [...(b.materials??[]).map(m=>m.stage),...(b.adjustments??[]).map(a=>a.stage)])
      need(stages.includes(name),'Unknown material stage');
  }
}

export function sourceIntake(opt){
  need(opt.input && opt.out,'Supply a source snapshot and a new intake file');
  const bytes=fs.readFileSync(opt.input),project=validate(JSON.parse(bytes.toString('utf8')));
  need(project.schema==='map-edit-assist.source/1' && project.stage==='candidate','Expected source snapshot');
  const config=opt.production?read(opt.production):{revision:project.revision,bindings:[]};
  checkConfig(config,{...project,parcels:productionRows(project)});
  const claims=importReview(project,opt,opt.claims?read(opt.claims):{revision:project.revision,records:[]});
  applyClaims(project,claims);
  const entities=productionRows(project).map(p=>{
    const b=config.bindings.find(v=>v.entityId===p.id)??{};
    const route=resolveRoute(p,b,config.catalog??[],path.dirname(path.resolve(opt.production??opt.input)));
    const facts=shared(p);
    return {id:p.id,name:p.name,...identity(p),route,facts,cards:stages.map(stage=>({stage,...stageFacts(facts,stage)}))};
  });
  const report={schema:'map-edit-assist.intake/1',revision:project.revision,inputSha256:digest(bytes),mapId:project.mapId,
    configSha256:opt.production?digest(fs.readFileSync(opt.production)):null,claims,entities};
  fs.mkdirSync(path.dirname(path.resolve(opt.out)),{recursive:true});
  fs.writeFileSync(opt.out,JSON.stringify(report,null,2),{flag:'wx'});
  return {out:opt.out,entities:entities.length,revision:project.revision};
}

export async function stageResearch(opt,channel={},askTurn){
  const report=read(opt.report),data=fs.readFileSync(opt.input);
  need(['map-edit-assist.production/1','map-edit-assist.intake/1'].includes(report.schema) && report.inputSha256===digest(data),'Report differs from input');
  const entity=report.entities.find(e=>e.id===opt.parcel),card=entity?.cards.find(c=>c.stage===opt.stage);
  need(entity?.route.category==='地标建筑' && !entity.route.issues.length && card,'Expected resolved landmark and stage');
  let gaps=card.gaps.filter(field=>!card.conflicts.includes(field));
  if(!gaps.length)return {status:'no-new-gaps',rounds:0};
  const source=JSON.parse(data),row=productionRows(source).find(p=>p.id===entity.id);
  need(row?.name!==row?.id,'Resolve object identity before research');
  const member=row.members.find(m=>m.id===(opt.member??row.members[0]?.id));
  need(member,'Unknown member');
  if(opt.session && fs.existsSync(opt.session)){
    const saved=read(opt.session);
    need(saved.inputSha256===report.inputSha256 && saved.subject?.memberId===member.id && saved.subject.parcelId===entity.id,'Research session differs from this object');
    const asked=new Set(saved.rounds.filter(r=>r.stage===opt.stage).flatMap(r=>r.fields??[]));
    gaps=gaps.filter(f=>!asked.has(f));
    if(!gaps.length)return {status:'awaiting-source-review',rounds:0,session:opt.session};
  }
  const question='核对 '+entity.name+'（整栋或注明构件）本阶段缺项 '+gaps.join('、')+'。逐项给一手网页、原文、适用部位和未解项。';
  return researchIntake({input:opt.input,parcel:entity.id,member:member.id,session:opt.session,question,
    stage:opt.stage,fields:gaps,requestId:signature([source.revision,entity.id,member.id,opt.stage,gaps]),thinking:'high'},channel,askTurn);
}

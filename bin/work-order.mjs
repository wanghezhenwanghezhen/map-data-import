#!/usr/bin/env node
// Standalone work-order entry: keep this file usable with Node built-ins alone.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {parseArgs} from 'node:util';

const digest = data => createHash('sha256').update(data).digest('hex');
const present = v => typeof v === 'string' && v.trim().length > 0;
const read = file => JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));
function check(ok, message) {
  if (!ok) throw new Error(message);
}

function box(row) {
  const rect = [row.x, row.y, row.w, row.h];
  check(rect.every(Number.isFinite) && row.w > 0 && row.h > 0, 'Expected numeric x, y and positive w, h in metres');
  return rect;
}

function snapshotFrom(data) {
  const snapshot = [data, data.input, data.snapshot, data.context, data.job?.snapshot, data.input?.snapshot]
    .find(item => item?.block && item.mapId && item.inputRevision);
  check(snapshot && present(snapshot.mapId) && present(snapshot.inputRevision),
    'Supply a work-order snapshot with mapId, inputRevision and block');
  const block = snapshot.block;
  check(block.kind === 'place' && present(block.id) && present(block.place?.name ?? block.name),
    'Expected one named place block');
  box(block);
  return snapshot;
}

function nearby(snapshot) {
  const roads = new Map();
  const neighbors = {};
  for (const side of ['north','east','south','west']) {
    const rows = snapshot.neighbors?.[side] ?? [];
    check(Array.isArray(rows), 'Invalid neighboring blocks');
    neighbors[side] = rows.map(row => {
      check(present(row.id), 'Neighbor ID required');
      const rect = box(row);
      if (row.kind === 'road') {
        const old = roads.get(row.id);
        check(!old || JSON.stringify(old.rect) === JSON.stringify(rect), 'Conflicting road geometry');
        roads.set(row.id, {id:row.id, name:row.name || 'Road', rect});
      }
      return {id:row.id, kind:row.kind, name:row.name, rect, shared:row.shared};
    });
  }
  return {roads:[...roads.values()], neighbors};
}

function membersFor(block, design) {
  const ids = new Set();
  check(Array.isArray(design.members) && design.members.length, 'Supply at least one designed mass');
  return design.members.map(item => {
    const {id, name, rect, height, base=0, primitive='box', basis} = item;
    check(present(id) && !ids.has(id) && present(name) && present(basis), 'Supply unique IDs, names and a basis per mass');
    ids.add(id);
    check(Array.isArray(rect) && rect.length===4 && rect.every(Number.isFinite), 'Invalid footprint: '+id);
    const [x,y,w,h] = rect;
    check(w>0 && h>0 && x>=0 && y>=0 && x+w<=block.w && y+h<=block.h, 'Outside block: '+id);
    check(Number.isFinite(base) && base>=0 && Number.isFinite(height) && height>0, 'Invalid elevation: '+id);
    check(['box','cylinder'].includes(primitive), 'Unsupported primitive: '+id);
    const kind=item.kind??'body';
    check(['body','bridge'].includes(kind),'Unknown member kind');
    const group=item.buildingId??item.group??id;
    check(!item.buildingId||!item.group||item.buildingId===item.group,'Conflicting building ID');
    check(kind==='bridge'||item.connects==null,'Only bridges can name connections');
    check(present(group), 'Invalid group: '+id);
    return {id, name, group, kind, ...(kind==='body'?{buildingId:group}:{connects:item.connects}), role:'building', primitive, basis, base, height,
      rect:[block.x+x,block.y+y,w,h], heightSource:'design.work-order'};
  });
}

// Numeric hints only. The operator must review dimensions the text parser cannot express.
function requirementsFor(job,snapshot) {
  const s=String(job.notes??'').replace(/\s+/g,'');
  const requirements={}, excerpts=[];
  function add(k,v,text) {
    check(!Object.hasOwn(requirements,k) || requirements[k]===v,'Conflicting requirement: '+k);
    requirements[k]=v;
    excerpts.push({field:k,quote:text});
  }
  const numbers={一:1,二:2,两:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9,十:10};
  for(const m of s.matchAll(/(?<!第)(\d+|[一二两三四五六七八九十])(?:个分体建筑|栋(?:分体建筑|建筑|楼)?|幢)/g))
    add('count',numbers[m[1]]??Number(m[1]),m[0]);
  for(const m of s.matchAll(/(?:^|[，。、；,;]|建筑|楼|总|各栋|每栋|均|主体|栋)高(?:度)?(?:为|约)?(\d+(?:\.\d+)?)(?:米|m)/gi))
    if(!m[0].includes('约'))add('heightM',Number(m[1]),m[0]);
  for(const m of s.matchAll(/(?:四边|四面|四周|长宽|各边|每边)(?:均|各)?(?:退让|退|后退)(?:红线)?(?:至少|不小于)?(\d+(?:\.\d+)?)(?:米|m)/gi))
    add(/至少|不小于/.test(m[0])?'minSetbackM':'setbackM',Number(m[1]),m[0]);
  for(const m of s.matchAll(/(?:^|[，。、；,;])(?:主)?入口(?:朝向|面向|设在|设于|朝|向|在)([东南西北])(?:面|侧|方)?(?=$|[，。、；,;])/g))
    add('entrance',({东:'east',南:'south',西:'west',北:'north'})[m[1]],m[0]);
  for(const m of s.matchAll(/(?:^|[，。、；,;])(?:建筑|楼栋|主体)?(?:限高(?:为)?|高度(?:不超过|不得超过|至多))(\d+(?:\.\d+)?)(?:米|m)/gi))
    add('maxHeightM',Number(m[1]),m[0]);
  const top=s.match(/(?:顶层|屋顶)(?:均|全部|整体|相互|以连桥|通过连桥|用连桥|需|应|要|须|实现)*(?:连通|联通|互通|连接|相连)/);
  if(top)add('topConnected',true,top[0]);
  if(/分体建筑|独立楼栋/.test(s))add('separate',true,'分体建筑或独立楼栋');
  for(const [k,v] of Object.entries(job.whiteRequirements??snapshot.whiteRequirements??{}))add(k,v,'whiteRequirements');
  return {requirements,excerpts};
}

function validateReview(review,binding,detected) {
  for(const [k,v] of Object.entries(binding)) check(review.binding?.[k]===v,'Review differs from current '+k);
  check(['agent','human'].includes(review.actorType)&&present(review.actor)&&present(review.reason),
    'Supply actorType, actor and reason for the requirement review');
  const req=review.requirements;
  check(req && typeof req==='object' && !Array.isArray(req),'Missing reviewed requirements');
  for(const [k,v] of Object.entries(detected))check(req[k]===v,'Cannot weaken or omit '+k+' from the original order');
  for(const [k,v] of Object.entries(req)) {
    const ok=k==='count'?Number.isSafeInteger(v)&&v>0:
      ['topConnected','separate'].includes(k)?typeof v==='boolean':
      k==='entrance'?['north','east','south','west','none'].includes(v):
      ['heightM','maxHeightM','setbackM','minSetbackM'].includes(k)&&Number.isFinite(v)&&(k.includes('Height')||k==='heightM'?v>0:v>=0);
    check(ok,'Unsupported or invalid requirement: '+k);
  }
  check(Array.isArray(review.manual)&&review.manual.every(present),'List remaining manual checks in manual[]');
  check(!req.topConnected || req.count!==1,'Top connection needs multiple buildings');
  return req;
}

const axes={
  category:['地标建筑','商店建筑','居民区','装饰建筑','公共景观'],
  space:['单体','联体','建筑组团','院落组群','街区','室外场地'],
  design:['历史建筑','折衷／改造建筑','现代建筑','景观','功能建筑']
};
function describe(item) {
  const classification=item.classification??{}, designTags=item.designTags??[];
  const pending=[];
  for(const [k,allowed] of Object.entries(axes)) {
    if(classification[k]==null){pending.push(k);continue;}
    check(allowed.includes(classification[k])&&present(classification.basis?.[k]),'Unknown or unsupported '+k+' on '+item.id);
  }
  check(Array.isArray(designTags)&&designTags.every(t=>present(t.reason)&&present(t.source)&&present(t.ref)&&present(t.scope)&&present(t.effect)),
    'Each optional tag needs a reference, reason, source, scope and effect');
  return {classification,designTags,pending};
}

function buildingIndex(parcel,design) {
  const bodies=parcel.members.filter(m=>m.kind==='body');
  const ids=[...new Set(bodies.map(m=>m.buildingId))];
  check(ids.length && !ids.includes(parcel.id),'Use building IDs distinct from the plot ID');
  const rows=design.buildings??[];
  check(Array.isArray(rows)&&new Set(rows.map(r=>r.id)).size===rows.length&&rows.every(r=>ids.includes(r.id)),'Unknown or duplicate building ID');
  for(const m of parcel.members.filter(m=>m.kind==='bridge')){
    check(m.connects?.length===2 && Array.isArray(m.connects) && m.connects[0]!==m.connects[1] &&
      m.connects.every(id=>ids.includes(id)),'Bridge needs two different known building IDs: '+m.id);
  }
  return ids.map(id=>{
    const parts=bodies.filter(m=>m.buildingId===id);
    const row=rows.find(v=>v.id===id)??{id};
    const label=describe(row);
    for(const m of parts){m.designTags=label.designTags;m.classification=label.classification;}
    return {id,name:present(row.name)?row.name:parts[0].name,parcelId:parcel.id,...label,
      memberIds:parts.map(m=>m.id),bridgeIds:parcel.members.filter(m=>m.connects?.includes(id)).map(m=>m.id),
      ...(present(row.use)?{use:row.use}:{}),height:parts[0].rect?Math.max(...parts.map(m=>m.base+m.height)):null,
      heightSource:parts[0].rect?'design.work-order':'unknown',facts:present(row.use)?[{field:'use',value:row.use,status:'design',scope:'whole-building',source:'work-order design'}]:[]};
  });
}

function writeOnce(file,value) {
  const bytes=Buffer.from(JSON.stringify(value,null,2));
  fs.mkdirSync(path.dirname(path.resolve(file)),{recursive:true});
  try { fs.writeFileSync(file,bytes,{flag:'wx'}); }
  catch(error) {
    if(error.code!=='EEXIST'||!fs.lstatSync(file).isFile()||!fs.readFileSync(file).equals(bytes))throw error;
  }
  return digest(bytes);
}

// Keep the standalone entry in sync with src/design-presets.js.
const textValue=v=>typeof v==='string'&&v.trim().length>0;
const identifier=v=>textValue(v)&&/^[a-z][a-z0-9-]*$/.test(v);
function requireValue(condition,message){if(!condition)throw Error(message);}
function distinct(list,key){return new Set(list.map(v=>v?.[key])).size===list.length;}
const CITY_CATALOG_SCHEMA='urban-form-keywords/city/5';
const PREVIOUS_CITY_SCHEMA='urban-form-keywords/city/4';
const DESIGN_LABELS=Object.freeze(["容积率高","容积率低","退台式","悬挑式","围合式","穿插式","扭转式","流线型","覆土式","架空式","下沉式","廊桥式","向心式","鱼骨式","点式","硬质景观","软质景观","岛链式","台地式","几何式","下凹式","曲折式","空中步道","口袋公园","滨水空间","TOD社区","综合体","立体绿化","过渡空间","构筑物","微地形塑造"]);
const CITY_PRESET_GROUPS=Object.freeze(['历史建筑','折衷／改造建筑','现代建筑','景观','功能建筑']);
const commonHistoricalDirections=new Set(['地方营造体系','传统建筑类型','遗址']);
function validateDesignPacks(packs=[],meta={},parcels=[]){
  requireValue(Array.isArray(packs)&&distinct(packs,'id')&&distinct(packs,'kind'),'Use at most one city and one design pack per map');
  const terms=new Set();
  const floorAreaRatios=new Set();
  for(const p of packs){
    requireValue(identifier(p.id)&&textValue(p.version)&&textValue(p.title)&&['design','city'].includes(p.kind),'Invalid design preset identity');
    requireValue(p.kind!=='city'||(textValue(p.city)&&p.city===meta.city),'City preset must match mapMeta.city');
    const grouped=p.kind==='city'&&[CITY_CATALOG_SCHEMA,PREVIOUS_CITY_SCHEMA].includes(p.provenance?.schema);
    const sharedDesign=p.kind==='design'&&p.id==='design-supplement'&&p.version==='1.0.0';
    requireValue(Array.isArray(p.sources)&&(grouped||sharedDesign||p.sources.length)&&distinct(p.sources,'id')&&p.sources.every(s=>textValue(s.id)&&textValue(s.title)&&/^https?:\/\//.test(s.url)),'Invalid preset sources');
    const sources=new Set(p.sources.map(s=>s.id));
    if(grouped){
      const origin=p.provenance;
      requireValue(origin.version===p.version&&origin.city===p.city&&/^[0-9a-f]{64}$/.test(origin.rulesSha256)&&/^[0-9a-f]{64}$/.test(origin.recordSha256),'Invalid city preset provenance');
      requireValue(Array.isArray(p.terms)&&p.terms.length===20&&distinct(p.terms,'id')&&distinct(p.terms,'label')&&p.terms.every(t=>CITY_PRESET_GROUPS.includes(t.group)),'Expected 20 distinct grouped city terms');
      requireValue(new Set(p.terms.map(t=>t.group)).size===CITY_PRESET_GROUPS.length,'City preset must include all five groups');
      const references=p.cityReferences??[];
      requireValue(Array.isArray(references)&&distinct(references,'id')&&references.every(r=>
        textValue(r?.id)&&Array.isArray(r.sourceIds)&&r.sourceIds.every(id=>sources.has(id))),'Invalid city reference or source');
      const referenceIds=new Set(references.map(r=>r.id));
      for(const term of p.terms){
        for(const ids of [term.referenceIds,term.evidenceIds]){
          requireValue(ids===undefined||(Array.isArray(ids)&&ids.every(id=>referenceIds.has(id))),'Unknown city reference on '+term.id);
        }
        if(term.orientations!==undefined)requireValue(Array.isArray(term.orientations)&&term.orientations.every(v=>CITY_PRESET_GROUPS.includes(v)),'Invalid term orientations: '+term.id);
      }
    }else if(sharedDesign){
      requireValue(Array.isArray(p.terms)&&p.terms.length===DESIGN_LABELS.length&&distinct(p.terms,'id')&&
        p.terms.every((term,index)=>term.label===DESIGN_LABELS[index]),'Expected the 31 shared design terms in published order');
    }else{
      requireValue(Array.isArray(p.terms)&&p.terms.length===20&&distinct(p.terms,'id')&&distinct(p.terms,'label'),'City and legacy presets need 20 distinct terms');
    }
    for(const t of p.terms){
      const localClaim=grouped&&(t.group==='功能建筑'||(t.group==='历史建筑'&&!commonHistoricalDirections.has(t.label)));
      requireValue(identifier(t.id)&&[t.label,t.definition,t.guidance].every(textValue)&&Array.isArray(t.sourceIds)&&(sharedDesign||(grouped&&!localClaim)||t.sourceIds.length)&&t.sourceIds.every(id=>sources.has(id)),'Missing definition, generation guidance or sources: '+t.id);
      const ref=p.id+'@'+p.version+'/'+t.id;
      terms.add(ref);
      if(sharedDesign&&['容积率高','容积率低'].includes(t.label))floorAreaRatios.add(ref);
    }
  }
  function checkTags(tags,owner,plotRatios){
    const refs=tags??[];
    requireValue(Array.isArray(refs)&&distinct(refs,'ref'),'Invalid designTags on '+owner);
    for(const t of refs){
      requireValue(terms.has(t.ref)&&textValue(t.reason)&&textValue(t.source),'Unknown preset term or missing object evidence on '+owner);
      if(floorAreaRatios.has(t.ref))plotRatios.add(t.ref);
    }
  }
  for(const row of parcels){
    const plotRatios=new Set();
    checkTags(row.designTags,row.id,plotRatios);
    for(const member of row.members??[]){
      if(member.designTags!==undefined)checkTags(member.designTags,row.id+'/'+(member.buildingId??member.id),plotRatios);
    }
    requireValue(plotRatios.size<2,'Conflicting floor area ratio tags on '+row.id);
  }
}

function inheritReviewed(options,parcel,context) {
  if(!options.intake && !options.rosterSource)return;
  check(options.intake && options.rosterSource && !options.roster,'Pass --roster-source and --intake with a final design');
  const prior=read(options.rosterSource), report=read(options.intake);
  const {revision,...payload}=prior;
  check(prior.source?.context?.phase==='research' && digest(JSON.stringify(payload))===revision &&
    JSON.stringify(prior.source.context.binding)===JSON.stringify(context.binding) &&
    prior.source.context.reviewSha256===context.reviewSha256 &&
    report.schema==='map-edit-assist.intake/1' && report.revision===revision &&
    report.inputSha256===digest(fs.readFileSync(options.rosterSource)) && report.claims?.revision===revision,
    'Roster or intake differs from this order and review');
  const previous=prior.parcels[0].buildings;
  check(previous.length===parcel.buildings.length,'Roster size changed');
  for(const row of previous) {
    const b=parcel.buildings.find(x=>x.id===row.id);
    check(b && b.name===row.name && row.memberIds.every(id=>b.memberIds.includes(id)),
      'Design must preserve the building identity and research subject: '+row.id);
  }
  for(const fact of report.claims.records) {
    const b=parcel.buildings.find(x=>x.id===fact.entityId);
    check(b && (!fact.part||b.memberIds.includes(fact.part)) && present(fact.reviewer) &&
      present(fact.quote) && /^https:\/\//.test(fact.url) && present(fact.field) && present(fact.value),
      'Unbound or unreviewed fact');
    if(fact.field==='use'&&fact.scope==='whole-building') {
      check(!b.use||b.use===fact.value,'Conflicting reviewed use on '+b.id);
      b.use=fact.value;
    }
    b.facts.push({...fact,sourceRevision:revision,status:'confirmed'});
  }
  context.researchRevision=revision;
  context.intakeSha256=digest(fs.readFileSync(options.intake));
}

function convert(options) {
  const recipeBytes = fs.readFileSync(options.recipe);
  const recipe = JSON.parse(recipeBytes.toString('utf8').replace(/^\uFEFF/,''));
  const recipeSha256 = digest(recipeBytes);
  const briefOnly = options.input.endsWith('.txt');
  const inputBytes = fs.readFileSync(options.input);
  const jobSha256 = digest(inputBytes);
  const job = briefOnly ? {
    notes:inputBytes.toString('utf8'),
    input:{mapId:'local-'+recipeSha256, inputRevision:jobSha256,
      block:{kind:'place', id:'local-'+jobSha256, name:'Local study', x:0,y:0,w:recipe.width,h:recipe.depth}}
  } : JSON.parse(inputBytes.toString('utf8').replace(/^\uFEFF/,''));
  if (briefOnly) check(present(job.notes), 'Supply non-empty task text');
  check(job.stage == null || job.stage === 'white','Expected a white-model work order');
  const snapshot = snapshotFrom(job);
  const {block,mapId,inputRevision} = snapshot;
  const name = block.place?.name ?? block.name;
  check(recipe.format===1 && recipe.stage==='white' && recipe.width===block.w && recipe.depth===block.h,
    'Expected a format 1 white recipe matching the block width and depth');
  check(Array.isArray(recipe.land) && recipe.land.length && Array.isArray(recipe.water), 'Supply land and water contours');
  const rotation = recipe.rotation ?? 0;
  check([0,90,180,270].includes(rotation), 'Only quarter turns are supported');
  const {roads,neighbors} = nearby(snapshot);
  const binding = {mapId,blockId:block.id,inputRevision,recipeSha256,jobSha256};
  const context = {binding, name, rect:box(block), rotation, neighbors, briefOnly,
    placeId:block.place?.id, description:block.place?.description, tags:block.place?.tags,
    boundary:snapshot.boundary, water:snapshot.water ?? [], nearbyWater:snapshot.nearbyWater ?? [],
    upstream:snapshot.upstream ?? null, expected:snapshot.expected ?? null};
  const {requirements,excerpts}=requirementsFor(job,snapshot);
  const template={binding,requirements,actorType:'agent',actor:'',reason:'',manual:[]};
  if(options.inspect && options.out)writeOnce(options.out,template);
  if (options.inspect) return {status:'inspected',reviewTemplate:template,excerpts,axes, ...context, notes:job.notes, referenceCount:job.references?.length ?? 0,
    required:['binding','entrance','members'],land:recipe.land,waterContours:recipe.water,
    designGuide:{binding:'Copy the full binding object from this inspection',
      entrance:'north | east | south | west | none (final map orientation)',
      members:'One or more masses. Local metres from NW in final map axes. Base is above land.',
      member:{id:'unique ID',name:'label',kind:'body | bridge',buildingId:'body only',connects:'bridge only: two building IDs',rect:['east','south','width','depth'],
        primitive:'box | cylinder',base:0,height:'positive metres',basis:'constraint or explicit assumption'}}};
  check(Boolean(options.design)!==Boolean(options.roster) && options.out,'Supply --design or --roster with --out, or use --inspect');
  const design = read(options.design??options.roster);
  context.phase=options.roster?'research':'design';
  if(options.roster) {
    check(Array.isArray(design.buildings)&&design.buildings.length,'Supply a roster of named buildings');
    design.entrance='none';
    design.members=design.buildings.map(b=>{
      check(present(b.id)&&present(b.name)&&present(b.memberId),'Roster needs id, name, memberId');
      return {id:b.memberId,buildingId:b.id,group:b.id,name:b.name,role:'building',kind:'body'};
    });
    check(new Set(design.members.map(m=>m.id)).size===design.members.length,'Repeated member ID');
  }
  const review=options.constraints?read(options.constraints):null;
  check(!options.strict||review,'Strict workflow needs --constraints with a reviewed binding');
  const constraints=validateReview(review??{...template,actor:'parser',reason:'numeric hints only'},binding,requirements);
  check(!options.strict || design.members?.every(m=>m.kind==='bridge'||(m.kind==='body'&&present(m.buildingId))),
    'Strict workflow requires explicit member kind and stable buildingId per body');
  context.requirements=constraints;
  context.review=review;
  context.reviewSha256=review?digest(fs.readFileSync(options.constraints)):null;
  for (const [key,value] of Object.entries(binding)) {
    check(design.binding?.[key]===value, 'Design differs from current '+key);
  }
  check(['north','east','south','west','none'].includes(design.entrance),'Invalid entrance in map orientation');
  const members = options.roster?design.members:membersFor(block,design);
  const [x,y,w,h] = context.rect;
  const corners = [[x,y],[x+w,y],[x+w,y+h],[x,y+h],[x,y]];
  const parcel = {id:block.id,name,rect:context.rect,planningAction:'building',
    geometry:{type:'Polygon',coordinates:[corners]},members,sourceRef:block.id,
    heightSource:options.roster?'unknown':'design.work-order', height:options.roster?null:Math.max(...members.map(m=>m.base+m.height)),
    needs:['verified height'], facts:[]};
  if (present(design.use)) {
    parcel.use=design.use;
    parcel.facts.push({field:'use',value:design.use,scope:'whole-building',status:'design',source:'work-order design'});
  }
  Object.assign(parcel,describe(design));
  parcel.buildings=buildingIndex(parcel,design);
  inheritReviewed(options,parcel,context);
  const city=options.city??design.city??null;
  validateDesignPacks(design.designPresets??[],{city},[parcel]);
  const entrancePoint = {north:[x+w/2,y],east:[x+w,y+h/2],south:[x+w/2,y+h],west:[x,y+h/2]}[design.entrance];
  if (entrancePoint) {
    parcel.entryHint=entrancePoint;
    parcel.entranceSource='design: side midpoint, not a measured door';
  }
  const source = {
    schema:'map-edit-assist.source/1', stage:'candidate', profileVersion:'work-order/2',
    mapId, title:snapshot.mapName || name, mapMeta:{city}, designPresets:design.designPresets??[],
    units:{horizontal:'m',vertical:'m'}, parcels:[parcel], roads, sites:[],
    source:{format:'work-order',sha256:digest(JSON.stringify(snapshot)),issues:[],network:[],points:{},
      context:{...context,entrance:design.entrance}},
    layout:{method:'work-order',placements:[],unplaced:[]}
  };
  source.revision=digest(JSON.stringify(source));
  const sourceSha256=writeOnce(options.out,source);
  if(options.sheets) {
    const sheets=parcel.buildings.map(b=>({...b,requirements:constraints,
      components:members.filter(m=>b.memberIds.includes(m.id)||b.bridgeIds.includes(m.id)),
      plot:{id:parcel.id,name:parcel.name,classification:parcel.classification,designTags:parcel.designTags},
      status:options.roster?'research':'draft'}));
    writeOnce(options.sheets,{schema:'map-work-order.sheets/1',binding,revision:source.revision,sourceSha256,sheets});
  }
  return {status:'candidate',...binding,revision:source.revision,sourceSha256,members:members.length,
    requirements:constraints,buildings:parcel.buildings.map(({id,pending,memberIds,bridgeIds})=>({id,pending,memberIds,bridgeIds}))};
}

try {
  const {values} = parseArgs({options:{
    input:{type:'string',default:'job.json'},recipe:{type:'string',default:'output/recipe.json'},
    design:{type:'string'},city:{type:'string'},out:{type:'string'},roster:{type:'string'},
    'roster-source':{type:'string'},intake:{type:'string'},sheets:{type:'string'},
    constraints:{type:'string'},strict:{type:'boolean'},inspect:{type:'boolean'},help:{type:'boolean'}
  }});
  if (values.help) console.log('work-order [--input job.json] [--recipe output/recipe.json] (--inspect [--out review.json] | (--design design.json | --roster names.json) --out source.json [--constraints review.json --strict] [--sheets sheets.json] [--roster-source draft.json --intake intake.json])');
  else {
    check(values.input,'Supply --input snapshot.json');
    console.log(JSON.stringify(convert({...values,rosterSource:values['roster-source']})));
  }
} catch (error) {
  console.error(JSON.stringify({status:'blocked',message:error.message}));
  process.exitCode=1;
}

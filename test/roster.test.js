import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {sourceIntake,stageResearch} from '../src/production-cards.js';
import {reviewedEvidence} from '../src/review-evidence.js';

const script=fileURLToPath(new URL('../bin/work-order.mjs',import.meta.url));
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
function fixture(t) {
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'planning-'));
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  const f=x=>path.join(cwd,x), read=x=>JSON.parse(fs.readFileSync(f(x)));
  const put=(x,obj)=>fs.writeFileSync(f(x),JSON.stringify(obj));
  fs.mkdirSync(f('output'));
  put('job.json',{stage:'white',notes:'两栋，建筑高度8米，四边各退红线1米，顶层连通。入口朝南。建筑高度不超过9米',input:{
    mapId:'test',inputRevision:'r2',block:{kind:'place',id:'p',name:'Study',x:0,y:0,w:18,h:10}}});
  put('output/recipe.json',{format:1,stage:'white',width:18,depth:10,land:[{outer:[[0,0],[18,0],[18,10],[0,10]],holes:[]}],water:[]});
  const run=(...args)=>JSON.parse(execFileSync(process.execPath,[script,...args],{cwd,encoding:'utf8',stdio:'pipe'}));
  const {binding,reviewTemplate}=run('--inspect');
  assert.equal(reviewTemplate.requirements.entrance,'south');
  assert.equal(reviewTemplate.requirements.maxHeightM,9);
  const review={...reviewTemplate,actor:'QA',reason:'Confirmed the brief'};
  put('review.json',review);
  const buildings=['west','east'].map((id,i)=>({id,name:id+' hall',memberId:'part'+i,
    classification:{category:'地标建筑',basis:{category:'Synthetic route fixture'}}}));
  const args=['--strict','--constraints','review.json'];
  put('roster.json',{binding,buildings});
  run(...args,'--roster','roster.json','--out','draft.json');
  const project=read('draft.json');
  const design={binding,buildings,entrance:'south',members:buildings.map((row,i)=>({
    id:row.memberId,name:row.name,kind:'body',buildingId:row.id,rect:[1+10*i,1,6,8],height:8,basis:'Test layout'}))};
  return {f,read,put,run,review,args,project,design};
}

test('requirements bound to an order cannot be dropped or weakened',t=>{
  const {run,review,put,args,design}=fixture(t);
  assert.deepEqual(review.requirements,{count:2,heightM:8,setbackM:1,topConnected:true,entrance:'south',maxHeightM:9});
  put('design.json',design);
  review.requirements.count=1;
  put('review.json',review);
  assert.throws(()=>run(...args,'--design','design.json','--out','out.json'),/weaken/);
  assert.throws(()=>run('--strict','--design','design.json','--out','out.json'),/constraints/);
});

test('stage research saves one successful turn after 504 and skips already requested fields',async t=>{
  const {f,read}=fixture(t);
  const input=f('draft.json'),report=f('report.json'),session=f('session.json');
  sourceIntake({input,out:report});
  const opt={input,report,stage:'white',parcel:'east',session};
  const calls=[];
  const ask=async (subject,previous,question,level)=>{
    assert.equal(subject.memberId,'part1');
    assert.equal(subject.parcelName,'east hall');
    assert.match(question,/roofForm/);
    calls.push(level);
    if(calls.length<3)throw Object.assign(Error('retry fixture'),{httpStatus:504});
    return {question,answer:'offline fixture',modelVersion:'fixture',grounding:{webSearchQueries:[]}};
  };
  await stageResearch(opt,{},ask);
  assert.equal((await stageResearch(opt,{},ask)).status,'awaiting-source-review');
  assert.deepEqual(calls,['HIGH','HIGH','MEDIUM']);
  assert.equal(read('session.json').rounds.length,1);
});

test('only selected, scoped evidence reaches the intended building and survives design',t=>{
  const {f,read,put,project,run,args,design}=fixture(t);
  const fact={field:'height',value:9,unit:'m',scope:'whole-building',scopeKind:'member',part:'part0',
    verification:'linked-primary-page',documentSha256:'a'.repeat(64),url:'https://example.org/sample',
    quote:'Height 9m',interpretation:'whole hall',reviewer:'source reviewer'};
  const evidence={schema:'map-edit-assist/gemini-evidence/1',sourceRevision:project.revision,parcelId:'west',
    memberId:'part0',facts:[fact],contextFacts:[{...fact,scopeKind:'shared-context',value:99}]};
  put('evidence.json',evidence);
  const bytes=fs.readFileSync(f('evidence.json'));
  const review={revision:project.revision,evidenceSha256:sha(bytes),entityId:'west',memberId:'part0',
    actorType:'human',actor:'reviewer',reason:'Verified scope',accept:[0]};
  put('decision.json',review);
  assert.throws(()=>reviewedEvidence(project,bytes,{...review,entityId:'east'}),/identify/);
  assert.throws(()=>reviewedEvidence(project,bytes,{...review,evidenceSha256:'x'}),/digest/);
  assert.throws(()=>reviewedEvidence(project,bytes,{...review,accept:[1]}),/scoped/);
  sourceIntake({input:f('draft.json'),out:f('intake.json'),evidence:f('evidence.json'),review:f('decision.json')});
  const report=read('intake.json');
  assert.equal(report.entities.length,2);
  assert.equal(report.claims.records.length,1);
  assert.equal(report.entities[0].facts[0].reviewer,'reviewer');
  assert.equal(report.entities[1].facts.length,0);
  const build=()=>run(...args,'--design','d.json','--roster-source','draft.json','--intake','intake.json','--out','out.json');
  put('d.json',design);build();
  const p=read('out.json').parcels[0];
  assert.equal(p.buildings[0].facts[0].value,'9');
  assert.equal(p.members[0].height,8);
  assert.deepEqual(p.buildings[1].facts,[]);
  design.buildings[0].name='replacement';put('d.json',design);
  assert.throws(build,/identity/);
});

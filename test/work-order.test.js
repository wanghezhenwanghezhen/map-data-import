import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {applyClaims} from '../src/source-facts.js';

const hash = data => createHash('sha256').update(data).digest('hex');
const cli=fileURLToPath(new URL('../bin/work-order.mjs',import.meta.url));
function sample(t) {
  const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'order-'));
  t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
  const file=name=>path.join(cwd,name);
  fs.mkdirSync(file('output'));
  const write=(name,value)=>fs.writeFileSync(file(name),JSON.stringify(value));
  const read=name=>JSON.parse(fs.readFileSync(file(name)));
  const job={stage:'white',mode:'create',input:{mapId:'map',inputRevision:'r1',
    block:{kind:'place',name:'Test pavilion',id:'a',x:20,y:30,w:16,h:9},
    neighbors:{north:[{kind:'road',id:'n',x:20,y:29,w:16,h:1}]}}};
  const recipe={format:1,stage:'white',width:16,depth:9,rotation:0,
    land:[{outer:[[0,0],[16,0],[16,9],[0,9]],holes:[]}],water:[]};
  write('job.json',job);
  write('output/recipe.json',recipe);
  function run(...args) {
    const r=spawnSync(process.execPath,[cli,...args],{cwd,encoding:'utf8'});
    assert.ifError(r.error);
    if (r.status!==0) {
      assert.equal(r.status,1);
      const error=JSON.parse(r.stderr);
      assert.equal(error.status,'blocked');
      throw Error(error.message);
    }
    return JSON.parse(r.stdout);
  }
  return {cwd,file,write,read,job,recipe,run};
}

test('whole-building evidence does not flatten a multilevel design',()=>{
  const row={id:'a',members:[{height:6},{base:4,height:2}]};
  const packet={revision:'r',records:[{entityId:'a',field:'height',scope:'whole-building',
    value:'7',unit:'m',quote:'7 m',reviewer:'test',url:'https://example.org/'}]};
  applyClaims({source:{format:'work-order'},revision:'r',units:{vertical:'m'},parcels:[row]},packet);
  assert.equal(row.facts[0].status,'confirmed');
  assert.deepEqual(row.members,[{height:6},{base:4,height:2}]);
});

const mass={id:'east',name:'Rotunda',basis:'Design study',rect:[1,2,4,3],height:5,primitive:'cylinder'};
const args=['--design','d.json','--out','source.json'];
test('snapshot, global coordinates, inspection and idempotent handoff',t=>{
  const {run,write,read,job}=sample(t);
  const {binding}=run('--inspect');
  assert.equal(binding.jobSha256,hash(JSON.stringify(job)));
  const design={binding,entrance:'north',members:[mass]};
  write('d.json',design);
  const receipt=run(...args);
  assert.deepEqual(run(...args),receipt);
  const source=read('source.json');
  assert.equal(source.revision,receipt.revision);
  assert.deepEqual(source.parcels[0].members[0].rect,[21,32,4,3]);
  assert.deepEqual(source.parcels[0].entryHint,[28,30]);
  assert.deepEqual(source.roads[0].rect,[20,29,16,1]);
  write('d.json',{...design,entrance:'west'});
  assert.throws(()=>run(...args),/EEXIST/);
  assert.equal(read('source.json').revision,receipt.revision);
  write('job.json',{...job,notes:'changed'});
  assert.throws(()=>run(...args),/jobSha256/);
});
test('rejects stale designs, duplicate IDs, missing basis and invalid terrain dimensions',t=>{
  const {run,write,recipe,file}=sample(t);
  const {binding}=run('--inspect');
  for (const [change,error] of [
    [{binding:{...binding,inputRevision:'old'}},/inputRevision/],
    [{members:[mass,mass]},/unique/],
    [{members:[{...mass,basis:''}]},/basis/],
    [{members:[{...mass,rect:[13,0,5,2]}]},/Outside block/]
  ]) {
    write('d.json',{binding,members:[mass],entrance:'none',...change});
    assert.throws(()=>run(...args),error);
  }
  write('output/recipe.json',{...recipe,width:8});
  assert.throws(()=>run('--inspect'),/matching/);
  assert.equal(fs.existsSync(file('source.json')),false);
});
test('text-only local study binds the exact bytes without needing a map ID',t=>{
  const {run,write,file,read}=sample(t);
  fs.writeFileSync(file('brief.txt'),'User brief');
  const opts=['--input','brief.txt'];
  const {binding,briefOnly}=run('--inspect',...opts);
  assert.equal(briefOnly,true);
  assert.match(binding.mapId,/^local-/);
  write('d.json',{binding,entrance:'none',members:[mass]});
  run(...args,...opts);
  assert.equal(read('source.json').source.context.briefOnly,true);
  fs.appendFileSync(file('brief.txt'),'!');
  assert.throws(()=>run(...args,...opts),/differs/);
});

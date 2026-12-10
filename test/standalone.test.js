import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';

const run=(...args)=>execFileSync(process.execPath,[fileURLToPath(new URL('../bin/map-data-import.js',import.meta.url)),...args],{encoding:'utf8'});

test('OSM and grid image produce independently versioned handoffs',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'map-import-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const sample=path.join(dir,'sample');
  run('example','--out',sample);
  for(const [mode,file,extra,unit] of [
    ['osm','block.osm',['--floor-height','3'],'m'],
    ['plan-image','plan.png',['--calibration',path.join(sample,'calibration.json'),'--draft-height','2'],'U']
  ]){
    const source=path.join(dir,mode+'.json'),intake=path.join(dir,mode+'-intake.json');
    run(mode,'--input',path.join(sample,file),'--map-id','demo','--out',source,...extra);
    run('intake','--input',source,'--out',intake);
    const snapshot=JSON.parse(fs.readFileSync(source)),facts=JSON.parse(fs.readFileSync(intake));
    assert.equal(snapshot.schema,'map-edit-assist.source/1');
    assert.equal(snapshot.units.horizontal,unit);
    assert.equal(facts.schema,'map-edit-assist.intake/1');
    assert.equal(facts.revision,snapshot.revision);
    assert.equal(facts.entities.length,2);
    assert.equal(facts.entities[0].cards.length,4);
  }
});

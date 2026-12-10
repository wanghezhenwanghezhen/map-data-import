#!/usr/bin/env node
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {parse} from '../src/args.js';
import {example} from '../src/example.js';
import {sourceIntake,stageResearch} from '../src/production-cards.js';
import {researchIntake} from '../src/gemini-intake.js';
const [command,...args]=process.argv.slice(2);
const python=process.env.MAP_IMPORT_PYTHON||(process.platform==='win32'?'python':'python3');
const script=name=>fileURLToPath(new URL('../scripts/'+name,import.meta.url));
try{
  if(!command||command==='--help'){
    console.log('map-data-import example --out DIR | install-gis | osm | plan-image | shop-catalog | intake | research | evidence');
  }else if(['example','intake','research','evidence'].includes(command)){
    const opt=parse(args);
    if(command==='evidence'&&!(opt.claims&&opt.sourceHost&&opt.out))throw Error('Supply --claims, --source-host and --out to verify cited sources');
    const value=command==='example'?example(opt.out):command==='intake'?sourceIntake(opt):command==='evidence'?await researchIntake(opt):await stageResearch(opt);
    console.log(JSON.stringify(value,null,2));
  }else{
    let argv;
    if(command==='install-gis'&&!args.length)argv=['-m','pip','install','-r',script('requirements.txt')];
    else if(command==='shop-catalog')argv=[script('import_shop_catalog.py'),...args];
    else if(['osm','plan-image'].includes(command))argv=[script('map_data_import.py'),command,...args];
    else throw Error('Unknown command or arguments: '+command);
    const run=spawnSync(python,['-X','utf8',...argv],{stdio:'inherit',windowsHide:true});
    if(run.error)throw run.error;
    process.exitCode=run.status??1;
  }
}catch(error){console.error(error.message);process.exitCode=1;}

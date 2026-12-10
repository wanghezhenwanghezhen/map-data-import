import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
const execute=promisify(execFile);
export async function sourceImport(opt){
  if(!['osm','plan-image'].includes(opt.format))throw Error('Expected osm or plan-image');
  const script=fileURLToPath(new URL('../scripts/map_data_import.py',import.meta.url));
  const keys={input:'input',out:'out',city:'city',mapId:'map-id',sourceUrl:'source-url',crs:'crs',rules:'rules',infillProposals:'infill-proposals',infillRetained:'infill-retained',calibration:'calibration',floorHeight:'floor-height',draftHeight:'draft-height'};
  const argv=[script,opt.format];
  for(const [key,flag] of Object.entries(keys)){
    if(opt[key]!=null)argv.push('--'+flag,String(opt[key]));
  }
  const {stdout}=await execute(process.env.MAP_IMPORT_PYTHON||(process.platform==='win32'?'python':'python3'),['-X','utf8',...argv],{windowsHide:true});
  return JSON.parse(stdout);
}

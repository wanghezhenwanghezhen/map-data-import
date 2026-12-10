import {candidateState,skillRegistry} from './selection.js';
import {validateDesignPacks} from './design-presets.js';
export const VERSION='1.8.0';
export const stages=['classify','research','inventory','massing','preview','analyze'];
export const modes=['manual','ai_managed','rules'];
export function need(ok,message){if(!ok)throw Error(message);}
const number=n=>typeof n==='number'&&Number.isFinite(n);
const isText=x=>typeof x==='string'&&x.trim().length>0;
export function validate(input) {
  for(const key of ['mapId','revision','profileVersion'])need(isText(input[key]),'Missing '+key);
  const u=input.units; need(u&&[u.horizontal,u.vertical].every(x=>['m','U'].includes(x)),'Declare horizontal and vertical units (m or U)');
  if(u.horizontal!==u.vertical||u.verticalToHorizontal!=null)need(number(u.verticalToHorizontal)&&u.verticalToHorizontal>0,'Mixed axes require verticalToHorizontal');
  if(u.heightCurve)need(u.heightCurve.length>=2&&u.heightCurve.every((p,i)=>p.length===2&&p.every(number)&&(!i||(p[0]>u.heightCurve[i-1][0]&&p[1]>=u.heightCurve[i-1][1]))),'Invalid measured-to-game height curve');
  need(Array.isArray(input.parcels)&&input.parcels.length,'Expected parcel inventory');
  skillRegistry(input.informationSkills);
  validateDesignPacks(input.designPresets,input.mapMeta,input.parcels);
  for(const p of input.parcels)if(p.selection!==undefined)need(candidateState(p)==='selected'&&p.selection.placement==='placed'&&p.rect&&p.placement!=='schematic-grid','Candidate not selected and placed: '+p.id);
  const ids=new Set();
  for(const [rows,road] of [[input.parcels,false],[input.roads??[],true],[input.sites??[],true]])for(const p of rows){
    need(isText(p.id)&&!ids.has(p.id),'Missing or duplicate object ID: '+p.id);ids.add(p.id);
    if(road||p.rect)need(p.rect?.length===4&&p.rect.every(number)&&p.rect[2]>0&&p.rect[3]>0,'Invalid rect: '+p.id);
    if(!road)need(isText(p.name),'Missing name: '+p.id);
    for(const v of [p.entrance,p.entryHint].filter(Boolean)) need(v.length===2&&v.every(number),'Invalid entry coordinates: '+p.id);
    const memberIds=new Set();
    for(const m of p.members??[]){
      need(isText(m.id)&&!memberIds.has(m.id),'Duplicate/missing member ID in '+p.id);memberIds.add(m.id);
      if(m.rings)need(m.rings.length>0&&m.rings.every(r=>r.length>=2&&r.length===m.rings[0].length&&r.every(v=>v.length===3&&v.every(number))),'Malformed rings: '+p.id+'/'+m.id);
      if(m.rect)need(m.rect.length===4&&m.rect.every(number)&&Math.min(...m.rect.slice(2))>0,'Invalid member rect');
      for(const n of [m.height,m.heightM,m.base].filter(x=>x!=null))need(number(n),'Invalid member height');
    }
  }
  for(const mode of [input.review?.default,...Object.values(input.review?.stageOverrides??{})].filter(Boolean))need(modes.includes(mode),'Unsupported review mode');
  for(const [k,v] of Object.entries(input.camera??{}))if(['azimuth','elevation'].includes(k))need(number(v),'Invalid camera '+k);
  return input;
}

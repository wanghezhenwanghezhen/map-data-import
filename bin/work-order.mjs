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
    const group = item.group ?? id;
    check(present(group), 'Invalid group: '+id);
    return {id, name, group, role:'building', primitive, basis, base, height,
      rect:[block.x+x,block.y+y,w,h], heightSource:'design.work-order'};
  });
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
  if (options.inspect) return {status:'inspected', ...context, notes:job.notes, referenceCount:job.references?.length ?? 0,
    required:['binding','entrance','members'],land:recipe.land,waterContours:recipe.water,
    designGuide:{binding:'Copy the full binding object from this inspection',
      entrance:'north | east | south | west | none (final map orientation)',
      members:'One or more masses. Local metres from NW in final map axes. Base is above land.',
      member:{id:'unique ID',name:'label',group:'building ID',rect:['east','south','width','depth'],
        primitive:'box | cylinder',base:0,height:'positive metres',basis:'constraint or explicit assumption'}}};
  check(options.design && options.out,'Supply --design and --out, or use --inspect');
  const design = read(options.design);
  for (const [key,value] of Object.entries(binding)) {
    check(design.binding?.[key]===value, 'Design differs from current '+key);
  }
  check(['north','east','south','west','none'].includes(design.entrance),'Invalid entrance in map orientation');
  const members = membersFor(block,design);
  const [x,y,w,h] = context.rect;
  const corners = [[x,y],[x+w,y],[x+w,y+h],[x,y+h],[x,y]];
  const parcel = {id:block.id,name,rect:context.rect,planningAction:'building',
    geometry:{type:'Polygon',coordinates:[corners]},members,sourceRef:block.id,
    heightSource:'design.work-order', height:Math.max(...members.map(m=>m.base+m.height)),
    needs:['verified height'], facts:[]};
  if (present(design.use)) {
    parcel.use=design.use;
    parcel.facts.push({field:'use',value:design.use,scope:'whole-building',status:'design',source:'work-order design'});
  }
  const entrancePoint = {north:[x+w/2,y],east:[x+w,y+h/2],south:[x+w/2,y+h],west:[x,y+h/2]}[design.entrance];
  if (entrancePoint) {
    parcel.entryHint=entrancePoint;
    parcel.entranceSource='design: side midpoint, not a measured door';
  }
  const source = {
    schema:'map-edit-assist.source/1', stage:'candidate', profileVersion:'work-order/1',
    mapId, title:snapshot.mapName || name, mapMeta:{city:options.city ?? null},
    units:{horizontal:'m',vertical:'m'}, parcels:[parcel], roads, sites:[],
    source:{format:'work-order',sha256:digest(JSON.stringify(snapshot)),issues:[],network:[],points:{},
      context:{...context,entrance:design.entrance}},
    layout:{method:'work-order',placements:[],unplaced:[]}
  };
  source.revision=digest(JSON.stringify(source));
  const bytes=Buffer.from(JSON.stringify(source,null,2));
  fs.mkdirSync(path.dirname(path.resolve(options.out)),{recursive:true});
  try {
    fs.writeFileSync(options.out,bytes,{flag:'wx'});
  } catch (error) {
    if (error.code!=='EEXIST' || !fs.lstatSync(options.out).isFile() || !fs.readFileSync(options.out).equals(bytes)) throw error;
  }
  return {status:'candidate',...binding,revision:source.revision,sourceSha256:digest(bytes),members:members.length};
}

try {
  const {values} = parseArgs({options:{
    input:{type:'string',default:'job.json'},recipe:{type:'string',default:'output/recipe.json'},
    design:{type:'string'},city:{type:'string'},out:{type:'string'},
    inspect:{type:'boolean'},help:{type:'boolean'}
  }});
  if (values.help) console.log('work-order [--input job.json] [--recipe output/recipe.json] (--inspect | --design design.json --out source.json)');
  else {
    check(values.input,'Supply --input snapshot.json');
    console.log(JSON.stringify(convert(values)));
  }
} catch (error) {
  console.error(JSON.stringify({status:'blocked',message:error.message}));
  process.exitCode=1;
}

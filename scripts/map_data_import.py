"""Create a versioned review handoff from OpenStreetMap or a calibrated plan image."""
import argparse
from collections import deque
import hashlib
import json
import math
from pathlib import Path
import re
import sys

import osmium
from PIL import Image
from pyproj import CRS, Transformer
from shapely import constrained_delaunay_triangles, from_wkb
from shapely.geometry import mapping, shape, Point, box
from shapely.ops import transform
from shapely.strtree import STRtree


def digest(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def read(path):
    return json.loads(path.read_text(encoding='utf-8-sig'))


def require(condition, message):
    if not condition:
        raise ValueError(message)


def positive(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value > 0


def rect(poly):
    x, y, X, Y = poly.bounds
    return [x, y, X - x, Y - y]


def unit_number(text, unit=''):
    m = re.fullmatch(r'(\d+(?:\.\d+)?)\s*' + unit, str(text).strip(), re.I)
    return float(m[1]) if m and positive(float(m[1])) else None


def polygons(poly):
    return list(poly.geoms) if poly.geom_type == 'MultiPolygon' else [poly]


def make_row(uid, name, poly, height, origin, role='building'):
    xywh = rect(poly)
    members = []
    for part in polygons(poly):
        # The existing GLB renderer uses convex caps. Tessellate concavities and holes.
        pieces = ([part] if not part.interiors and part.equals(part.convex_hull)
                  else list(constrained_delaunay_triangles(part).geoms))
        for piece in pieces:
            loop = list(piece.exterior.coords)[:-1]
            idx = len(members)
            item = dict(id=f'{uid}/m{idx+1}', name=name, group=uid, role=role,
                        rect=rect(piece), outlineXY=loop, heightSource=origin)
            if height is not None:
                item['rings'] = [[[x, y, z] for x, y in loop] for z in [0, height]]
                item['height'] = height
            members.append(item)
    return dict(id=uid,name=name,rect=xywh,geometry=mapping(poly),members=members,
                boundaryRing=list(polygons(poly)[0].exterior.coords)[:-1],
                planningAction='building' if role=='building' else 'site',
                height=height,heightSource=origin,classification={},designTags=[])


def import_osm(args):
    source = args.input
    transformer = None
    raw_areas, raw_roads, points, issues = {}, [], {}, []
    meta = {}
    area_ways = {}
    expected = set()
    factory = osmium.geom.WKBFactory()
    relation_count = 0
    for obj in osmium.FileProcessor(source).with_locations().with_areas():
        tags = dict(obj.tags)
        if obj.is_node() and obj.location.valid():
            if transformer is None:
                lon, lat = obj.location.lon, obj.location.lat
                require(-80 <= lat <= 84 or args.crs, 'Choose a projected metric CRS for polar areas')
                code = args.crs or ((32600 if lat >= 0 else 32700) + min(60,int((lon+180)//6)+1))
                crs = CRS.from_user_input(code)
                require(crs.is_projected and all(abs(a.unit_conversion_factor-1)<1e-9 for a in crs.axis_info[:2]),'Projected CRS must use metres')
                transformer = Transformer.from_crs(4326,crs,always_xy=True)
                x0,y0 = transformer.transform(lon,lat)
                meta = dict(crs=crs.to_string(),origin=[x0,y0],axes=['east','south','up'])
            if tags.get('entrance') or tags.get('name') or tags.get('amenity'):
                points[str(obj.id)] = dict(tags=tags,lon=obj.location.lon,lat=obj.location.lat)
        elif obj.is_way():
            if tags.get('highway'):
                if all(n.location.valid() for n in obj.nodes):
                    raw_roads.append((obj.id,tags,[(n.ref,n.location.lon,n.location.lat) for n in obj.nodes]))
                else:
                    issues.append(dict(id=f'way/{obj.id}',reason='incomplete road nodes'))
            if tags.get('building') or tags.get('building:part'):
                expected.add(f'way/{obj.id}')
        elif obj.is_relation():
            relation_count += 1
            if tags.get('building') or tags.get('building:part'):
                key=f'relation/{obj.id}'
                expected.add(key)
                area_ways[key] = {f'way/{m.ref}' for m in obj.members if m.type=='w' and m.role in ('outer','')}
        elif obj.is_area() and (tags.get('building') or tags.get('building:part')):
            key=('way/' if obj.from_way() else 'relation/')+str(obj.orig_id())
            try:
                geo=from_wkb(bytes.fromhex(factory.create_multipolygon(obj)))
                require(geo.is_valid and geo.area>0,'invalid polygon')
                raw_areas[key]=(geo,tags,obj.version)
            except (RuntimeError,ValueError) as exc:
                issues.append(dict(id=key,reason=str(exc)))
    require(transformer is not None,'No valid OSM nodes')
    def project(x,y,z=None):
        X,Y=transformer.transform(x,y)
        return X-x0,y0-Y
    def project_geometry(g):
        return transform(project,g)
    absorbed=set()
    for key,ways in area_ways.items():
        if key in raw_areas:
            absorbed.update(ways)
    for key in sorted(expected-set(raw_areas)-absorbed):
        issues.append(dict(id=key,reason='unclosed or missing relation/way geometry'))
    converted={k:(project_geometry(g),t,v) for k,(g,t,v) in raw_areas.items() if k not in absorbed}
    outlines=[(k,g) for k,(g,t,v) in converted.items() if t.get('building') not in (None,'no')]
    shapes=[g for _,g in outlines]
    tree=STRtree(shapes)
    records=[]
    for key,(poly,tags,version) in sorted(converted.items()):
        if tags.get('building')=='no' or (not tags.get('building') and tags.get('building:part')=='no'):
            continue
        if tags.get('building:part') and any(shapes[i].covers(poly) and outlines[i][0]!=key for i in tree.query(poly)):
            issues.append(dict(id=key,reason='part retained as source detail; enclosing outline used for draft',tags=tags))
            continue
        raw=unit_number(tags.get('height'),'m?')
        levels=unit_number(tags.get('building:levels'))
        height,origin=(raw,'osm.height') if raw else ((levels*args.floor_height,'inferred.levels') if levels and args.floor_height else (args.draft_height,'design.placeholder' if args.draft_height else 'unknown'))
        name=tags.get('name:zh') or tags.get('name') or key
        p=make_row(key,name,poly,height,origin)
        p.update(sourceRef='https://www.openstreetmap.org/'+key,osmVersion=version,rawTags=tags,
                 use=tags.get('building:use') or tags.get('amenity') or tags.get('shop') or tags.get('tourism'))
        records.append(p)
    roads=[]; network=[]
    for uid,tags,nodes in raw_roads:
        line=[list(project(x,y)) for _,x,y in nodes]
        if len(line)<2:continue
        network.append(dict(id=f'way/{uid}',nodes=[str(n) for n,_,_ in nodes],xy=line,tags=tags))
    row_shapes=[shape(p['geometry']) for p in records]
    row_index=STRtree(row_shapes)
    for k,v in points.items():
        v['xy']=list(project(v.pop('lon'),v.pop('lat')))
        poi_name=v['tags'].get('name:zh') or v['tags'].get('name')
        if not poi_name:continue
        point=Point(v['xy'])
        for idx in row_index.query(point,predicate='within'):
            records[idx].setdefault('identityCandidates',[]).append(
                dict(name=poi_name,sourceRef='node/'+k,basis='named point within outline',status='needs_review'))
    return records,roads,dict(transform=meta,network=network,points=points,issues=issues,relationsRead=relation_count,
                            attribution='© OpenStreetMap contributors · ODbL 1.0',sourceUrl=args.source_url)


def import_plan(args):
    cfg=read(args.calibration)
    image=Image.open(args.input).convert('RGB')
    if cfg.get('sourceImageSHA256'):
        require(cfg['sourceImageSHA256']==digest(args.input),'Plan image digest changed')
    l,t,r,b=cfg['frame']; nx,ny=cfg['grid']; step=cfg['unitsPerCell']
    require(0<=l<r<=image.width and 0<=t<b<=image.height and isinstance(nx,int) and isinstance(ny,int) and 0<nx*ny<=500000 and min(nx,ny)>0 and positive(step),'Invalid frame/grid/calibration')
    palette=cfg['palette']; require('blank' in palette and all(len(c)==3 and all(isinstance(v,int) and 0<=v<=255 for v in c) for c in palette.values()),'Invalid color legend')
    cells={};issues=[]
    for y in range(ny):
        for x in range(nx):
            samples=[]
            for dx,dy in [(0.25,0.25),(.75,.25),(.5,.5),(.25,.75),(.75,.75)]:
                rgb=image.getpixel((int(l+(x+dx)*(r-l)/nx),int(t+(y+dy)*(b-t)/ny)))
                distances={k:sum((a-c)**2 for a,c in zip(rgb,col)) for k,col in palette.items()}
                k=min(distances,key=distances.get)
                if distances[k]<=cfg.get('colorTolerance',45)**2:samples.append(k)
            votes=sorted(((samples.count(k),k) for k in set(samples)),reverse=True)
            if not votes or votes[0][0]<3:
                issues.append(dict(cell=[x,y],reason='uncertain colour'));continue
            if votes[0][1]!='blank':cells[x,y]=votes[0][1]
    records=[];roads=[];used=set()
    def add(uid,name,kind,pixels):
        from shapely import union_all
        if kind=='road':
            for x,y in pixels:roads.append(dict(id=f'road/{x}/{y}',rect=[x*step,y*step,step,step]))
            return
        poly=union_all([box(x*step,y*step,(x+1)*step,(y+1)*step) for x,y in pixels])
        landscape=kind=='landscape'
        row=make_row(uid,name,poly,0 if landscape else args.draft_height,'plan.surface' if landscape else ('design.placeholder' if args.draft_height else 'unknown'),'site' if landscape else 'building')
        row.update(planKind=kind,recognition='calibrated-grid',sourceCells=len(pixels))
        records.append(row)
    for row in cfg.get('annotations',[]):
        x,y,w,h=row['rect']; pixels={(i,j) for i in range(x,x+w) for j in range(y,y+h)}
        require(pixels and not pixels&used and 0<=x<x+w<=nx and 0<=y<y+h<=ny,'Invalid or overlapping annotation')
        used.update(pixels)
        agreement=sum(cells.get(c)==row['kind'] for c in pixels)/len(pixels)
        if agreement<cfg.get('minAgreement',0.8):
            issues.append(dict(id=row['id'],reason='annotation/color conflict',agreement=agreement));continue
        add(row['id'],row.get('name') or row['id'],row['kind'],sorted(pixels))
    for cell,kind in sorted(cells.items()):
        if cell in used:continue
        group=[];queue=deque([cell]);used.add(cell)
        while queue:
            x,y=queue.popleft();group.append((x,y))
            for n in [(x-1,y),(x+1,y),(x,y-1),(x,y+1)]:
                if n not in used and cells.get(n)==kind:used.add(n);queue.append(n)
        uid=f'plan/{kind}/{cell[0]}-{cell[1]}'
        add(uid,uid,kind,group)
    return records,roads,dict(frame=cfg['frame'],grid=cfg['grid'],unitsPerCell=step,issues=issues,
                            calibrationSha256=digest(args.calibration),network=[],points={})


def main():
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('format',choices=['osm','plan-image'])
    ap.add_argument('--input',type=Path,required=True);ap.add_argument('--out',type=Path,required=True)
    ap.add_argument('--map-id',required=True);ap.add_argument('--city');ap.add_argument('--source-url');ap.add_argument('--crs')
    ap.add_argument('--draft-height',type=float,help='Explicit provisional height in output units')
    ap.add_argument('--floor-height',type=float,help='Metres per storey for estimating from OSM levels')
    ap.add_argument('--calibration',type=Path);ap.add_argument('--rules',type=Path)
    ap.add_argument('--infill-proposals',type=Path,help='Existing georeferenced ridge/wing/store design proposals')
    ap.add_argument('--infill-retained',type=Path,help='Upstream retained proposal IDs after clearance')
    ap.add_argument('--infill-decisions',type=Path,help='Attended, batch-bound per-proposal review file')
    args=ap.parse_args()
    require(args.infill_proposals or not (args.infill_retained or args.infill_decisions), 'Supply --infill-proposals')
    require(not args.out.exists(),'Output exists; choose a new revision file')
    require(all(v is None or positive(v) for v in (args.draft_height,args.floor_height)),'Heights must be positive finite numbers')
    require(args.format=='osm' or args.calibration,'Image needs frame, grid and legend calibration JSON')
    rows,roads,details=import_osm(args) if args.format=='osm' else import_plan(args)
    require(rows,'No usable building or landscape areas')
    require(len({p['id'] for p in rows+roads})==len(rows)+len(roads),'Duplicate object IDs')
    unit='m' if args.format=='osm' else 'U'
    source=dict(format=args.format,sha256=digest(args.input),**details)
    layout={'method':'preserve-source','placements':[],'unplaced':[]}
    if args.rules:
        from map_layout import propose
        layout=propose(read(args.rules),rows,unit)
        layout['rulesSha256']=digest(args.rules)
        for item in layout['placements']:
            p=make_row(item['id'],item['id'],shape(item['footprint']),args.draft_height,
                       'design.placeholder' if args.draft_height else 'unknown')
            p.update(placement='trial',sourceRef=layout['rulesSha256'],use='design candidate')
            rows.append(p)
    for p in rows:
        p['needs'] = ([ 'identity' ] if p['name']==p['id'] else []) + ([] if p.get('use') else ['use'])
        if p['heightSource'] in ('design.placeholder','inferred.levels','unknown'):p['needs'].append('height')
    options=dict(floorHeight=args.floor_height,draftHeight=args.draft_height)
    project=dict(mapId=args.map_id,profileVersion='source-preview/1',title=args.city or args.map_id,
                 mapMeta={'city':args.city},units={'horizontal':unit,'vertical':unit},parcels=rows,roads=roads,sites=[],
                 source=source,layout=layout,options=options,stage='candidate',schema='map-edit-assist.source/1')
    project['revision']=hashlib.sha256(json.dumps(project,sort_keys=True,allow_nan=False).encode()).hexdigest()
    if args.infill_proposals:
        from map_infill import review_infill
        review_infill(project,read(args.infill_proposals),read(args.infill_retained) if args.infill_retained else None,
                      read(args.infill_decisions) if args.infill_decisions else None,make_row)
    args.out.parent.mkdir(parents=True,exist_ok=True)
    data=json.dumps(project,ensure_ascii=False,allow_nan=False,separators=(',',':')).encode()
    import tempfile,os
    with tempfile.NamedTemporaryFile(dir=args.out.parent,delete=False) as tmp:
        tmp.write(data)
    try:
        # Windows rename refuses to replace an existing file and also works on exFAT.
        if os.name == 'nt':
            os.rename(tmp.name, args.out)
        else:
            os.link(tmp.name, args.out)
    finally:
        Path(tmp.name).unlink(missing_ok=True)
    print(json.dumps({'revision':project['revision'],'objects':len(rows),'issues':len(details['issues']),
                      **({'infillBatch':project['infill']['batch'],'adopted':project['infill']['adopted']} if args.infill_proposals else {})}))


if __name__=='__main__':
    main()

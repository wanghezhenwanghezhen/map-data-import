"""Review existing metric infill proposals. Local X points east and local Y points south."""
from hashlib import sha256
import json
from math import cos, sin, isfinite
import sys

from pyproj import Transformer
from shapely.geometry import Polygon, LineString, box, shape, mapping
from shapely.strtree import STRtree


def check(ok, message):
    if not ok:
        raise ValueError(message)


def fingerprint(value):
    return sha256(json.dumps(value, sort_keys=True, allow_nan=False).encode()).hexdigest()


def review_infill(project, proposals, upstream_ids, decisions, make_row, confirm=None):
    check(project['source']['format'] == 'osm', 'Infill import requires a metric OSM snapshot')
    check(isinstance(proposals, list) and proposals, 'Expected a nonempty proposal list')
    meta = project['source']['transform']
    projection = Transformer.from_crs(4326, meta['crs'], always_xy=True)
    X, Y = meta['origin']
    originals = list(project['parcels'])
    buildings = [shape(p['geometry']) for p in originals]
    roads = [LineString(w['xy']) for w in project['source']['network']]
    building_index = STRtree(buildings)
    road_index = STRtree(roads)
    bounds = [g.bounds for g in buildings + roads]
    extent = box(min(b[0] for b in bounds), min(b[1] for b in bounds),
                 max(b[2] for b in bounds), max(b[3] for b in bounds))
    # Coverage is an observed bounding envelope. Land/water/clearance need upstream review.
    batch = fingerprint([project['revision'], proposals, upstream_ids])
    ids = [p['id'] for p in proposals]
    check(len(ids) == len(set(ids)) and all(isinstance(s,str) and s for s in ids), 'Invalid proposal IDs')
    if upstream_ids is not None:
        check(isinstance(upstream_ids,list) and len(set(upstream_ids)) == len(upstream_ids)
              and set(upstream_ids) <= set(ids), 'Unknown or duplicate upstream ID')
    choices = {}
    if decisions is not None:
        check(decisions.get('batch') == batch and isinstance(decisions.get('decisions'),list), 'Stale proposal review')
        for d in decisions['decisions']:
            check(d['id'] in ids and d['id'] not in choices and d['decision'] in ('adopt','return')
                  and d.get('reason','').strip() and d.get('reviewer','').strip(), 'Invalid proposal decision')
            choices[d['id']] = d
    result = []
    accepted = []
    for p in proposals:
        uid = p['id']
        check(p['kind'] in ('ridge','wing','store') and all(type(p[k]) in (int,float)
              and isfinite(p[k]) and p[k]>0 for k in ('w','d','h')), 'Invalid prototype or metric dimensions')
        a = p['angle']
        lon,lat = p['lonlat']
        check(isfinite(a) and -180<=lon<=180 and -90<=lat<=90,'Invalid location or angle')
        east,north = projection.transform(lon,lat)
        x,y = east-X,Y-north
        def corner(u,v):
            return [x+p['w']*u*cos(a)+p['d']*v*sin(a),y-p['w']*u*sin(a)+p['d']*v*cos(a)]
        poly=Polygon([corner(u,v) for u,v in [(-.5,-.5),(.5,-.5),(.5,.5),(-.5,.5)]])
        blocks=[]
        if upstream_ids is not None and uid not in upstream_ids: blocks.append('withdrawn-upstream')
        if not extent.covers(poly): blocks.append('outside-observed-envelope')
        if len(building_index.query(poly, predicate='intersects')): blocks.append('overlaps-existing-footprint')
        if len(road_index.query(poly, predicate='intersects')): blocks.append('intersects-road-centerline')
        decision=choices.get(uid)
        entry=dict(id=uid, proposal=p, geometry=mapping(poly), blockers=blocks, status='pending')
        if decision:
            entry.update(decision=decision,status='returned' if decision['decision']=='return' else 'adopted')
            if decision['decision']=='adopt':
                check(not blocks and not any(poly.intersects(g) for g in accepted), 'Cannot adopt conflicting proposal '+uid)
                accepted.append(poly)
                row_id='infill/'+uid
                check(all(row['id']!=row_id for row in project['parcels']), 'Duplicate parcel ID')
                row=make_row(row_id,p.get('name',uid),poly,p['h'],'design.proposal')
                row.update(sourceRef=batch, provenance='adopted-design-proposal', designProposal=uid,
                           use=p.get('land'), needs=['verify designed footprint and height'])
                project['parcels'].append(row)
        result.append(entry)
    if choices:
        if confirm is None:
            check(sys.stdin.isatty(), 'Human review requires an attended terminal')
            for uid, d in choices.items():
                print(uid, d['decision'], d['reviewer'], d['reason'], file=sys.stderr)
            confirm=lambda code: input('Review '+str(len(choices))+' infill decisions. Type '+code+' to apply: ')==code
        check(confirm(batch[-8:]),'Infill review cancelled')
    project['infill']=dict(method='import-existing',sourceRevision=project['revision'],batch=batch,
                           observed=len(originals),candidates=result,adopted=len(accepted),
                           checks=['observed envelope','building footprints','road centerlines','adopted peers'],
                           upstreamFiltered=upstream_ids is not None,
                           unresolvedChecks=['land-use coverage','water clearance','landmark buffers','road widths'])
    project.pop('revision')
    project['revision']=fingerprint(project)

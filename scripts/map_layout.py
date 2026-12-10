"""Rank user-supplied local XY candidates against fixed site geometry."""
import math
from shapely.geometry import shape
from shapely.strtree import STRtree


def propose(rules, existing, unit):
    if unit != 'm' or rules['unit'] != unit:
        raise ValueError('This score expects metric walking distances and offsets')
    weight = rules['walkWeight']
    if not 0 <= weight <= 1:
        raise ValueError('walkWeight must be between 0 and 1')
    if not rules.get('revision') or not rules.get('reference'):
        raise ValueError('Supply geometry reference and rule revision')
    fixed = [shape(row['geometry']) for row in existing]
    forbidden = [shape(g) for g in rules.get('exclusions', [])]
    obstacles = fixed + forbidden
    index = STRtree(obstacles)
    placements, unplaced, audit, occupied = [], [], [], []
    seen = set()
    for target in rules['targets']:
        uid = target['id']
        if uid in seen or uid in {row['id'] for row in existing}:
            raise ValueError('Duplicate or locked target '+uid)
        seen.add(uid)
        options = []
        lot = shape(target['buildable'])
        if not lot.is_valid or lot.area <= 0:
            raise ValueError('Invalid buildable area')
        ids = set()
        for candidate in target['candidates']:
            cid = candidate['id']
            if cid in ids:
                raise ValueError('Duplicate candidate '+cid)
            ids.add(cid)
            g = shape(candidate['footprint'])
            if g.geom_type not in ('MultiPolygon','Polygon') or not g.is_valid or g.area<=0:
                raise ValueError('Invalid footprint')
            walk = candidate['walkM']
            if not math.isfinite(walk) or walk < 0 or not candidate.get('walkSource'):
                raise ValueError('Supply sourced walking distance')
            ax,ay = target['anchor']
            offset = math.hypot(g.centroid.x-ax,g.centroid.y-ay)
            cost = weight*walk+(1-weight)*offset
            if not math.isfinite(cost):
                raise ValueError('Invalid anchor or cost')
            reason = None
            if not lot.covers(g):
                reason = 'outside buildable area'
            elif any(g.intersection(obstacles[i]).area>1e-8 for i in index.query(g)) or any(g.intersection(p).area>1e-8 for p in occupied):
                reason = 'overlap'
            audit.append(dict(target=uid,candidate=cid,cost=cost,offsetM=offset,walkM=walk,walkSource=candidate['walkSource'],excluded=reason))
            if not reason:
                options.append((cost,cid,g))
        if options:
            cost,cid,g=min(options,key=lambda item:(item[0],item[1]))
            placements.append(dict(id=uid,candidate=cid,footprint=g.__geo_interface__,cost=cost))
            occupied.append(g)
        else:
            unplaced.append(dict(id=uid,reason='no feasible candidate'))
    return dict(method='rank-candidates/1',ruleRevision=rules['revision'],reference=rules['reference'],
                order='declared target priority, tie by candidate ID',placements=placements,unplaced=unplaced,audit=audit)

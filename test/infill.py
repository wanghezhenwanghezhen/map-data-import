import copy
from pathlib import Path
import sys
import unittest
from math import pi
from pyproj import Transformer
from shapely.geometry import mapping,box,shape
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'scripts'))
from map_infill import review_infill

class Infill(unittest.TestCase):
    def test_decisions_rotation_and_upstream_clearance(self):
        X,Y=Transformer.from_crs(4326,32650,always_xy=True).transform(116.4,39.9)
        source={'revision':'sample','parcels':[{'id':'building/1','geometry':mapping(box(40,40,50,50))}],
            'source':{'format':'osm','transform':{'crs':'EPSG:32650','origin':[X,Y]},
                      'network':[{'xy':[[-100,-100],[100,-100]]}]}}
        item={'id':'a','kind':'wing','lonlat':[116.4,39.9],'angle':pi/2,'w':12,'d':4,'h':3}
        proposed=[item,{**item,'id':'b'}]
        def run(decisions,confirmed=True,items=proposed):
            result=copy.deepcopy(source)
            review_infill(result,items,['a'],decisions,lambda id,*args:{'id':id},lambda _:confirmed)
            return result
        draft=run(None)
        a,b=draft['infill']['candidates'];self.assertIn('withdrawn-upstream',b['blockers'])
        self.assertEqual(a['blockers'],[]);self.assertEqual(len(draft['parcels']),1)
        coords=list(shape(a['geometry']).exterior.coords)
        self.assertAlmostEqual(coords[1][1]-coords[0][1],-12)
        d={'batch':draft['infill']['batch'],'decisions':[{'id':'a','decision':'adopt','reason':'test only','reviewer':'fixture'},
                        {'id':'b','decision':'return','reason':'upstream clearance','reviewer':'fixture'}]}
        result=run(d);self.assertEqual(len(result['parcels']),2);self.assertEqual(result['parcels'][0],source['parcels'][0])
        self.assertEqual(result['infill']['candidates'][1]['status'],'returned')
        self.assertEqual(result['parcels'][1]['provenance'],'adopted-design-proposal')
        with self.assertRaisesRegex(ValueError,'Stale'):run(d,items=[{**item,'h':4},proposed[1]])
        with self.assertRaisesRegex(ValueError,'cancelled'):run(d,False)
        d['decisions'][1]['decision']='adopt'
        with self.assertRaisesRegex(ValueError,'conflicting'):run(d)

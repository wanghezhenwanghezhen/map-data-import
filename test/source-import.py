"""Run with python -m unittest discover -s test -p source-import.py."""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from PIL import Image
import osmium

ROOT=Path(__file__).resolve().parents[1]
class DualSource(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.folder=Path(self.temp.name)

    def convert(self,kind,src,out,*args,success=True):
        dest=self.folder/out
        command=[sys.executable,str(ROOT/'scripts/map_data_import.py'),kind,'--input',str(src),
                 '--out',str(dest),'--map-id','example',*map(str,args)]
        result=subprocess.run(command,capture_output=True)
        self.assertEqual(result.returncode==0,success,result.stderr.decode('utf-8','replace'))
        if success:return json.loads(dest.read_text(encoding='utf-8'))

    def test_xml_pbf_and_missing_height(self):
        source=self.folder/'test.osm'
        source.write_text('<osm version="0.6">'+''.join(
            f'<node id="{i}" lat="{y}" lon="{x}"/>' for i,x,y in
            [(1,116.30,39.9),(2,116.301,39.9),(3,116.301,39.901),(4,116.30,39.901)])+
            '<node id="5" lon="116.3005" lat="39.9005"><tag k="name" v="Library"/></node>'+
            '<way id="8">'+''.join(f'<nd ref="{i}"/>' for i in [1,2,3,4,1])+
            '<tag k="building" v="yes"/><tag k="building:levels" v="2"/></way></osm>')
        pbf=self.folder/'test.osm.pbf'
        with osmium.SimpleWriter(pbf) as writer:
            for obj in osmium.FileProcessor(source):writer.add(obj)
        a=self.convert('osm',source,'a.json')
        b=self.convert('osm',pbf,'b.json')
        self.assertEqual(a['parcels'],b['parcels'])
        row=a['parcels'][0]
        self.assertEqual(row['id'],'way/8')
        self.assertEqual(row['identityCandidates'][0]['name'],'Library')
        self.assertEqual(row['heightSource'],'unknown')
        self.assertFalse(any('rings' in m for m in row['members']))
        c=self.convert('osm',pbf,'level.json','--floor-height',3)
        self.assertEqual(c['parcels'][0]['height'],6)
        self.convert('osm',source,'a.json',success=False)

    def test_plan_hole_and_unmatched_annotation(self):
        img=Image.new('RGB',(30,30),'black');img.paste('white',(10,10,20,20))
        src=self.folder/'grid.png';img.save(src)
        cfg=dict(frame=[0,0,30,30],grid=[3,3],unitsPerCell=1,
                 palette={'single':[0,0,0],'blank':[255,255,255]},
                 annotations=[dict(id='rejected',kind='single',rect=[1,1,1,1])])
        cal=self.folder/'grid.json';cal.write_text(json.dumps(cfg))
        a=self.convert('plan-image',src,'grid-out.json','--calibration',cal,'--draft-height',2)
        self.assertEqual(a['units']['horizontal'],'U')
        self.assertEqual(len(a['parcels']),1)
        self.assertEqual(len(a['parcels'][0]['geometry']['coordinates']),2)
        self.assertEqual(a['source']['issues'][0]['id'],'rejected')

if __name__=='__main__':unittest.main()

"""Pin one shop and its existing prototype assets from a production CSV."""
import argparse
import csv
import hashlib
import json
from pathlib import Path
import shutil
import tempfile


def digest(file):
    with file.open('rb') as stream:
        return hashlib.file_digest(stream,'sha256').hexdigest()


def import_shop(csv_file, uid, version, out):
    csv_file=csv_file.resolve()
    with csv_file.open(encoding='utf-8-sig',newline='') as f:
        rows=[r for r in csv.DictReader(f) if r['原编号']==uid and r['有效版本']==version]
    if len(rows)!=1:
        raise ValueError('Expected one exact shop ID and version')
    row=rows[0]
    if out.exists():
        raise ValueError('Choose a new catalog directory')
    out.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.TemporaryDirectory(dir=out.parent) as scratch:
        batch=Path(scratch)/'catalog'
        batch.mkdir()
        assets=[]
        for key,name in [('参考图','reference'),('实渲图','render'),('模型文件','model')]:
            file=(csv_file.parent/row[key]).resolve(strict=True)
            if not file.is_file() or not file.is_relative_to(csv_file.parent):
                raise ValueError('Catalog asset outside source directory')
            dest=batch/(name+file.suffix.lower())
            shutil.copyfile(file,dest)
            assets.append(dict(role=key,file=dest.name,sha256=digest(dest)))
        origin=dict(csvSha256=digest(csv_file),rowId=uid,version=version)
        records=[dict(kind='shop-profile',id=uid,version=version,name=row['建筑名称'],program=row['建筑名称'],origin=origin),
                 dict(kind='prototype',id=uid,version=version,form=row['同构原型'],parts=[row['同构原型']],
                      revisionNote=row['最新修订'],assets=assets,origin=origin)]
        catalog=[]
        for obj in records:
            f=batch/(obj['kind']+'.json')
            f.write_text(json.dumps(obj,ensure_ascii=False,indent=2),encoding='utf8')
            catalog.append(dict(kind=obj['kind'],id=uid,version=version,file=f.name,sha256=digest(f)))
        (batch/'catalog.json').write_text(json.dumps(catalog,ensure_ascii=False,indent=2),encoding='utf8')
        batch.rename(out)
    return dict(id=uid,version=version,assets=len(assets),csvSha256=origin['csvSha256'])


if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input',type=Path,required=True)
    parser.add_argument('--id',required=True)
    parser.add_argument('--version',required=True)
    parser.add_argument('--out',type=Path,required=True)
    a=parser.parse_args()
    print(json.dumps(import_shop(a.input,a.id,a.version,a.out),ensure_ascii=False))

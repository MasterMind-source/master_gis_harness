"""Independent reader for published files in the E2E tool table."""
from hashlib import sha256
from html.parser import HTMLParser
import json
from pathlib import Path
import sys
import zipfile

job = json.load(sys.stdin)
path = Path('/input') / job['name']
suffix = path.suffix.lower()
result = {}
if suffix in ('.tif', '.tiff', '.png', '.geojson', '.gpkg'):
    from osgeo import gdal
    gdal.UseExceptions()
    driver = {'.gpkg': 'GPKG', '.geojson': 'GeoJSON', '.png': 'PNG'}.get(suffix, 'GTiff')
    ds = gdal.OpenEx(str(path), allowed_drivers=[driver])
    if ds.RasterCount:
        import numpy as np
        sums = []
        stats = []
        for i in range(ds.RasterCount):
            band = ds.GetRasterBand(i+1)
            pixels = band.ReadAsArray()[band.GetMaskBand().ReadAsArray() != 0]
            stats.append(dict(valid=pixels.size, minimum=float(pixels.min()), maximum=float(pixels.max()),
                              mean=float(pixels.mean(dtype=float)), values=pixels.tolist() if pixels.size <= 64 else None))
            sums.append(float(np.sum(pixels, dtype=float)))
        if suffix == '.png':
            if not any(s['maximum'] > s['minimum'] for s in stats[:3]):
                raise ValueError('Blank image')
            result['nonempty'] = True
        else:
            crs = ds.GetSpatialRef()
            epsg = crs.GetAuthorityCode(None) if crs.GetAuthorityName(None) == 'EPSG' else None
            result.update(epsg=int(epsg) if epsg else None, transform=ds.GetGeoTransform())
            if not epsg:
                result['projection'] = crs.GetAttrValue('PROJECTION')
        result.update(stats=stats, bands=ds.RasterCount, cells=pixels.size, sums=sums, lastSum=sums[-1],
                      width=ds.RasterXSize, height=ds.RasterYSize)
        if pixels.size <= 64:
            result['classes'] = pixels.tolist()
    else:
        layer = ds.GetLayer(0)
        rows = []
        area = 0
        for f in layer:
            geom = f.GetGeometryRef()
            if geom.IsEmpty() or not geom.IsValid():
                raise ValueError('Invalid feature')
            rows.append(dict(geometry=geom.ExportToWkt(), attributes=f.items()))
            if geom.GetDimension() == 2:
                area += geom.GetArea()
        result.update(rows=rows, area=area)
        layer.ResetReading()
        feature = layer.GetNextFeature()
        result.update(features=layer.GetFeatureCount(), epsg=int(layer.GetSpatialRef().GetAuthorityCode(None)),
                      first=feature.GetFieldAsString(0))
elif suffix == '.nc':
    import netCDF4
    import numpy as np
    with netCDF4.Dataset(path, 'r') as ds:
        bins = len(ds.dimensions['time'])
        data = np.ma.masked_invalid(ds['value'][:])
        support = [ds[key][i].ravel().tolist() for i in range(bins)
                   for key in ('n_total', 'n_valid', 'n_excluded_qa', 'n_nodata')]
        result.update(bins=bins, support=support, values=data.tolist(), valid=int(data.count()))
elif suffix == '.db':
    from contextlib import closing
    import sqlite3
    with closing(sqlite3.connect(path.as_uri() + '?mode=ro&immutable=1', uri=True)) as db:
        if db.execute('PRAGMA integrity_check').fetchall() != [('ok',)] or db.execute('PRAGMA foreign_key_check').fetchone():
            raise ValueError('Invalid match database')
        images = [dict(name=name, keypoints=count) for name, count in db.execute(
            'SELECT name, rows FROM images LEFT JOIN keypoints USING(image_id) ORDER BY name')]
        pairs, inliers = db.execute('SELECT count(*), sum(rows) FROM two_view_geometries '
                                    'WHERE config BETWEEN 2 AND 6 AND rows >= 15').fetchone()
        result.update(images=images, verified_pairs=pairs, inliers=inliers)
elif suffix == '.csv':
    import csv
    with path.open(encoding='utf-8') as stream:
        result.update(rows=list(csv.DictReader(stream)))
elif suffix == '.html':
    class Page(HTMLParser):
        def handle_starttag(self, tag, attrs):
            if tag in ('link', 'iframe', 'img', 'object', 'embed', 'base') or any(
                    key in ('src', 'href', 'srcset') or key.startswith('on') for key, _ in attrs):
                raise ValueError('External resource')
            if tag in ('section', 'svg', 'g'):
                key = {'section': 'sheets', 'svg': 'maps', 'g': 'symbols'}[tag]
                result[key] = result.get(key, 0) + 1
    html = path.read_text('utf-8')
    if "default-src 'none'" not in html or 'viewBox' not in html or '.onclick' not in html:
        raise ValueError('Missing offline interaction')
    page = Page()
    page.feed(html)
    page.close()
elif suffix == '.zip':
    with zipfile.ZipFile(path, metadata_encoding='ascii') as archive:
        if archive.testzip() is not None:
            raise ValueError('Invalid archive')
        result['members'] = archive.namelist()
        if 'MANIFEST_SHA256.json' in result['members']:
            manifest = json.loads(archive.read('MANIFEST_SHA256.json'))
            if manifest['version'] != 'bundle-mixed-v1':
                raise ValueError('Archive version')
            result['digests'] = []
            for name, entry in zip(result['members'][:-1], manifest['entries'], strict=True):
                data = archive.read(name)
                digest = sha256(data).hexdigest()
                if (entry['packagePath'], entry['sizeBytes'], entry['sha256']) != (name, len(data), digest):
                    raise ValueError('Member mismatch')
                result['digests'].append(digest)
            report = json.loads(archive.read('report.json'))
            if [a['sha256'] for a in report['artifacts']] != result['digests'][:2]:
                raise ValueError('Report mismatch')
        item = archive.infolist()[0]
        result.update(payload=item.filename, bytes=item.file_size, digest=sha256(archive.read(item)).hexdigest())
elif suffix == '.obj':
    lines = path.read_text('ascii').splitlines()
    result = dict(vertices=sum(s.startswith('v ') for s in lines), faces=sum(s.startswith('f ') for s in lines))
elif suffix == '.glb':
    import struct
    raw = path.read_bytes()
    magic, version, size, length, kind = struct.unpack_from('<4sIII4s', raw)
    if (magic, version, size, kind) != (b'glTF', 2, len(raw), b'JSON'):
        raise ValueError('GLB header')
    gltf = json.loads(raw[20:20+length])
    result = dict(version=gltf['asset']['version'], meshes=len(gltf['meshes']), nodes=len(gltf['nodes']))
elif suffix == '.json':
    data = json.loads(path.read_bytes())
    result = data.get('diagnostics', data)
    if 'records' in data and data.get('schema') == 'raster-samples/1':
        result['samples'] = [r['bands'][0]['value'] for r in data['records']]
else:
    data = path.read_bytes()
    result = dict(bytes=len(data), prefix=data[:16].hex())
print(json.dumps(result, allow_nan=False))

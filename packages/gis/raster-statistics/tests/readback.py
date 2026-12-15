"""Check native scene artifacts against the original tables and full GDAL arrays."""
import hashlib
import json
import math
from pathlib import Path
import sys

from osgeo import gdal, osr
import numpy as np

gdal.UseExceptions()
osr.UseExceptions()
root, evidence = map(Path, sys.argv[1:])
checks = {}


def report(name):
    return json.loads((root / (name + '.json')).read_text())


def check_points(ds, role, table, expected):
    source = osr.SpatialReference()
    source.ImportFromEPSG(4326)
    # EPSG authority order is latitude, longitude. Compute north-up indices directly.
    transform = osr.CoordinateTransformation(source, ds.GetSpatialRef())
    left, dx, _, top, _, dy = ds.GetGeoTransform()
    lines = (root / table).read_text(encoding='gb18030').splitlines()[1:]
    data = report(role)
    assert data['schema'] == 'raster-samples/1'
    assert len(data['records']) == len(lines) == expected
    by_id = {}
    for line, (text, row) in enumerate(zip(lines, data['records']), 2):
        key, lat, lon, measured = text.split()
        x, y, _ = transform.TransformPoint(float(lat), float(lon))
        i, j = math.floor((top - y) / -dy), math.floor((x - left) / dx)
        assert (row['dataset_role'], row['original_id'], row['source_row']) == (role, key, line)
        assert not row['duplicate_id'] and key not in by_id
        assert (row['latitude'], row['longitude'], row['measured_value'], row['measured_unit']) == (
            float(lat), float(lon), float(measured), 'mg/L')
        assert (row['row'], row['col']) == (i, j)
        np.testing.assert_allclose([row['x'], row['y']], [x, y], atol=1e-6, rtol=0)
        pixel = ds.ReadAsArray(j, i, 1, 1).flatten().tolist()
        assert row['bands'] == [dict(band=b, value=v, status='OK') for b, v in enumerate(pixel, 1)]
        by_id[key] = [float(measured), i, j, pixel]
    checks[role] = dict(rows=expected, mismatches=0, ids=list(by_id), points9and10=[by_id['9'], by_id['10']])
    return by_id


def check_distribution(name, image, mask, count):
    grid = image.GetGeoTransform()
    area = abs(grid[1] * grid[5])
    rows = report(name)['results']
    assert len(rows) == image.RasterCount
    checks[name] = []
    for i, row in enumerate(rows, 1):
        array = image.GetRasterBand(i).ReadAsArray()
        values = array[mask] if mask is not None else array.ravel()
        assert row['band'] == i and row['validCount'] == len(values) == count
        d = row['distribution']
        assert d['method'] == 'linear' and d['ddof'] == int(mask is None)
        ordered = np.sort(values.astype(float))
        assert d['probabilities'] == [0.05, 0.25, 0.75, 0.95]
        positions = (count - 1) * np.array([0.5, *d['probabilities']])
        quantiles = np.interp(positions, np.arange(count), ordered)
        np.testing.assert_allclose([d['median'], *d['quantiles']], quantiles, rtol=1e-12)
        np.testing.assert_allclose([row['sum'], row['mean'], row['min'], row['max'], d['stddev']],
                                   [ordered.sum(), ordered.mean(), ordered[0], ordered[-1],
                                    ordered.std(ddof=d['ddof'])], rtol=1e-12)
        edges = [0] + [int((values < b).sum()) for b in d['breaks']] + [count]
        bins = np.diff(edges)
        np.testing.assert_array_equal(d['histogram'], bins)
        np.testing.assert_allclose(d['classAreas'], bins * area)
        assert math.isclose(d['validArea'], count * area)
        checks[name].append(dict(band=i, valid=count, area=d['validArea'], mismatches=0))


for call in json.loads((evidence / 'calls.json').read_text()):
    receipt = call['receipt']
    for field in ('source', 'table', 'mask', 'output'):
        if field in receipt:
            ref = receipt[field]
            path = root / ref['path']
            assert path.stat().st_size == ref['sizeBytes']
            with path.open('rb') as file:
                assert hashlib.file_digest(file, 'sha256').hexdigest() == ref['sha256']
with gdal.Open(str(root / 'hj.tif')) as hj, gdal.Open(str(root / 'water.tif')) as water:
    original = check_points(hj, 'training', '反演点.txt', 38)
    check_points(hj, 'validation', '验证点.txt', 20)
    swapped = check_points(hj, 'swapped', 'swapped.txt', 38)
    assert original == swapped and list(original)[8:10] == ['9', '10'] and list(swapped)[8:10] == ['10', '9']
    check_distribution('taihu', hj, water.ReadAsArray() != 0, 2560305)
for year in ['2002', '2007']:
    with gdal.Open(str(root / (year + '.tif'))) as image:
        check_distribution(year, image, None, 2250000)
(evidence / 'readback.json').write_text(json.dumps(checks, indent=2) + '\n')

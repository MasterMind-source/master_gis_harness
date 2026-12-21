"""Inspect read-only GIS artifacts with bounded samples and a 1 MiB JSON reply."""

from contextlib import contextmanager
import csv
from hashlib import sha256
from html.parser import HTMLParser
from io import StringIO
from itertools import islice
import json
import math
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import zipfile

OUTPUT_BYTES = 1 << 20
IO_BYTES = 1 << 18
SAMPLE_ROWS = 128
FIELDS = 32
TEXT = 512
WKT = 2048
WINDOW = 512
ZIP_DIRECTORY_BYTES = 16 << 20
ZIP_HASH_BYTES = 8 << 30
DRIVERS = {
    '.tif': 'GTiff', '.tiff': 'GTiff', '.png': 'PNG', '.gpkg': 'GPKG', '.geojson': 'GeoJSON',
    '.shp': 'ESRI Shapefile', '.parquet': 'Parquet', '.geoparquet': 'Parquet', '.nc': 'netCDF',
    '.nc4': 'netCDF', '.cdf': 'netCDF',
}


class MissingDependency(RuntimeError):
    """Identify a required GIS dependency to the sandbox host."""

    def __init__(self, name, detail):
        super().__init__(f'Missing dependency: {detail}')
        self.code = f'READBACK_{name}_REQUIRED'


class InvalidSample(ValueError):
    """Identify the first invalid geometry in the bounded feature sample."""

    code = 'READBACK_INVALID_GEOMETRY'


def gdal_driver(driver):
    """Return GDAL with the requested driver or raise a dependency diagnosis."""
    try:
        from osgeo import gdal
    except ImportError as error:
        raise MissingDependency('GDAL', f'GDAL Python bindings ({driver} driver required)') from error
    gdal.UseExceptions()
    if gdal.GetDriverByName(driver) is None:
        raise MissingDependency('DRIVER', f'GDAL {driver} driver')
    return gdal


def numpy():
    """Load NumPy for numeric reads."""
    try:
        import numpy as np
    except ImportError as error:
        raise MissingDependency('NUMPY', 'NumPy') from error
    return np


def shorten(value, limit=TEXT):
    return value if len(value) <= limit else value[:limit - 1] + '…'


def sample_value(value):
    if isinstance(value, str):
        return shorten(value)
    if isinstance(value, bytes):
        return shorten(value[:TEXT].hex())
    if isinstance(value, (list, tuple)):
        return [sample_value(item) for item in value[:16]]
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return value


def crs_info(crs):
    if not crs:
        return {'epsg': None, 'crs': None}
    code = crs.GetAuthorityCode(None) if crs.GetAuthorityName(None) == 'EPSG' else None
    return {'epsg': int(code) if code else None, 'crs': shorten(crs.ExportToWkt(), WKT)}


def read_small(path):
    with path.open('rb') as stream:
        data = stream.read(OUTPUT_BYTES + 1)
    if len(data) > OUTPUT_BYTES:
        raise ValueError(f'{path.suffix} inspection exceeds 1 MiB')
    return data


def sha_size(stream, limit):
    """Hash a stream in bounded chunks and reject bytes beyond the caller's limit."""
    digest = sha256()
    size = 0
    while chunk := stream.read(IO_BYTES):
        size += len(chunk)
        if size > limit:
            raise ValueError('Stream exceeds byte budget')
        digest.update(chunk)
    return digest.hexdigest(), size


def band_stats(band, gdal, np):
    mask = band.GetMaskBand()
    for source in (band, mask):
        block_x, block_y = source.GetBlockSize()
        if block_x * block_y * gdal.GetDataTypeSize(source.DataType) > (64 << 20) * 8:
            raise ValueError('Raster block exceeds 64 MiB')
    valid = 0
    minimum = maximum = None
    sample = []
    nodata = band.GetNoDataValue()

    def window_sums():
        nonlocal valid, minimum, maximum, sample
        for y in range(0, band.YSize, WINDOW):
            for x in range(0, band.XSize, WINDOW):
                window = (x, y, min(WINDOW, band.XSize - x), min(WINDOW, band.YSize - y))
                data = band.ReadAsArray(*window)
                selected = (mask.ReadAsArray(*window) != 0) & np.isfinite(data)
                pixels = data[selected]
                if not pixels.size:
                    continue
                low, high = float(pixels.min()), float(pixels.max())
                minimum = low if minimum is None else min(minimum, low)
                maximum = high if maximum is None else max(maximum, high)
                valid += int(pixels.size)
                if valid > 64:
                    sample = None
                else:
                    rows, columns = np.nonzero(selected)
                    sample.extend((y + int(row), x + int(column), pixel)
                                  for row, column, pixel in zip(rows, columns, pixels.tolist(), strict=True))
                yield float(pixels.sum(dtype=float))

    total = math.fsum(window_sums())
    if sample is not None:
        sample = [pixel for _, _, pixel in sorted(sample)]
    return dict(valid=valid, minimum=minimum, maximum=maximum, mean=total / valid if valid else None,
                values=sample, nodata=str(nodata) if nodata is not None and not math.isfinite(nodata) else nodata), total


def raster(path, ds, gdal):
    np = numpy()
    if ds.RasterCount > 128:
        raise ValueError('Raster exceeds 128 bands')
    stats, sums = zip(*(band_stats(ds.GetRasterBand(i), gdal, np) for i in range(1, ds.RasterCount + 1)))
    width, height = ds.RasterXSize, ds.RasterYSize
    result = dict(stats=stats, bands=ds.RasterCount, cells=stats[-1]['valid'], sums=sums,
                  lastSum=sums[-1], width=width, height=height)
    if stats[-1]['values'] is not None:
        result['classes'] = stats[-1]['values']
    if path.suffix.lower() == '.png':
        if not any(s['minimum'] is not None and s['maximum'] > s['minimum'] for s in stats[:3]):
            raise ValueError('Blank image')
        result['nonempty'] = True
    else:
        crs = ds.GetSpatialRef()
        transform = ds.GetGeoTransform(can_return_null=True)
        result.update(crs_info(crs), transform=transform, bounds=None,
                      verticalDatum=sample_value(ds.GetMetadataItem('VERTICAL_DATUM')))
        if transform is not None:
            corners = [gdal.ApplyGeoTransform(transform, x, y) for x in (0, width) for y in (0, height)]
            xs, ys = zip(*corners)
            result['bounds'] = [min(xs), min(ys), max(xs), max(ys)]
        if crs and result['epsg'] is None:
            result['projection'] = sample_value(crs.GetAttrValue('PROJECTION'))
    return result


def vector(layer, driver):
    description = layer.GetLayerDefn()
    schema = []
    for i in range(min(FIELDS, description.GetFieldCount())):
        field = description.GetFieldDefn(i)
        schema.append({'name': shorten(field.GetNameRef()), 'type': field.GetTypeName()})
    bounds = layer.GetExtent(force=0, can_return_null=True)
    count = layer.GetFeatureCount(force=0)
    rows, areas = [], []
    scanned = row_bytes = 0
    first = None
    for feature in islice(layer, SAMPLE_ROWS):
        scanned += 1
        geom = feature.GetGeometryRef()
        if geom is None or geom.IsEmpty() or not geom.IsValid():
            raise InvalidSample(f'Invalid feature in vector sample (FID {feature.GetFID()})')
        if scanned == 1 and description.GetFieldCount():
            first = shorten(feature.GetFieldAsString(0))
        # Avoid serializing an arbitrarily large geometry just to keep its prefix.
        wkt = geom.ExportToWkt() if geom.WkbSize() <= OUTPUT_BYTES else geom.GetGeometryName() + ' (…)'
        row = dict(geometry=shorten(wkt, WKT), geometryTruncated=len(wkt) > WKT or wkt.endswith(' (…)'),
                   attributes={field['name']: sample_value(feature.GetField(i))
                               for i, field in enumerate(schema)})
        row_bytes += len(encode_reply(row))
        if row_bytes <= OUTPUT_BYTES // 2:
            rows.append(row)
        if geom.GetDimension() == 2:
            areas.append(geom.GetArea())
    complete = count == scanned
    result = dict(format=driver, features=count if count >= 0 else None, first=first, rows=rows,
                  rowsTruncated=count != len(rows), area=math.fsum(areas) if complete else None,
                  sampleArea=math.fsum(areas), schema=schema, fieldCount=description.GetFieldCount(),
                  bounds=[bounds[0], bounds[2], bounds[1], bounds[3]] if bounds else None,
                  **crs_info(layer.GetSpatialRef()))
    return result


def geoparquet(ds):
    layer = ds.GetLayer(0)
    if layer is None or layer.GetLayerDefn().GetGeomFieldCount() == 0:
        raise ValueError('Parquet has no recognized geometry column')
    result = vector(layer, 'GeoParquet')
    raw = layer.GetMetadataItem('geo', '_PARQUET_METADATA_')
    if raw and len(raw) <= OUTPUT_BYTES:
        metadata = json.loads(raw)
        primary = metadata['primary_column']
        column = metadata['columns'][primary]
        result.update(geoParquetVersion=sample_value(metadata.get('version')), geometryColumn=shorten(primary),
                      geometryEncoding=sample_value(column.get('encoding')),
                      geometryTypes=sample_value(column.get('geometry_types')),
                      bounds=column.get('bbox', result['bounds']))
    else:
        field = layer.GetLayerDefn().GetGeomFieldDefn(0)
        result['geometryColumn'] = shorten(field.GetNameRef())
    return result


def attributes(obj):
    return {shorten(a.GetName()): shorten(a.ReadAsString()) if a.GetTotalElementsCount() == 1 else
            {'elements': a.GetTotalElementsCount()} for a in islice(obj.GetAttributes(), 12)}


def netcdf(path, gdal):
    ds = gdal.OpenEx(str(path), gdal.OF_MULTIDIM_RASTER, allowed_drivers=['netCDF'])
    root = ds.GetRootGroup()
    if root is None:
        raise ValueError('NetCDF group could not be opened')
    result = {'groups': [], 'variables': [], 'dimensions': [], 'attributes': attributes(root)}
    groups = [root]
    while groups and len(result['groups']) < 16:
        group = groups.pop(0)
        result['groups'].append(shorten(group.GetFullName()))
        for dim in islice(group.GetDimensions(), max(0, FIELDS - len(result['dimensions']))):
            result['dimensions'].append(dict(name=shorten(dim.GetFullName()), size=dim.GetSize()))
        for name in islice(group.GetMDArrayNames() or [], max(0, FIELDS - len(result['variables']))):
            array = group.OpenMDArray(name)
            dtype = array.GetDataType()
            kind = gdal.GetDataTypeName(dtype.GetNumericDataType()) if dtype.GetClass() == gdal.GEDTC_NUMERIC else (
                'String' if dtype.GetClass() == gdal.GEDTC_STRING else dtype.GetName())
            result['variables'].append(dict(name=shorten(array.GetFullName()), type=shorten(kind),
                                            dimensions=[shorten(dim.GetName()) for dim in array.GetDimensions()[:FIELDS]],
                                            attributes=attributes(array), **crs_info(array.GetSpatialRef())))
        groups.extend(group.OpenGroup(name) for name in islice(group.GetGroupNames() or [], 16 - len(groups)))
    result['metadataTruncated'] = bool(groups) or any(len(result[key]) == FIELDS for key in ('variables', 'dimensions'))
    time = next((d for d in root.GetDimensions() if d.GetName() == 'time'), None)
    if time is not None:
        result['bins'] = time.GetSize()
    keys = ('n_total', 'n_valid', 'n_excluded_qa', 'n_nodata')
    names = root.GetMDArrayNames() or []
    if time is not None and 'value' in names and set(keys) <= set(names):
        add_cube_sample(root, result, keys)
    return result


def add_cube_sample(root, result, keys):
    np = numpy()
    value = root.OpenMDArray('value')
    shape = [dim.GetSize() for dim in value.GetDimensions()]
    if not shape or shape[0] != result['bins']:
        raise ValueError('Unexpected cube dimensions')
    if math.prod(shape) > 8192:
        result['cubeValuesOmitted'] = True
        return
    data = np.ma.masked_invalid(value.ReadAsMaskedArray())
    support = []
    for key in keys:
        dimensions = [dim.GetSize() for dim in root.OpenMDArray(key).GetDimensions()]
        if dimensions != shape:
            raise ValueError('Unexpected cube support dimensions')
    arrays = [root.OpenMDArray(key) for key in keys]
    for i in range(shape[0]):
        for array in arrays:
            support.append(array.ReadAsArray(array_start_idx=[i, *([0] * (len(shape) - 1))],
                                             count=[1, *shape[1:]]).ravel().tolist())
    result.update(support=support, values=data.tolist(), valid=int(data.count()))


def zip_metadata(archive, name):
    with archive.open(name) as stream:
        data = stream.read(OUTPUT_BYTES + 1)
    if len(data) > OUTPUT_BYTES:
        raise ValueError(f'{name} exceeds 1 MiB')
    return json.loads(data)


def archive_summary(path):
    with path.open('rb') as stream:
        # Use zipfile's EOCD parser so the preflight and ZipFile agree on ZIP64 sizes.
        end = zipfile._EndRecData(stream)
        if end is None or end[zipfile._ECD_SIZE] > ZIP_DIRECTORY_BYTES or end[zipfile._ECD_ENTRIES_TOTAL] > 16384:
            raise ValueError('Invalid or oversized ZIP directory')
        with zipfile.ZipFile(stream) as archive:
            entries = archive.infolist()
            if not entries or len(entries) > 16384 or sum(e.file_size for e in entries) > ZIP_HASH_BYTES:
                raise ValueError('Empty ZIP or ZIP exceeds verification budget')
            names = [entry.filename for entry in entries]
            if len(set(names)) != len(names):
                raise ValueError('Duplicate ZIP entry')
            hashes = []
            for entry in entries:
                if entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
                    raise ValueError('ZIP inspection supports stored and DEFLATE entries')
                with archive.open(entry) as member:
                    digest, size = sha_size(member, entry.file_size)
                if size != entry.file_size:
                    raise ValueError('ZIP size mismatch')
                hashes.append(digest)
            result = dict(members=[shorten(name) for name in names[:SAMPLE_ROWS]], memberCount=len(entries),
                          membersTruncated=len(entries) > SAMPLE_ROWS or any(len(n) > TEXT for n in names[:SAMPLE_ROWS]),
                          payload=shorten(names[0]), bytes=entries[0].file_size, digest=hashes[0])
            if 'MANIFEST_SHA256.json' in names:
                if names[-1] != 'MANIFEST_SHA256.json' or len(entries) > SAMPLE_ROWS:
                    raise ValueError('Invalid mixed bundle entry list')
                manifest = zip_metadata(archive, names[-1])
                if manifest['version'] != 'bundle-mixed-v1':
                    raise ValueError('Archive version')
                for entry, digest, declared in zip(entries[:-1], hashes[:-1], manifest['entries'], strict=True):
                    if (declared['packagePath'], declared['sizeBytes'], declared['sha256']) != (
                            entry.filename, entry.file_size, digest):
                        raise ValueError('Member mismatch')
                result['digests'] = hashes[:-1]
                report = zip_metadata(archive, 'report.json')
                if [a['sha256'] for a in report['artifacts']] != result['digests'][:2]:
                    raise ValueError('Report mismatch')
            return result


@contextmanager
def pdal_env():
    """Give Arbiter an empty home for the lifetime of one PDAL process."""
    allowed = ('PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'PROJ_DATA', 'PROJ_LIB', 'GDAL_DATA')
    env = {name: os.environ[name] for name in allowed if name in os.environ}
    with tempfile.TemporaryDirectory() as sterile_home:
        env['HOME'] = sterile_home
        yield env


def pdal_json(*args):
    binary = shutil.which('pdal')
    if binary is None:
        raise MissingDependency('PDAL', 'PDAL CLI with LAS/LAZ support')
    with pdal_env() as env, subprocess.Popen(
        [binary, *args], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env
    ) as child:
        data = child.stdout.read(OUTPUT_BYTES + 1)
        if len(data) > OUTPUT_BYTES:
            child.kill()
            raise ValueError('PDAL response exceeds 1 MiB')
        if child.wait() != 0:
            raise RuntimeError('PDAL: ' + shorten(data.decode(errors='replace').strip()))
    return json.loads(data)


def point_cloud(path):
    summary = pdal_json('info', '--summary', str(path))['summary']
    count = summary['num_points']
    size = min(count, SAMPLE_ROWS)
    dimensions = summary['dimensions'].split(', ')
    classes = {}
    if size and 'Classification' in dimensions:
        points = pdal_json('info', f'--readers.las.count={size}', '--point',
                           f'0-{size - 1}' if size > 1 else '0', str(path))['points']['point']
        for point in points if isinstance(points, list) else [points]:
            code = str(point['Classification'])
            classes[code] = classes.get(code, 0) + 1
    srs = summary.get('srs', {})
    return dict(points=count, bounds=summary.get('bounds'),
                crs=shorten(srs['wkt'], WKT) if srs.get('wkt') else None,
                horizontalCrs=shorten(srs['horizontal'], WKT) if srs.get('horizontal') else None,
                dimensions=[shorten(n) for n in dimensions[:FIELDS]],
                dimensionCount=len(dimensions), classificationSample=classes,
                sampledPoints=sum(classes.values()))


def other(path, suffix):
    result = {}
    if suffix == '.db':
        from contextlib import closing
        import sqlite3
        with closing(sqlite3.connect(path.as_uri() + '?mode=ro&immutable=1', uri=True)) as db:
            if db.execute('PRAGMA integrity_check').fetchall() != [('ok',)] or db.execute('PRAGMA foreign_key_check').fetchone():
                raise ValueError('Invalid match database')
            images = [dict(name=name, keypoints=count) for name, count in db.execute(
                'SELECT name, rows FROM images LEFT JOIN keypoints USING(image_id) ORDER BY name LIMIT 129')]
            pairs, inliers = db.execute('SELECT count(*), sum(rows) FROM two_view_geometries '
                                        'WHERE config BETWEEN 2 AND 6 AND rows >= 15').fetchone()
            result.update(images=images[:SAMPLE_ROWS], imagesTruncated=len(images) > SAMPLE_ROWS,
                          verified_pairs=pairs, inliers=inliers)
    elif suffix == '.csv':
        with StringIO(read_small(path).decode('utf-8'), newline='') as stream:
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
        html = read_small(path).decode('utf-8')
        if "default-src 'none'" not in html or 'viewBox' not in html or '.onclick' not in html:
            raise ValueError('Missing offline interaction')
        page = Page()
        page.feed(html)
        page.close()
    elif suffix == '.obj':
        vertices = faces = 0
        with path.open('rb') as stream:
            while line := stream.readline(IO_BYTES + 1):
                if len(line) > IO_BYTES:
                    raise ValueError('OBJ line exceeds byte budget')
                vertices += line.startswith(b'v ')
                faces += line.startswith(b'f ')
        result = dict(vertices=vertices, faces=faces)
    elif suffix == '.glb':
        with path.open('rb') as stream:
            magic, version, size, length, kind = struct.unpack('<4sIII4s', stream.read(20))
            if (magic, version, size, kind) != (b'glTF', 2, path.stat().st_size, b'JSON'):
                raise ValueError('GLB header')
            if length > OUTPUT_BYTES or length > size - 20:
                raise ValueError('GLB JSON exceeds byte budget')
            gltf = json.loads(stream.read(length))
        result = dict(version=gltf['asset']['version'], meshes=len(gltf['meshes']), nodes=len(gltf['nodes']))
    elif suffix == '.json':
        data = json.loads(read_small(path))
        if not isinstance(data, dict):
            return dict(count=len(data), records=data) if isinstance(data, list) else dict(value=data)
        result = data.get('diagnostics', data)
        if 'records' in data and data.get('schema') == 'raster-samples/1':
            result['samples'] = [r['bands'][0]['value'] for r in data['records']]
    else:
        with path.open('rb') as stream:
            result = dict(bytes=path.stat().st_size, prefix=stream.read(16).hex())
    return result


def geopdf(path):
    """Read GeoPDF page pixels and georeferencing with the local PDF driver."""
    if path.stat().st_size > 16 << 20:
        raise ValueError('GeoPDF exceeds 16 MiB')
    with path.open('rb') as stream:
        if not stream.read(5) == b'%PDF-':
            raise ValueError('Invalid PDF header')
        stream.seek(max(0, path.stat().st_size - 1024))
        if not stream.read().rstrip().endswith(b'%%EOF'):
            raise ValueError('Incomplete PDF')
    gdal = gdal_driver('PDF')
    from osgeo import ogr
    gdal.SetCacheMax(min(gdal.GetCacheMax(), 64 << 20))
    with gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY,
                     allowed_drivers=['PDF'], open_options=['DPI=72'], sibling_files=[]) as dataset:
        if dataset.RasterCount not in (3, 4) or dataset.RasterXSize * dataset.RasterYSize > 1 << 20:
            raise ValueError('GeoPDF exceeds raster readback budget')
        transform = dataset.GetGeoTransform(can_return_null=True)
        crs = dataset.GetSpatialRef()
        if not crs or not transform or not all(map(math.isfinite, transform)) or gdal.InvGeoTransform(transform) is None:
            raise ValueError('GeoPDF has no usable georeferencing')
        result = raster(path, dataset, gdal)
        if not any(s['minimum'] is not None and s['maximum'] > s['minimum'] for s in result['stats'][:3]):
            raise ValueError('Blank GeoPDF')
        neatline = dataset.GetMetadataItem('NEATLINE')
        # The PDF driver can derive a self-intersecting ring from valid viewport control points.
        # Use the affine transform for page bounds and report the ring only as a validity check.
        valid_neatline = None
        if neatline and len(neatline) <= WKT:
            with gdal.quiet_errors():
                geometry = ogr.CreateGeometryFromWkt(neatline)
                valid_neatline = bool(geometry and not geometry.IsEmpty() and geometry.IsValid())
        return dict(result, format='PDF', nonempty=True, neatlineValid=valid_neatline)


def inspect(path):
    """Return independent measurements from a local artifact."""
    suffix = path.suffix.lower()
    if path.name.lower().endswith('.geo.pdf'):
        return geopdf(path)
    if suffix in DRIVERS:
        driver = DRIVERS[suffix]
        gdal = gdal_driver(driver)
        gdal.SetCacheMax(min(gdal.GetCacheMax(), 64 << 20))
        if driver == 'netCDF':
            return netcdf(path, gdal)
        if driver == 'Parquet':
            gdal.SetConfigOption('OGR_PARQUET_BATCH_SIZE', str(SAMPLE_ROWS))
            with path.open('rb') as stream:
                stream.seek(-8, 2)
                length, magic = struct.unpack('<I4s', stream.read(8))
                if magic != b'PAR1' or length > 16 << 20:
                    raise ValueError('Invalid or oversized Parquet footer')
        if driver == 'GeoJSON':
            gdal.SetConfigOption('OGR_GEOJSON_MAX_OBJ_SIZE', '16')
        ds = gdal.OpenEx(str(path), allowed_drivers=[driver])
        if driver == 'Parquet':
            return geoparquet(ds)
        if ds.RasterCount:
            return raster(path, ds, gdal)
        layer = ds.GetLayer(0)
        if layer is None:
            raise ValueError('No readable vector layer')
        return vector(layer, driver)
    if suffix == '.zip':
        return archive_summary(path)
    if suffix in ('.las', '.laz'):
        return point_cloud(path)
    return other(path, suffix)


def encode_reply(result):
    """Return one JSON line or fail without writing a partial reply."""
    encoder = json.JSONEncoder(ensure_ascii=False, allow_nan=False, separators=(',', ':'))
    reply = bytearray()
    for chunk in encoder.iterencode(result):
        encoded = chunk.encode('utf-8')
        if len(reply) + len(encoded) >= OUTPUT_BYTES:
            raise ValueError('Readback JSON exceeds 1 MiB')
        reply.extend(encoded)
    reply.append(10)
    return reply


def main():
    try:
        job = json.loads(sys.stdin.buffer.read(4097))
        name = job['name']
        if not re.fullmatch(r'[\w-][\w.-]*', name):
            raise ValueError('Invalid artifact name')
        sys.stdout.buffer.write(encode_reply(inspect(Path('/input') / name)))
    except (ValueError, RuntimeError, OSError, KeyError, TypeError, struct.error, csv.Error,
            zipfile.BadZipFile) as error:
        if isinstance(error, (MissingDependency, InvalidSample)):
            sys.stdout.buffer.write(encode_reply({'error': {'code': error.code, 'message': shorten(str(error))}}))
        print('Readback: ' + shorten(str(error)), file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())

"""Read one USGS training severity layer in an isolated local process."""

from runpy import run_path
from hashlib import file_digest, sha256
import json
from math import fsum, isfinite
from pathlib import Path
import os
import re
import resource
from shutil import copyfileobj
import stat
import sys
from zipfile import BadZipFile, ZipFile


CLASSES = ('Unburned', 'Low', 'Moderate/Low', 'Moderate/High', 'High')
SIDECAR = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,95}')


class Rejected(Exception):
    """A bounded reader failure reported to the host."""


def load_backend():
    if sys.implementation.name != 'cpython' or '.'.join(map(str, sys.version_info[:3])) != PROFILE['python']:
        raise Rejected('BACKEND_UNAVAILABLE')
    sys.path.append('/usr/lib64/python3.14/site-packages')
    try:
        from osgeo import gdal, ogr, osr
    except ImportError:
        raise Rejected('BACKEND_UNAVAILABLE') from None
    proj = '.'.join(map(str, (osr.GetPROJVersionMajor(), osr.GetPROJVersionMinor(), osr.GetPROJVersionMicro())))
    geos = '.'.join(map(str, (ogr.GetGEOSVersionMajor(), ogr.GetGEOSVersionMinor(), ogr.GetGEOSVersionMicro())))
    if (gdal.VersionInfo('RELEASE_NAME') != PROFILE['gdal'] or proj != PROFILE['proj'] or geos != PROFILE['geos']
            or sha256(Path('/usr/share/proj/proj.db').read_bytes()).hexdigest() != PROFILE['projDatabaseSha256']
            or gdal.GetDriverByName('OpenFileGDB') is None):
        raise Rejected('BACKEND_UNAVAILABLE')
    gdal.UseExceptions()
    ogr.UseExceptions()
    osr.UseExceptions()
    gdal.PushErrorHandler('CPLQuietErrorHandler')
    cache_bytes = LIMITS['gdalCacheBytes']
    if 'GDAL_CACHEMAX' in os.environ:
        cache_bytes = min(cache_bytes, int(os.environ['GDAL_CACHEMAX']) << 20)
    gdal.SetCacheMax(cache_bytes)
    srs = osr.SpatialReference()
    srs.SetFromUserInput(PROFILE['crs'])
    if not srs.IsProjected() or srs.GetLinearUnits() != 1:
        raise Rejected('CRS_MISMATCH')
    return gdal, ogr, srs


def stage_database(source):
    prefix = PROFILE['database'] + '/'
    target = Path('/tmp') / Path(PROFILE['database']).name
    target.mkdir(mode=0o700)
    files = {}
    try:
        with ZipFile(source) as bundle:
            for entry in bundle.infolist():
                if entry.filename.startswith(prefix) and entry.filename != prefix:
                    name = entry.filename[len(prefix):]
                    kind = stat.S_IFMT(entry.external_attr >> 16)
                    if not SIDECAR.fullmatch(name) or name in files or kind not in (0, stat.S_IFREG):
                        raise Rejected('INPUT_FORMAT')
                    files[name] = entry
            if not {'gdb', 'a00000001.gdbtable', 'a00000001.gdbtablx'} <= files.keys():
                raise Rejected('INPUT_FORMAT')
            if len(files) > LIMITS['maxGdbFiles'] or sum(entry.file_size for entry in files.values()) > LIMITS['maxGdbBytes']:
                raise Rejected('BUDGET_EXCEEDED')
            for name, entry in files.items():
                with bundle.open(entry) as incoming, (target / name).open('xb') as outgoing:
                    copyfileobj(incoming, outgoing, 1024 * 1024)
                if (target / name).stat().st_size != entry.file_size:
                    raise Rejected('INPUT_FORMAT')
    except (BadZipFile, RuntimeError, OSError, NotImplementedError) as error:
        raise Rejected('INPUT_FORMAT') from error
    return target


def vertex_count(geometry, polygon_type, multi_type):
    kind = geometry.GetGeometryType()
    if geometry.IsEmpty() or kind not in (polygon_type, multi_type):
        raise Rejected('AREA_QC_FAILED')
    if kind == multi_type:
        return sum(vertex_count(part, polygon_type, multi_type) for part in geometry)
    return sum(ring.GetPointCount() for ring in geometry)


def measure_layer(gdal, ogr, srs, database, fire):
    identity = PROFILE['fires'][fire]
    ds = gdal.OpenEx(str(database), gdal.OF_VECTOR | gdal.OF_READONLY, allowed_drivers=['OpenFileGDB'])
    layer = ds.GetLayerByName(identity['layer'])
    if layer is None or layer.GetFeatureCount() != identity['featureCount']:
        raise Rejected('PRODUCT_MISMATCH')
    actual = layer.GetSpatialRef()
    if actual is None or not actual.IsSame(srs):
        raise Rejected('CRS_MISMATCH')
    schema = {field.GetName(): field.GetType() for field in layer.schema}
    if not all(schema.get(key) == kind for key, kind in {
        'FireName': ogr.OFTString, 'FireYear': ogr.OFTInteger,
        'Severity': ogr.OFTString, 'SHAPE_Area': ogr.OFTReal,
    }.items()):
        raise Rejected('PRODUCT_MISMATCH')
    values = {severity: [] for severity in CLASSES}
    vertices = 0
    count = 0
    for feature in layer:
        label = feature['Severity']
        if feature['FireName'] != fire or feature['FireYear'] != identity['year'] or label not in values:
            raise Rejected('PRODUCT_MISMATCH')
        count += 1
        geometry = feature.GetGeometryRef()
        if geometry is None:
            raise Rejected('AREA_QC_FAILED')
        vertices += vertex_count(geometry, ogr.wkbPolygon, ogr.wkbMultiPolygon)
        if vertices > LIMITS['maxVertices'] or count > LIMITS['maxFeatures']:
            raise Rejected('BUDGET_EXCEEDED')
        published = feature['SHAPE_Area']
        if published is None or not isfinite(published) or not 0 < published <= PROFILE['maxAreaM2'] or not geometry.IsValid():
            raise Rejected('AREA_QC_FAILED')
        measured = geometry.GetArea()
        difference = abs(published - measured)
        if not isfinite(measured) or measured <= 0 or difference > PROFILE['featureToleranceM2']:
            raise Rejected('AREA_QC_FAILED')
        values[label].append((published, measured, difference))
    if count != identity['featureCount'] or not all(values.values()):
        raise Rejected('PRODUCT_MISMATCH')

    rows = []
    for severity, samples in values.items():
        published, measured, differences = zip(*samples)
        rows.append(dict(severity=severity, featureCount=len(samples), publishedAreaM2=fsum(published),
                         geometryAreaM2=fsum(measured), maxFeatureDifferenceM2=max(differences)))
    return dict(status='ok', rows=rows)


def main():
    resource.setrlimit(resource.RLIMIT_CPU, (LIMITS['cpuSeconds'], LIMITS['cpuSeconds'] + 1))
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = LIMITS['addressSpaceBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    gdal, ogr, srs = load_backend()
    if sys.argv[1:] == ['--probe']:
        return dict(status='ready', **{key: PROFILE[key] for key in ('python', 'gdal', 'proj', 'geos')})
    if sys.argv[1:]:
        raise Rejected('BACKEND_FAILED')
    request = json.loads(Path('/input/request.json').read_text())
    if request.keys() != {'fire'} or request['fire'] not in PROFILE['fires']:
        raise Rejected('PRODUCT_MISMATCH')
    source = Path('/input/training.zip')
    with source.open('rb') as file:
        if source.stat().st_size != PROFILE['source']['bytes'] or file_digest(file, 'sha256').hexdigest() != PROFILE['source']['sha256']:
            raise Rejected('INPUT_FORMAT')
    return measure_layer(gdal, ogr, srs, stage_database(source), request['fire'])


if __name__ == '__main__':
    profile_worker = run_path(str(Path(__file__).with_name("profile_worker.py")))
    try:
        PROFILE = profile_worker["select_profile"]()
    except profile_worker["ProfileRefusal"] as error:
        print(json.dumps(dict(status="error", code=str(error))))
        sys.exit(0)
    LIMITS = PROFILE['limits']

    try:
        reply = main()
    except Rejected as error:
        reply = dict(status='error', code=str(error))
    except (RuntimeError, OSError, ValueError):
        reply = dict(status='error', code='BACKEND_FAILED')
    print(json.dumps(reply, separators=(',', ':'), allow_nan=False))

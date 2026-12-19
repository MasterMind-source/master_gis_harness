"""Read IMS classes on the published grid and confirm an in-window snow retreat."""

from runpy import run_path
from collections import Counter
from datetime import date, timedelta
import gzip
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import resource
import sys
import zlib


CODES = {0: 'OUTSIDE_COVERAGE', 1: 'OPEN_WATER', 2: 'SNOW_FREE_LAND', 3: 'SEA_OR_LAKE_ICE', 4: 'SNOW_COVERED_LAND'}
MISSING = 'MISSING_DAY'
DOCUMENT = re.compile(r'(?:.*/)?NIC\.IMS_v3_([0-9]{8})_4km_10\.tif')


class Rejected(Exception):
    """A bounded failure visible to the native host."""


def load_backend():
    if sys.implementation.name != 'cpython' or '.'.join(map(str, sys.version_info[:3])) != PROFILE['python']:
        raise Rejected('BACKEND_UNAVAILABLE')
    sys.path.append('/usr/lib64/python3.14/site-packages')
    try:
        from osgeo import gdal, osr
    except ImportError:
        raise Rejected('BACKEND_UNAVAILABLE') from None
    proj = '.'.join(map(str, (osr.GetPROJVersionMajor(), osr.GetPROJVersionMinor(), osr.GetPROJVersionMicro())))
    if gdal.VersionInfo('RELEASE_NAME') != PROFILE['gdal'] or proj != PROFILE['proj'] \
            or sha256(Path('/usr/share/proj/proj.db').read_bytes()).hexdigest() != PROFILE['projDatabaseSha256']:
        raise Rejected('BACKEND_UNAVAILABLE')
    gdal.UseExceptions()
    osr.UseExceptions()
    cache_bytes = LIMITS['gdalCacheBytes']
    if 'GDAL_CACHEMAX' in os.environ:
        cache_bytes = min(cache_bytes, int(os.environ['GDAL_CACHEMAX']) << 20)
    gdal.SetCacheMax(cache_bytes)
    crs = osr.SpatialReference()
    crs.ImportFromWkt(GRID['crsWkt'])
    crs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    if gdal.GetDriverByName('GTiff') is None:
        raise Rejected('BACKEND_UNAVAILABLE')
    return gdal, crs


def code_at(gdal, crs, path, day, row, column):
    try:
        with gzip.open(path, 'rb') as stream:
            source = stream.read(LIMITS['maxUnpackedBytes'] + 1)
    except (OSError, EOFError, zlib.error):
        raise Rejected('INPUT_FORMAT') from None
    if len(source) > LIMITS['maxUnpackedBytes']:
        raise Rejected('BUDGET_EXCEEDED')
    uri = '/vsimem/ims.tif'
    raster, band = None, None
    gdal.FileFromMemBuffer(uri, source)
    del source
    try:
        raster = gdal.OpenEx(uri, gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=['GTiff'])
        if raster is None or raster.RasterCount != 1:
            raise Rejected('INPUT_FORMAT')
        reference = raster.GetSpatialRef()
        if reference is not None:
            from osgeo import osr
            reference.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        if ((raster.RasterXSize, raster.RasterYSize) != (GRID['width'], GRID['height'])
                or raster.GetGeoTransform(can_return_null=True) != tuple(GRID['affine'])
                or reference is None or not reference.IsSame(crs)
                or raster.GetGCPCount() or raster.GetMetadata('RPC') or raster.GetMetadata('GEOLOCATION')
                or raster.GetMetadataItem('AREA_OR_POINT') != 'Area'):
            raise Rejected('GRID_MISMATCH')
        tag = DOCUMENT.fullmatch(raster.GetMetadataItem('TIFFTAG_DOCUMENTNAME') or '')
        if tag is None or tag.group(1) != day.replace('-', ''):
            raise Rejected('DATE_MISMATCH')
        band = raster.GetRasterBand(1)
        if (band.DataType != gdal.GDT_Byte or band.GetNoDataValue() not in (None, 0)
                or band.GetMaskFlags() not in (gdal.GMF_ALL_VALID, gdal.GMF_NODATA)
                or band.GetScale() not in (None, 1) or band.GetOffset() not in (None, 0)):
            raise Rejected('RASTER_ENCODING')
        raw = band.ReadRaster(column, row, 1, 1, buf_type=gdal.GDT_Byte)
        if raw is None or len(raw) != 1:
            raise Rejected('INPUT_FORMAT')
        value = raw[0]
        if value not in CODES:
            raise Rejected('CLASS_INVALID')
        return value
    except RuntimeError:
        raise Rejected('INPUT_FORMAT') from None
    finally:
        band = None
        raster = None
        gdal.Unlink(uri)


def retreat(days, minimum):
    last_snow = None
    run = []
    for index, item in enumerate(days):
        if item['class'] == 'SNOW_COVERED_LAND':
            last_snow = index
        if item['class'] == 'SNOW_FREE_LAND':
            run.append(index)
        else:
            run.clear()
        if len(run) == minimum:
            began = run[0]
            status = 'LEFT_CENSORED' if last_snow is None else ('BRACKETED' if began - last_snow == 1 else 'GAP_BOUNDED')
            return dict(status=status, afterSnowDate=None if last_snow is None else days[last_snow]['date'],
                        firstClearDate=days[began]['date'], confirmedOnDate=item['date'],
                        laterSnowDays=sum(row['class'] == 'SNOW_COVERED_LAND' for row in days[index + 1:]))
    any_land = any(item['class'] in ('SNOW_COVERED_LAND', 'SNOW_FREE_LAND') for item in days)
    return dict(status='UNCONFIRMED' if any_land else 'UNAVAILABLE', afterSnowDate=None, firstClearDate=None,
                confirmedOnDate=None, laterSnowDays=None)


def calculate(gdal, crs):
    request = json.loads(Path('/input/request.json').read_text())
    start, end = (date.fromisoformat(request[key]) for key in ('windowStart', 'windowEnd'))
    files = {day: '/input/day-' + str(index) + '.tif.gz' for index, day in enumerate(request['days'])}
    observations = []
    for offset in range((end - start).days + 1):
        day = (start + timedelta(days=offset)).isoformat()
        value = code_at(gdal, crs, files[day], day, request['row'], request['column']) if day in files else None
        observations.append({'date': day, 'rawCode': value, 'class': CODES[value] if value is not None else MISSING})
    counts = Counter(dict.fromkeys((*CODES.values(), MISSING), 0))
    counts.update(record['class'] for record in observations)
    payload = dict(observations=observations, counts=dict(counts), retreat=retreat(observations, request['minClearDays']))
    path = Path('/output/snow-observations.json')
    data = (json.dumps(payload, indent=2) + '\n').encode('ascii')
    with path.open('xb') as stream:
        stream.write(data)
    checked = path.read_bytes()
    if checked != data or json.loads(checked) != payload:
        raise Rejected('OUTPUT_QC_FAILED')
    return dict(status='ok', sha256=sha256(checked).hexdigest(), bytes=len(checked))


def main():
    resource.setrlimit(resource.RLIMIT_CPU, (LIMITS['cpuSeconds'], LIMITS['cpuSeconds'] + 1))
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = LIMITS['addressSpaceBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
    resource.setrlimit(resource.RLIMIT_FSIZE, (LIMITS['maxProductBytes'], LIMITS['maxProductBytes']))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    os.umask(0o077)
    gdal, crs = load_backend()
    if sys.argv[1:] == ['--probe']:
        return dict(status='ready', build='GDAL 3.11.5 / PROJ 9.6.2 / CPython 3.14.5')
    if sys.argv[1:]:
        raise Rejected('BACKEND_FAILED')
    return calculate(gdal, crs)


if __name__ == '__main__':
    profile_worker = run_path(str(Path(__file__).with_name("profile_worker.py")))
    try:
        PROFILE = profile_worker["select_profile"]()
    except profile_worker["ProfileRefusal"] as error:
        print(json.dumps(dict(status="error", code=str(error))))
        sys.exit(0)
    LIMITS = PROFILE['limits']
    GRID = PROFILE['grid']

    try:
        reply = main()
    except Rejected as error:
        reply = dict(status='error', code=str(error))
    print(json.dumps(reply, separators=(',', ':')))

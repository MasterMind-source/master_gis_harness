"""Decode a bounded window of the approved GHS-BUILT-S UInt32 tile."""

from runpy import run_path

from hashlib import sha256
import json
import os
from pathlib import Path
import resource
from struct import iter_unpack
import sys




class Rejected(Exception):
    """A bounded rejection reported to the host."""


def load_backend():
    if sys.implementation.name != 'cpython' or '.'.join(map(str, sys.version_info[:3])) != PROFILE['python']:
        raise Rejected('BACKEND_UNAVAILABLE')
    sys.path.append('/usr/lib64/python3.14/site-packages')
    try:
        from osgeo import gdal, osr
    except ImportError:
        raise Rejected('BACKEND_UNAVAILABLE') from None
    proj = '.'.join(map(str, (osr.GetPROJVersionMajor(), osr.GetPROJVersionMinor(), osr.GetPROJVersionMicro())))
    if (gdal.VersionInfo('RELEASE_NAME') != PROFILE['gdal'] or proj != PROFILE['proj']
            or sha256(Path('/usr/share/proj/proj.db').read_bytes()).hexdigest() != PROFILE['projDatabaseSha256']
            or gdal.GetDriverByName('GTiff') is None):
        raise Rejected('BACKEND_UNAVAILABLE')
    gdal.UseExceptions()
    osr.UseExceptions()
    cache_bytes = LIMITS['gdalCacheBytes']
    if 'GDAL_CACHEMAX' in os.environ:
        cache_bytes = min(cache_bytes, int(os.environ['GDAL_CACHEMAX']) << 20)
    gdal.SetCacheMax(cache_bytes)
    srs = osr.SpatialReference()
    srs.SetFromUserInput(PROFILE['crs'])
    srs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    return gdal, osr, srs


def extract(gdal, osr, expected_srs):
    request = json.loads(Path('/input/request.json').read_text())
    source = Path('/input/source.tif')
    if not 0 < source.stat().st_size <= LIMITS['maxInputBytes']:
        raise Rejected('BUDGET_EXCEEDED')
    try:
        ds = gdal.OpenEx(str(source), gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=['GTiff'])
        if ds is None or ds.RasterCount != 1:
            raise Rejected('INPUT_FORMAT')
        srs = ds.GetSpatialRef()
        if srs is not None:
            srs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        expected = request['grid']
        scale = PROFILE['resolutionM']
        affine = (expected['originX'], scale, 0, expected['originY'], 0, -scale)
        if ((ds.RasterXSize, ds.RasterYSize) != (expected['width'], expected['height'])
                or ds.GetGeoTransform(can_return_null=True) != affine
                or srs is None or not srs.IsSame(expected_srs)
                or ds.GetGCPCount() or ds.GetMetadata('RPC') or ds.GetMetadata('GEOLOCATION')
                or ds.GetMetadataItem('AREA_OR_POINT') != 'Area'):
            raise Rejected('GRID_MISMATCH')
        band = ds.GetRasterBand(1)
        if (band.DataType != gdal.GDT_UInt32 or band.GetNoDataValue() != PROFILE['nodata']
                or band.GetMaskFlags() != gdal.GMF_NODATA or band.GetScale() not in (None, 1)
                or band.GetOffset() not in (None, 0) or band.GetUnitType() not in ('', 'm2')):
            raise Rejected('RASTER_ENCODING')
        win = request['window']
        x, y, w, h = (win[k] for k in ('column', 'row', 'width', 'height'))
        if (min(x, y) < 0 or min(w, h) < 1 or w*h > LIMITS['maxWindowCells']
                or x+w > ds.RasterXSize or y+h > ds.RasterYSize):
            raise Rejected('WINDOW_OUTSIDE_TILE')
        raw = band.ReadRaster(x, y, w, h, buf_type=gdal.GDT_UInt32)
        if raw is None or len(raw) != 4*w*h:
            raise Rejected('INPUT_FORMAT')
        cells = []
        for (value,) in iter_unpack('=I', raw):
            if value == PROFILE['nodata']:
                cells.append(None)
            elif value <= PROFILE['maxCellM2']:
                cells.append(value)
            else:
                raise Rejected('VALUE_OUT_OF_RANGE')
        return cells
    except RuntimeError:
        raise Rejected('INPUT_FORMAT') from None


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
    gdal, osr, srs = load_backend()
    if sys.argv[1:] == ['--probe']:
        return dict(status='ready', gdal=PROFILE['gdal'], proj=PROFILE['proj'], python=PROFILE['python'])
    if sys.argv[1:]:
        raise Rejected('BACKEND_FAILED')
    cells = extract(gdal, osr, srs)
    data = (json.dumps(cells, separators=(',', ':')) + '\n').encode('ascii')
    path = Path('/output/cells.json')
    with path.open('xb') as output:
        output.write(data)
    return dict(status='ok', bytes=len(data), sha256=sha256(data).hexdigest())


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
    print(json.dumps(reply, separators=(',', ':')))

"""Read the published Copernicus EMS feature area and check its original geometry."""

from runpy import run_path
from decimal import Decimal
from hashlib import sha256
import json
import math
from pathlib import Path
import os
import resource
import sys


CLASSES = {'Flooded area': 'FLOODED_AREA', 'Flood trace': 'FLOOD_TRACE'}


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
            or sha256(Path('/usr/share/proj/proj.db').read_bytes()).hexdigest() != PROFILE['projDatabaseSha256']):
        raise Rejected('BACKEND_UNAVAILABLE')
    gdal.UseExceptions()
    ogr.UseExceptions()
    osr.UseExceptions()
    cache_bytes = LIMITS['gdalCacheBytes']
    if 'GDAL_CACHEMAX' in os.environ:
        cache_bytes = min(cache_bytes, int(os.environ['GDAL_CACHEMAX']) << 20)
    gdal.SetCacheMax(cache_bytes)
    gdal.PushErrorHandler('CPLQuietErrorHandler')
    srs = osr.SpatialReference()
    srs.SetFromUserInput(PROFILE['crs'])
    srs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    return ogr, srs


def finite(value):
    return type(value) is int or type(value) is float and math.isfinite(value)


def inspect_geometry(geometry, budget):
    if not isinstance(geometry, dict):
        raise Rejected('GEOMETRY_FORMAT')
    polygons = geometry.get('coordinates')
    if geometry.get('type') == 'Polygon':
        polygons = [polygons]
    elif geometry.get('type') != 'MultiPolygon':
        raise Rejected('GEOMETRY_FORMAT')
    if not isinstance(polygons, list) or not polygons:
        raise Rejected('GEOMETRY_FORMAT')
    for polygon in polygons:
        if not isinstance(polygon, list) or not polygon:
            raise Rejected('GEOMETRY_FORMAT')
        for ring in polygon:
            if not isinstance(ring, list) or len(ring) < 4 or ring[0] != ring[-1]:
                raise Rejected('GEOMETRY_FORMAT')
            budget -= len(ring)
            if budget < 0:
                raise Rejected('BUDGET_EXCEEDED')
            west, east = 180, -180
            for point in ring:
                if not isinstance(point, list) or len(point) != 2 or not all(finite(v) for v in point):
                    raise Rejected('GEOMETRY_FORMAT')
                lon, lat = point
                if not -180 <= lon <= 180 or not -85 <= lat <= 85:
                    raise Rejected('GEOMETRY_FORMAT')
                west = min(west, lon)
                east = max(east, lon)
            if east - west >= 180:
                raise Rejected('GEOMETRY_FORMAT')
    return budget


def read_layer(ogr, srs):
    request = json.loads(Path('/input/request.json').read_text())
    source = Path('/input/observed.json')
    if not 0 < source.stat().st_size <= LIMITS['maxInputBytes']:
        raise Rejected('BUDGET_EXCEEDED')
    try:
        layer = json.loads(source.read_text(encoding='utf-8'))
    except (UnicodeError, ValueError, RecursionError):
        raise Rejected('INPUT_FORMAT') from None
    if not isinstance(layer, dict) or layer.get('type') != 'FeatureCollection' or layer.get('name') != request['layer']:
        raise Rejected('PRODUCT_MISMATCH')
    if layer.get('crs') != {'type': 'name', 'properties': {'name': PROFILE['axisTag']}}:
        raise Rejected('CRS_MISMATCH')
    features = layer.get('features')
    if not isinstance(features, list):
        raise Rejected('INPUT_FORMAT')
    if len(features) > LIMITS['maxFeatures']:
        raise Rejected('BUDGET_EXCEEDED')
    budget = LIMITS['maxVertices']
    details = []
    for item in features:
        if not isinstance(item, dict) or item.get('type') != 'Feature':
            raise Rejected('INPUT_FORMAT')
        props = item.get('properties')
        if not isinstance(props, dict) or props.get('event_type') != '5-Flood':
            raise Rejected('PRODUCT_MISMATCH')
        notation = props.get('notation')
        if not isinstance(notation, str) or notation not in CLASSES:
            raise Rejected('CLASS_MISMATCH')
        area = props.get('area')
        if not finite(area):
            raise Rejected('AREA_FORMAT')
        units = Decimal(str(area)) * PROFILE['sourceScale']
        if not 0 <= units <= PROFILE['maxAreaUnits'] or units != units.to_integral_value():
            raise Rejected('AREA_FORMAT')
        geometry = item.get('geometry')
        budget = inspect_geometry(geometry, budget)
        measured = geodesic_ha(ogr, srs, geometry)
        details.append([CLASSES[notation], int(units), measured])
    return dict(status='ok', rows=details, vertices=LIMITS['maxVertices']-budget)


def geodesic_ha(ogr, srs, geometry):
    try:
        geom = ogr.CreateGeometryFromJson(json.dumps(geometry, separators=(',', ':'), allow_nan=False))
        if geom is None or geom.IsEmpty():
            raise Rejected('GEOMETRY_FORMAT')
        geom.AssignSpatialReference(srs)
        if not geom.IsValid():
            return None
        value = geom.GeodesicArea() / 10000
        if not math.isfinite(value) or value <= 0:
            raise Rejected('GEOMETRY_FORMAT')
        return value
    except (RuntimeError, ValueError):
        raise Rejected('GEOMETRY_FORMAT') from None


def main():
    resource.setrlimit(resource.RLIMIT_CPU,(LIMITS['cpuSeconds'],LIMITS['cpuSeconds']+1))
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = LIMITS['addressSpaceBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
    resource.setrlimit(resource.RLIMIT_CORE,(0,0))
    ogr, srs = load_backend()
    if sys.argv[1:] == ['--probe']:
        return dict(status='ready', **{key:PROFILE[key] for key in ('python','gdal','proj','geos')})
    if sys.argv[1:]:
        raise Rejected('BACKEND_FAILED')
    return read_layer(ogr, srs)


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
        reply = dict(status='error',code=str(error))
    print(json.dumps(reply,separators=(',', ':'),allow_nan=False))

"""Fixed bounded OGR/OSR backend. Invoked in isolated Python by the native Host."""
import ctypes as C
import ctypes.util
import hashlib
import json
import math
import os
from pathlib import Path
import sqlite3
import sys
from osgeo import gdal, ogr, osr

gdal.UseExceptions()
ogr.UseExceptions()
osr.UseExceptions()
gdal.PushErrorHandler('CPLQuietErrorHandler')
# The option is a comma-separated library list, not a boolean. Empty disables inherited loads.
gdal.SetConfigOption('OGR_SQLITE_LOAD_EXTENSIONS', '')
gdal.SetConfigOption('GDAL_PAM_ENABLED', 'NO')
gdal.SetConfigOption('PROJ_NETWORK', 'OFF')
os.environ['PROJ_NETWORK'] = 'OFF'
os.environ.pop('PROJ_AUX_DB', None)
osr.SetPROJEnableNetwork(False)


class Refusal(Exception):
    """Carry only closed sandbox diagnostic fields."""
    def __init__(self, code, reason, field_role=None, *, phase='preflight', ordinal=None):
        super().__init__(code)
        self.diagnostic = {'code': code, 'phase': phase, 'reason': reason}
        if field_role is not None:
            self.diagnostic['fieldRole'] = field_role
        if ordinal is not None and 0 <= ordinal <= 2_147_483_647:
            self.diagnostic['featureOrdinal'] = ordinal


def fail(code, reason, field_role=None, **details):
    raise Refusal(code, reason, field_role, **details)


def srs(code):
    s = osr.SpatialReference()
    s.ImportFromEPSG(int(code.split(':')[1]))
    s.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    return s


def check_pair(source, target, extent):
    if source in (None, '') or target in (None, ''):
        fail('CRS_MISSING', 'MISSING', 'crs')
    if not isinstance(source, str) or not isinstance(target, str):
        fail('UNSUPPORTED_CRS', 'INVALID', 'crs')
    if source == 'EPSG:4326' and target in ('EPSG:32618', 'EPSG:26918') and extent is not None:
        west, east, south, north = extent
        if not -78 <= west <= east <= -72 or not 0 <= south <= north <= 84:
            fail('INVALID_GEOMETRY', 'INVALID', 'geometry')
        return
    if source == target or {source, target} != {'EPSG:4326', 'EPSG:32654'}:
        fail('UNSUPPORTED_CRS', 'UNSUPPORTED', 'crs')


def validate_point(p, code, *, ordinal=None, phase='preflight'):
    error_code = 'INVALID_INPUT' if ordinal is None else 'INVALID_GEOMETRY'
    if not isinstance(p, (list, tuple)) or len(p) != 2 or any(type(v) not in (int, float) or not math.isfinite(v) for v in p):
        fail(error_code, 'INVALID', 'geometry', phase=phase, ordinal=ordinal)
    x, y = p
    if code == 'EPSG:4326':
        valid = -180 <= x <= 180 and -90 <= y <= 90
    else:
        valid = 100000 <= x <= 900000 and 0 <= y <= 9400000
    if not valid:
        fail(error_code, 'INVALID', 'geometry', phase=phase, ordinal=ordinal)


def operation(source, target, database, extent=None):
    """Select a real normalized PROJ operation and pin that pipeline into OSR."""
    check_pair(source, target, extent)
    db = Path(database)
    if not db.is_absolute() or db.name != 'proj.db' or not db.is_file():
        fail('BACKEND_UNAVAILABLE', 'UNAVAILABLE', 'crs')
    osr.SetPROJSearchPaths([str(db.parent)])
    p = C.CDLL(ctypes.util.find_library('proj'))
    declarations = {
        'proj_context_create': (C.c_void_p, []),
        'proj_log_level': (C.c_int, [C.c_void_p, C.c_int]),
        'proj_context_destroy': (None, [C.c_void_p]),
        'proj_context_set_enable_network': (C.c_int, [C.c_void_p, C.c_int]),
        'proj_context_set_search_paths': (None, [C.c_void_p, C.c_int, C.POINTER(C.c_char_p)]),
        'proj_context_set_database_path': (C.c_int, [C.c_void_p, C.c_char_p, C.c_void_p, C.c_void_p]),
        'proj_create': (C.c_void_p, [C.c_void_p, C.c_char_p]),
        'proj_create_operation_factory_context': (C.c_void_p, [C.c_void_p, C.c_char_p]),
        'proj_operation_factory_context_set_area_of_interest': (None, [C.c_void_p, C.c_void_p, C.c_double, C.c_double, C.c_double, C.c_double]),
        'proj_create_operations': (C.c_void_p, [C.c_void_p, C.c_void_p, C.c_void_p, C.c_void_p]),
        'proj_list_get_count': (C.c_int, [C.c_void_p]),
        'proj_list_get': (C.c_void_p, [C.c_void_p, C.c_void_p, C.c_int]),
        'proj_list_destroy': (None, [C.c_void_p]),
        'proj_operation_factory_context_destroy': (None, [C.c_void_p]),
        'proj_create_crs_to_crs': (C.c_void_p, [C.c_void_p, C.c_char_p, C.c_char_p, C.c_void_p]),
        'proj_normalize_for_visualization': (C.c_void_p, [C.c_void_p, C.c_void_p]),
        'proj_get_name': (C.c_char_p, [C.c_void_p]),
        'proj_as_proj_string': (C.c_char_p, [C.c_void_p, C.c_void_p, C.c_int, C.c_void_p]),
        'proj_coordoperation_has_ballpark_transformation': (C.c_int, [C.c_void_p, C.c_void_p]),
        'proj_coordoperation_get_grid_used_count': (C.c_int, [C.c_void_p, C.c_void_p]),
        'proj_coordoperation_get_accuracy': (C.c_double, [C.c_void_p, C.c_void_p]),
        'proj_destroy': (None, [C.c_void_p]),
    }
    for name, (restype, argtypes) in declarations.items():
        f = getattr(p, name)
        f.restype, f.argtypes = restype, argtypes
    ctx = p.proj_context_create()
    raw = normalized = factory = candidates = source_crs = target_crs = None
    try:
        p.proj_log_level(ctx, 0)  # PJ_LOG_NONE
        p.proj_context_set_enable_network(ctx, 0)
        paths = (C.c_char_p * 1)(os.fsencode(db.parent))
        p.proj_context_set_search_paths(ctx, 1, paths)
        if not p.proj_context_set_database_path(ctx, os.fsencode(db), None, None):
            fail('BACKEND_UNAVAILABLE', 'READ_FAILED', 'crs')
        needs_grid = False
        if target == 'EPSG:26918':
            west, east, south, north = extent
            source_crs = p.proj_create(ctx, source.encode())
            target_crs = p.proj_create(ctx, target.encode())
            factory = p.proj_create_operation_factory_context(ctx, None)
            if not source_crs or not target_crs or not factory:
                fail('BACKEND_UNAVAILABLE', 'UNAVAILABLE', 'crs')
            p.proj_operation_factory_context_set_area_of_interest(ctx, factory, west, south, east, north)
            candidates = p.proj_create_operations(ctx, source_crs, target_crs, factory)
            for index in range(p.proj_list_get_count(candidates) if candidates else 0):
                candidate = p.proj_list_get(ctx, candidates, index)
                if not candidate:
                    continue
                if not p.proj_coordoperation_has_ballpark_transformation(ctx, candidate):
                    if p.proj_coordoperation_get_grid_used_count(ctx, candidate) == 0:
                        raw = candidate
                        break
                    needs_grid = True
                p.proj_destroy(candidate)
        else:
            raw = p.proj_create_crs_to_crs(ctx, source.encode(), target.encode(), None)
        if not raw:
            fail('UNSUPPORTED_CRS', 'MISSING_GRID' if needs_grid else 'UNAVAILABLE', 'crs')
        normalized = p.proj_normalize_for_visualization(ctx, raw)
        if not normalized:
            fail('UNSUPPORTED_CRS', 'UNAVAILABLE', 'crs')
        if p.proj_coordoperation_has_ballpark_transformation(ctx, normalized):
            fail('UNSUPPORTED_CRS', 'UNSUPPORTED', 'crs')
        if p.proj_coordoperation_get_grid_used_count(ctx, normalized) != 0:
            fail('UNSUPPORTED_CRS', 'MISSING_GRID', 'crs')
        name, pipeline = p.proj_get_name(normalized), p.proj_as_proj_string(ctx, raw, 0, None)
        if not name or not pipeline:
            fail('UNSUPPORTED_CRS', 'UNAVAILABLE', 'crs')
        accuracy = p.proj_coordoperation_get_accuracy(ctx, normalized)
        version = '.'.join(map(str, [osr.GetPROJVersionMajor(), osr.GetPROJVersionMinor(), osr.GetPROJVersionMicro()]))
        with sqlite3.connect(db.as_uri() + '?mode=ro', uri=True) as conn:
            metadata = dict(conn.execute('SELECT key,value FROM metadata'))
        receipt = {'name': name.decode(), 'pipeline': pipeline.decode(), 'backend': 'GDAL/OGR/OSR + PROJ',
                   'backendVersion': gdal.VersionInfo('RELEASE_NAME'), 'projVersion': version,
                   'axisOrder': 'traditional_xy', 'pipelineAxisOrder': 'authority; OSR applies traditional_xy mapping',
                   'databaseIdentity': 'sha256:' + hashlib.sha256(db.read_bytes()).hexdigest(),
                   'databaseMetadata': metadata, 'grids': [], 'networkEnabled': False, 'ballpark': False,
                   'pythonVersion': sys.version.split()[0],
                   'backendSha256': hashlib.sha256(Path(__file__).read_bytes()).hexdigest()}
        opts = osr.CoordinateTransformationOptions()
        opts.SetBallparkAllowed(False)
        opts.SetOnlyBest(True)
        opts.SetOperation(pipeline.decode())
        tr = osr.CreateCoordinateTransformation(srs(source), srs(target), opts)
        if tr is None:
            fail('UNSUPPORTED_CRS', 'UNAVAILABLE', 'crs')
        return tr, receipt, None if accuracy < 0 else accuracy
    finally:
        if normalized:
            p.proj_destroy(normalized)
        if raw:
            p.proj_destroy(raw)
        if candidates:
            p.proj_list_destroy(candidates)
        if factory:
            p.proj_operation_factory_context_destroy(factory)
        for crs in (source_crs, target_crs):
            if crs:
                p.proj_destroy(crs)
        p.proj_context_destroy(ctx)


def vertices(g):
    result = [g.GetPoint(i)[:2] for i in range(g.GetPointCount())]
    for i in range(g.GetGeometryCount()):
        result.extend(vertices(g.GetGeometryRef(i)))
    return result


def structure(g):
    return (g.GetGeometryType(), g.GetPointCount(), tuple(structure(g.GetGeometryRef(i)) for i in range(g.GetGeometryCount())))


CEILINGS = dict(maxFeatures=100000, maxFileBytes=128 << 20, maxWkbBytes=64 << 20)


def load(path, name, limits, *, phase='preflight'):
    def reject(code, reason, role='layer'):
        fail(code, reason, role, phase=phase)

    try:
        size = os.stat(path).st_size
    except (OSError, TypeError, ValueError):
        reject('INVALID_LAYER', 'READ_FAILED')
    if size == 0:
        reject('INVALID_LAYER', 'EMPTY')
    if size > limits['maxFileBytes']:
        reject('RESOURCE_LIMIT', 'LIMIT_EXCEEDED')
    try:
        ds = gdal.OpenEx(path, gdal.OF_VECTOR | gdal.OF_READONLY, allowed_drivers=['GPKG'])
    except RuntimeError:
        reject('INVALID_LAYER', 'READ_FAILED')
    if ds is None:
        reject('INVALID_LAYER', 'READ_FAILED')
    layer = ds.GetLayerByName(name)
    if layer is None:
        reject('INVALID_LAYER', 'MISSING')
    s = layer.GetSpatialRef()
    if s is None or not s.GetAuthorityCode(None) or s.GetName() in ('Undefined geographic SRS', 'Undefined Cartesian SRS'):
        reject('CRS_MISSING', 'MISSING', 'crs')
    if s.GetAuthorityName(None) != 'EPSG' or s.GetAuthorityCode(None) not in ('4326', '32618', '32654', '26918'):
        reject('CRS_GEOGRAPHIC_UNSUPPORTED' if s.IsGeographic() else 'UNSUPPORTED_CRS', 'UNSUPPORTED', 'crs')
    code = 'EPSG:' + s.GetAuthorityCode(None)
    if not s.IsSame(srs(code)):
        reject('CRS_MISMATCH', 'MISMATCH', 'crs')
    count = layer.GetFeatureCount()
    if count <= 0:
        reject('INVALID_LAYER', 'EMPTY' if count == 0 else 'READ_FAILED')
    if count > limits['maxFeatures']:
        reject('RESOURCE_LIMIT', 'LIMIT_EXCEEDED')
    definition = layer.GetLayerDefn()
    fields = [(definition.GetFieldDefn(i).GetName(), definition.GetFieldDefn(i).GetType(),
               definition.GetFieldDefn(i).GetSubType(), definition.GetFieldDefn(i).GetWidth(),
               definition.GetFieldDefn(i).GetPrecision()) for i in range(definition.GetFieldCount())]
    return ds, layer, code, fields, count


def rows(layer, code, count, limits, transform=None, target=None, *, phase='preflight'):
    seen = size = 0
    def reject(code, reason):
        fail(code, reason, 'geometry', phase=phase, ordinal=seen)

    for feature in layer:
        seen += 1
        if seen > count:
            fail('INVALID_LAYER', 'MISMATCH', 'layer', phase=phase)
        g = feature.GetGeometryRef()
        if g is None:
            reject('INVALID_GEOMETRY', 'NULL_GEOMETRY')
        if g.IsEmpty():
            reject('INVALID_GEOMETRY', 'EMPTY_GEOMETRY')
        if g.Is3D() or g.IsMeasured():
            reject('UNSUPPORTED_GEOMETRY', 'INVALID_TYPE')
        if not g.IsValid():
            reject('INVALID_GEOMETRY', 'INVALID')
        if ogr.GT_Flatten(g.GetGeometryType()) not in (ogr.wkbPoint, ogr.wkbLineString, ogr.wkbPolygon,
                                                     ogr.wkbMultiPoint, ogr.wkbMultiLineString, ogr.wkbMultiPolygon):
            reject('UNSUPPORTED_GEOMETRY', 'INVALID_TYPE')
        size += g.WkbSize()
        if g.WkbSize() > 4000000 or size > limits['maxWkbBytes']:
            reject('RESOURCE_LIMIT', 'LIMIT_EXCEEDED')
        for point in vertices(g):
            validate_point(point, code, ordinal=seen, phase=phase)
        if transform:
            if g.Transform(transform) != 0:
                fail('BACKEND_FAILED', 'FAILED', 'crs', phase='execute')
            for point in vertices(g):
                validate_point(point, target, ordinal=seen, phase='execute')
            if not g.IsValid():
                fail('INVALID_GEOMETRY', 'INVALID', 'geometry', phase='execute', ordinal=seen)
        yield feature.GetFID(), g.Clone(), [feature.GetField(i) for i in range(feature.GetFieldCount())]
    if seen != count:
        fail('INVALID_LAYER', 'MISMATCH', 'layer', phase=phase)


def vector(q):
    limits = q.get('limits', CEILINGS)
    if (not isinstance(limits, dict) or limits.keys() != CEILINGS.keys()
            or any(type(v) is not int or not 1 <= v <= CEILINGS[k] for k, v in limits.items())):
        fail('INVALID_INPUT', 'INVALID', phase='input')
    source, layer, target = q['input'], q['layer'], q['targetCrs']
    ds, original, code, fields, count = load(source, layer, limits)
    extent = original.GetExtent() if target in ('EPSG:32618', 'EPSG:26918') else None
    tr, op, accuracy = operation(code, target, q['database'], extent)
    if q['mode'] == 'vector':
        # Only the unpublished private copy is writable. Avoid a dangling disk journal on cancellation.
        gdal.SetConfigOption('OGR_SQLITE_JOURNAL', 'MEMORY')
        out = ogr.GetDriverByName('GPKG').CreateDataSource(q['output'])
        if out is None:
            fail('EXPORT_FAILED', 'WRITE_FAILED', 'output', phase='export')
        dest = out.CreateLayer('reproject', srs(target), original.GetGeomType())
        for i in range(original.GetLayerDefn().GetFieldCount()):
            if dest.CreateField(original.GetLayerDefn().GetFieldDefn(i)) != 0:
                fail('EXPORT_FAILED', 'WRITE_FAILED', 'output', phase='export')
        for irow, (fid, g, attrs) in enumerate(rows(original, code, count, limits, tr, target)):
            if irow % 1024 == 0:
                dest.StartTransaction()
            f = ogr.Feature(dest.GetLayerDefn())
            f.SetFID(fid)
            for i, value in enumerate(attrs):
                if value is None:
                    f.SetFieldNull(i)
                elif isinstance(value, (bytes, bytearray)):
                    f.SetFieldBinaryFromHexString(i, bytes(value).hex())
                elif isinstance(value, list):
                    fail('SCHEMA_INVALID', 'INVALID_TYPE', 'attribute')
                else:
                    f.SetField(i, value)
            f.SetGeometry(g)
            if dest.CreateFeature(f) != 0:
                fail('EXPORT_FAILED', 'WRITE_FAILED', 'output', phase='export')
            if (irow + 1) % 1024 == 0 or irow + 1 == count:
                dest.CommitTransaction()
                if os.stat(q['output']).st_size > limits['maxFileBytes']:
                    fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED', 'output', phase='export')
        f = dest = out = None
    outds, dest, actual_code, actual_fields, actual = load(q['output'], 'reproject', limits, phase='execute')
    if actual_code != target:
        fail('CRS_MISMATCH', 'MISMATCH', 'crs', phase='execute')
    if fields != actual_fields or actual != count:
        fail('QC_FAILED', 'MISMATCH', phase='execute')
    tolerance, maximum = (1e-8 if target == 'EPSG:4326' else .001), 0.0
    original.ResetReading()
    expected = rows(original, code, count, limits, tr, target)
    for (fid, g, attrs), (key, other, values) in zip(expected, rows(dest, target, count, limits, phase='execute'), strict=True):
        if fid != key or attrs != values or structure(g) != structure(other):
            fail('QC_FAILED', 'MISMATCH', phase='execute')
        error = max((math.dist(a, b) for a, b in zip(vertices(g), vertices(other), strict=True)), default=0)
        if not math.isfinite(error) or error > tolerance:
            fail('QC_FAILED', 'MISMATCH', 'geometry', phase='execute')
        maximum = max(maximum, error)
    return {'source': {'crs': code, 'featureCount': count, 'fields': [[v[0], ogr.GetFieldTypeName(v[1])] for v in fields],
                       'geometryType': ogr.GeometryTypeToName(original.GetGeomType()), 'coordinateUnit': 'degree' if code == 'EPSG:4326' else 'metre'},
            'operation': op, 'accuracyMetres': accuracy,
            'qc': {'passed': True, 'method': 'OSR traditional GIS axis order coordinate transform; per-vertex comparison; stable FID and full attribute/structure comparison',
                   'featureCount': actual, 'inputFeatureCount': count, 'completeInputChecked': True,
                   'uniqueInputRows': True, 'empty': False, 'fieldsPreserved': True, 'validGeometry': True,
                   'maxError': maximum, 'tolerance': tolerance, 'extent': list(dest.GetExtent()),
                   'crs': target, 'coordinateUnit': 'degree' if target == 'EPSG:4326' else 'metre'}}


def points(q):
    if set(q) != {'mode','database','sourceCrs','targetCrs','axisOrder','points'} or q['axisOrder'] != 'traditional_xy':
        fail('INVALID_INPUT', 'INVALID', phase='input')
    if not isinstance(q['points'], list) or not 1 <= len(q['points']) <= 1000:
        fail('INVALID_INPUT', 'INVALID', phase='input')
    tr, op, accuracy = operation(q['sourceCrs'], q['targetCrs'], q['database'])
    result = []
    for p in q['points']:
        validate_point(p, q['sourceCrs'], phase='input')
        v = list(tr.TransformPoint(*p)[:2])
        validate_point(v, q['targetCrs'], phase='execute')
        result.append(v)
    return {'ok': True, 'points': result, 'sourceCrs': q['sourceCrs'], 'targetCrs': q['targetCrs'],
            'axisOrder': 'traditional_xy', 'sourceUnit': 'degree' if q['sourceCrs'] == 'EPSG:4326' else 'metre',
            'targetUnit': 'degree' if q['targetCrs'] == 'EPSG:4326' else 'metre', 'operation': op,
            'accuracyMetres': accuracy, 'qc': {'passed': True, 'maxError': 0, 'tolerance': 0,
            'numericErrorEvaluated': False,
            'method': 'finite/range checks only; maxError=0 and tolerance=0 are placeholders, not measured numeric error or accuracy'},
            'scientificStatus': 'UNVERIFIED'}


def main():
    q = json.load(sys.stdin)
    if not isinstance(q, dict) or q.get('mode') not in ('points', 'vector', 'qc'):
        fail('INVALID_INPUT', 'INVALID', phase='input')
    result = points(q) if q['mode'] == 'points' else vector(q)
    print(json.dumps(result, allow_nan=False))


if __name__ == '__main__':
    try:
        main()
    except Refusal as error:
        print(json.dumps({'error': error.diagnostic}))
        sys.exit(1)
    except json.JSONDecodeError:
        print(json.dumps({'error': {'code': 'INVALID_INPUT', 'phase': 'input', 'reason': 'INVALID'}}))
        sys.exit(1)
    except Exception:
        print(json.dumps({'error': {'code': 'BACKEND_FAILED', 'phase': 'execute', 'reason': 'FAILED'}}))
        sys.exit(1)

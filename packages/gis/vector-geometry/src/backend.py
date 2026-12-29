"""Fixed QGIS algorithms on private GeoPackage copies; fresh OGR readback is mandatory."""
import hashlib
import json
import math
import os
from pathlib import Path
import re
import resource
import sys
os.environ['OPENBLAS_NUM_THREADS'] = '1'
os.environ['OMP_NUM_THREADS'] = '1'
from osgeo import gdal, ogr, osr
from qgis.core import Qgis, QgsGeometry, QgsTopologyPreservingSimplifier

gdal.UseExceptions()
ogr.UseExceptions()
osr.UseExceptions()
gdal.PushErrorHandler('CPLQuietErrorHandler')
osr.SetPROJEnableNetwork(False)
for key, value in {'OGR_SQLITE_LOAD_EXTENSIONS': '', 'GDAL_PAM_ENABLED': 'NO', 'OGR_SQLITE_JOURNAL': 'OFF', 'PROJ_NETWORK': 'OFF'}.items():
    gdal.SetConfigOption(key, value)
RECEIPT_ROWS = 1_000
GEOMS = {ogr.wkbPoint, ogr.wkbMultiPoint, ogr.wkbLineString, ogr.wkbMultiLineString, ogr.wkbPolygon, ogr.wkbMultiPolygon}
MULTI = {ogr.wkbPoint: ogr.wkbMultiPoint, ogr.wkbLineString: ogr.wkbMultiLineString, ogr.wkbPolygon: ogr.wkbMultiPolygon}
GEOMETRY_VALUES = {
    ogr.wkbUnknown: 'Geometry', ogr.wkbPoint: 'Point', ogr.wkbMultiPoint: 'MultiPoint',
    ogr.wkbLineString: 'LineString', ogr.wkbMultiLineString: 'MultiLineString',
    ogr.wkbPolygon: 'Polygon', ogr.wkbMultiPolygon: 'MultiPolygon',
    ogr.wkbGeometryCollection: 'GeometryCollection',
}
LINES = {ogr.wkbLineString, ogr.wkbMultiLineString}
POLYGONS = {ogr.wkbPolygon, ogr.wkbMultiPolygon}
FIELDS = {ogr.OFTInteger, ogr.OFTInteger64, ogr.OFTReal, ogr.OFTString, ogr.OFTDate, ogr.OFTDateTime, ogr.OFTBinary}


class Refusal(Exception):
    """Carry only closed sandbox diagnostic fields."""
    def __init__(self, code, reason, field_role=None, *, phase='preflight', ordinal=None):
        super().__init__(code)
        self.diagnostic = {'code': code, 'phase': phase, 'reason': reason}
        if field_role is not None:
            self.diagnostic['fieldRole'] = field_role
        if ordinal is not None:
            self.diagnostic['featureOrdinal'] = ordinal


def fail(code, reason, field_role=None, **details):
    raise Refusal(code, reason, field_role, **details)


class GeometryPreflightRefusal(Refusal):
    """Geometry type refusals use the sandbox runner's closed worker diagnostic."""
    def __init__(self, code, reason, expected, actual, ordinal=None):
        super().__init__(code, reason, 'geometry', ordinal=ordinal)
        self.diagnostic['expected'] = GEOMETRY_VALUES.get(ogr.GT_Flatten(expected), 'Unknown')
        self.diagnostic['actual'] = 'None' if actual is None else GEOMETRY_VALUES.get(ogr.GT_Flatten(actual), 'Unknown')


def validate(q):
    if not isinstance(q, dict):
        fail('SCHEMA_INVALID', 'INVALID')
    common = {'input', 'layer', 'output', 'mode', 'operation', 'outputLimit', 'maxFeatures', 'maxFields', 'maxVertices', 'maxTotalVertices', 'maxMemoryBytes', 'timeoutMs'}
    specific = {'measure': {'measures', 'measurementMode', 'unit', 'includePerFeature'}, 'simplify': {'tolerance', 'unit', 'preserveTopology'}, 'repair': {'method', 'onTypeChange'}, 'buffer': {'distance_m'}}
    op = q.get('operation')
    if not isinstance(op, str) or op not in specific:
        fail('SCHEMA_INVALID', 'UNSUPPORTED')
    required = common | specific.get(op, set())
    optional = {'segments', 'quad_segs', 'dissolve'} if op == 'buffer' else set()
    if not required <= set(q) <= required | optional or q['mode'] not in ('process', 'qc'):
        fail('SCHEMA_INVALID', 'INVALID')
    if type(q['layer']) is not str or not re.fullmatch('[A-Za-z][A-Za-z0-9_]{0,62}', q['layer']):
        fail('INVALID_LAYER', 'INVALID', 'layer')
    if q['layer'].lower().startswith(('gpkg_', 'sqlite_')):
        fail('INVALID_LAYER', 'RESERVED', 'layer')
    ceilings = {'maxFeatures': 20_000, 'maxFields': 128, 'maxVertices': 100000, 'maxTotalVertices': 2_000_000, 'maxMemoryBytes': 2147483648, 'timeoutMs': 300000, 'outputLimit': 67108864}
    for key, ceiling in ceilings.items():
        if type(q[key]) is not int or not 1 <= q[key] <= ceiling:
            fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED')
    if op == 'measure':
        if not isinstance(q['measures'], list) or not 1 <= len(q['measures']) <= 2 or any(x not in ('area', 'length') for x in q['measures']) or len(set(q['measures'])) != len(q['measures']) or q['measurementMode'] != 'planar_projected' or q['unit'] != 'metre' or type(q['includePerFeature']) is not bool:
            fail('INVALID_INPUT', 'INVALID')
    elif op == 'simplify':
        if type(q['tolerance']) not in (int, float) or not math.isfinite(q['tolerance']) or q['tolerance'] <= 0 or q['unit'] != 'metre' or type(q['preserveTopology']) is not bool:
            fail('INVALID_INPUT', 'INVALID')
    elif op == 'buffer':
        radius = q['distance_m']
        segments = q.get('segments', q.get('quad_segs', 16))
        if type(radius) not in (int, float) or not math.isfinite(radius) or radius <= 0:
            fail('INVALID_INPUT', 'INVALID')
        if ('segments' in q and 'quad_segs' in q) or type(segments) is not int or not 1 <= segments <= 64 or type(q.get('dissolve', False)) is not bool:
            fail('INVALID_INPUT', 'INVALID')
        q['segments'] = segments
        q['dissolve'] = q.get('dissolve', False)
    elif q['method'] != 'make_valid' or q['onTypeChange'] not in ('preserve_multi', 'reject'):
        fail('INVALID_INPUT', 'UNSUPPORTED')


def engine():
    return {'backend': 'QGIS/GEOS + independent OGR readback', 'qgis': Qgis.QGIS_VERSION, 'gdal': gdal.VersionInfo('RELEASE_NAME'),
            'qgisGeos': Qgis.geosVersion(),
            'geos': '.'.join(str(x) for x in (ogr.GetGEOSVersionMajor(), ogr.GetGEOSVersionMinor(), ogr.GetGEOSVersionMicro())),
            'proj': '.'.join(str(x) for x in (osr.GetPROJVersionMajor(), osr.GetPROJVersionMinor(), osr.GetPROJVersionMicro())),
            'pythonVersion': sys.version.split()[0], 'helperSha256': hashlib.sha256(Path(__file__).read_bytes()).hexdigest(), 'networkEnabled': False,
            'algorithm': 'QgsGeometry.area/length; QgsGeometry.simplify or QgsTopologyPreservingSimplifier; QgsGeometry.makeValid(Linework, keepCollapsed=False)'}


def generic_family(layer, count, q):
    """Infer one 2D multipart family from the bounded source features."""
    first = None
    for ordinal, feature in enumerate(layer, 1):
        if ordinal > count:
            fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED', 'layer')
        geometry = feature.GetGeometryRef()
        actual = geometry.GetGeometryType() if geometry is not None else None
        expected = ogr.wkbUnknown if first is None else first
        if actual is not None and ogr.GT_Flatten(actual) == ogr.wkbGeometryCollection:
            raise GeometryPreflightRefusal('HETEROGENEOUS_GEOMETRY', 'GEOMETRY_COLLECTION', expected, actual, ordinal)
        if geometry is None:
            raise GeometryPreflightRefusal('INVALID_GEOMETRY', 'NULL_GEOMETRY', expected, actual, ordinal)
        if actual not in GEOMS:
            raise GeometryPreflightRefusal('UNSUPPORTED_GEOMETRY', 'INVALID_TYPE', expected, actual, ordinal)
        if geometry.IsEmpty():
            raise GeometryPreflightRefusal('INVALID_GEOMETRY', 'EMPTY_GEOMETRY', expected, actual, ordinal)
        if first is None:
            first = actual
        elif MULTI.get(actual, actual) != MULTI.get(first, first):
            raise GeometryPreflightRefusal('HETEROGENEOUS_GEOMETRY', 'MIXED_FAMILIES', first, actual, ordinal)
    if first is None or ordinal != count:
        fail('QC_FAILED', 'MISMATCH', 'layer')
    if q['operation'] != 'repair' or q['onTypeChange'] != 'preserve_multi':
        raise GeometryPreflightRefusal('UNSUPPORTED_GEOMETRY', 'INVALID_TYPE', first, ogr.wkbUnknown)
    layer.ResetReading()
    return MULTI.get(first, first)


def open_layer(q, path, *, source=False):
    phase = 'preflight' if source else 'execute'

    def reject(code, reason, field_role):
        fail(code if source else 'QC_FAILED', reason, field_role, phase=phase)

    try:
        ds = gdal.OpenEx(path, gdal.OF_VECTOR | gdal.OF_READONLY, allowed_drivers=['GPKG'])
    except RuntimeError:
        reject('INVALID_INPUT', 'READ_FAILED', 'layer')
    if ds is None:
        reject('INVALID_INPUT', 'READ_FAILED', 'layer')
    layer = ds.GetLayerByName(q['layer'])
    if layer is None:
        reject('INVALID_LAYER', 'MISSING', 'layer')
    declared = layer.GetGeomType()
    generic = source and declared == ogr.wkbUnknown
    if source and ogr.GT_Flatten(declared) == ogr.wkbGeometryCollection:
        raise GeometryPreflightRefusal('HETEROGENEOUS_GEOMETRY', 'GEOMETRY_COLLECTION', ogr.wkbUnknown, declared)
    if declared not in GEOMS and not generic:
        reject('UNSUPPORTED_GEOMETRY', 'INVALID_TYPE', 'geometry')
    count = layer.GetFeatureCount()
    if count == 0:
        reject('INVALID_LAYER', 'EMPTY', 'layer')
    if not 1 <= count <= q['maxFeatures']:
        fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED', 'layer', phase=phase)
    srs = layer.GetSpatialRef()
    if srs is None or srs.GetName().startswith('Undefined'):
        reject('CRS_MISSING', 'MISSING', 'crs')
    if srs.IsLocal() or not (srs.IsProjected() or srs.IsGeographic()) or srs.IsCompound():
        reject('UNSUPPORTED_CRS', 'UNSUPPORTED', 'crs')
    if not generic and q['operation'] != 'repair':
        if not srs.IsProjected():
            reject('CRS_GEOGRAPHIC_UNSUPPORTED', 'UNSUPPORTED', 'crs')
        if srs.GetLinearUnitsName().lower() not in ('metre', 'meter', 'metres', 'meters') or not math.isclose(srs.GetLinearUnits(), 1.0, rel_tol=0, abs_tol=1e-12):
            reject('UNSUPPORTED_CRS', 'UNSUPPORTED', 'crs')
        if q['operation'] != 'buffer' and declared not in LINES | POLYGONS:
            reject('UNSUPPORTED_GEOMETRY', 'INVALID_TYPE', 'geometry')
        if q['operation'] == 'measure' and 'area' in q['measures'] and declared not in POLYGONS:
            reject('UNSUPPORTED_GEOMETRY', 'INVALID_TYPE', 'geometry')
    definition = layer.GetLayerDefn()
    if definition.GetGeomFieldCount() != 1:
        reject('SCHEMA_INVALID', 'UNSUPPORTED', 'geometry')
    if definition.GetFieldCount() > q['maxFields']:
        fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED', 'attribute', phase=phase)
    fields = [definition.GetFieldDefn(i) for i in range(definition.GetFieldCount())]
    if any(f.GetType() not in FIELDS for f in fields):
        reject('SCHEMA_INVALID', 'UNSUPPORTED', 'attribute')
    if len({f.GetName().lower() for f in fields}) != len(fields):
        reject('FIELD_CONFLICT', 'DUPLICATE', 'attribute')
    geometry_type = generic_family(layer, count, q) if generic else declared
    return ds, layer, fields, count, geometry_type


def field_schema(fields):
    return [(f.GetName(), f.GetType(), f.GetSubType(), f.GetWidth(), f.GetPrecision(), f.IsNullable(), f.GetDefault()) for f in fields]


def inspect_geometry(g, expected, q, ordinal, valid=True, *, source=False):
    phase = 'preflight' if source else 'execute'

    def reject(code, reason):
        if source:
            raise GeometryPreflightRefusal(code, reason, expected, actual, ordinal)
        fail('QC_FAILED', reason, 'geometry', phase=phase, ordinal=ordinal)

    actual = g.GetGeometryType() if g is not None else None
    if source and actual is not None and actual != expected:
        if ogr.GT_Flatten(actual) == ogr.wkbGeometryCollection:
            raise GeometryPreflightRefusal('HETEROGENEOUS_GEOMETRY', 'GEOMETRY_COLLECTION', expected, actual, ordinal)
        if actual in GEOMS:
            reason = 'MIXED_TYPES' if MULTI.get(actual, actual) == MULTI.get(expected, expected) else 'MIXED_FAMILIES'
            raise GeometryPreflightRefusal('HETEROGENEOUS_GEOMETRY', reason, expected, actual, ordinal)
    if g is None:
        reject('INVALID_GEOMETRY', 'NULL_GEOMETRY')
    if g.IsEmpty():
        reject('INVALID_GEOMETRY', 'EMPTY_GEOMETRY')
    if g.Is3D() or g.IsMeasured() or actual != expected:
        reject('UNSUPPORTED_GEOMETRY', 'INVALID_TYPE')
    count = 0
    def walk(part):
        nonlocal count
        if part.IsEmpty():
            reject('INVALID_GEOMETRY', 'EMPTY_GEOMETRY')
        if part.Is3D() or part.IsMeasured():
            reject('UNSUPPORTED_GEOMETRY', 'INVALID_TYPE')
        for i in range(part.GetPointCount()):
            count += 1
            if count > q['maxVertices']:
                fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED', 'geometry', phase=phase, ordinal=ordinal)
            if not all(math.isfinite(x) for x in part.GetPoint(i)[:2]):
                reject('INVALID_GEOMETRY', 'INVALID')
        for i in range(part.GetGeometryCount()):
            walk(part.GetGeometryRef(i))
    walk(g)
    if count == 0:
        reject('INVALID_GEOMETRY', 'INVALID')
    if valid and not g.IsValid():
        reject('INVALID_GEOMETRY', 'INVALID')
    return count


def qgeometry(g):
    result = QgsGeometry()
    result.fromWkb(bytes(g.ExportToWkb()))
    if result.isNull():
        fail('BACKEND_FAILED', 'READ_FAILED', 'geometry', phase='execute')
    return result


def transformed(g, q):
    geom = qgeometry(g)
    if q['operation'] == 'measure':
        return g.Clone()
    if q['operation'] == 'simplify':
        result = QgsTopologyPreservingSimplifier(q['tolerance']).simplify(geom) if q['preserveTopology'] else geom.simplify(q['tolerance'])
    else:
        result = geom.makeValid(Qgis.MakeValidMethod.Linework, False)
    if result.isNull() or result.isEmpty() or result.lastError():
        fail('BACKEND_FAILED', 'FAILED', 'geometry', phase='execute')
    out = ogr.CreateGeometryFromWkb(bytes(result.asWkb()))
    if out is None or out.GetGeometryType() not in GEOMS:
        fail('UNSUPPORTED_GEOMETRY', 'INVALID_TYPE', 'geometry', phase='execute')
    return out


def normalize(g, target):
    if g.GetGeometryType() == target:
        return g.Clone()
    if MULTI.get(g.GetGeometryType()) == target:
        multi = ogr.Geometry(target)
        multi.AddGeometry(g)
        return multi
    fail('UNSUPPORTED_GEOMETRY', 'TYPE_MISMATCH', 'geometry', phase='execute')


def measures(g, requested, native=False):
    qg = qgeometry(g) if native else None
    result = {}
    for kind in requested:
        if kind == 'area':
            result['area_m2'] = qg.area() if native else g.GetArea()
        elif g.GetGeometryType() in POLYGONS:
            result['perimeter_m'] = qg.length() if native else g.Boundary().Length()
        else:
            result['length_m'] = qg.length() if native else g.Length()
    if any(not math.isfinite(v) or v < 0 for v in result.values()):
        fail('QC_FAILED', 'MISMATCH', phase='execute')
    return result


def parts(g):
    return [g.GetGeometryRef(i) for i in range(g.GetGeometryCount())] if g.GetGeometryType() in set(MULTI.values()) else [g]


def topology(g):
    return [p.GetGeometryCount() if p.GetGeometryType() == ogr.wkbPolygon else 0 for p in parts(g)]


def deviation_qc(a, b, tolerance):
    # Polygon boundaries, including holes, are compared rather than filled interiors.
    aa = a.Boundary() if a.GetGeometryType() in POLYGONS else a
    bb = b.Boundary() if b.GetGeometryType() in POLYGONS else b
    for source, target in ((aa, bb), (bb, aa)):
        band = target.Buffer(tolerance, 32)
        if band is None or band.IsEmpty() or not source.Difference(band).IsEmpty():
            fail('QC_FAILED', 'MISMATCH', phase='execute')


def operation_qc(a, b, q):
    op = q['operation']
    if op == 'measure':
        if bytes(a.ExportToWkb()) != bytes(b.ExportToWkb()):
            fail('QC_FAILED', 'MISMATCH', phase='execute')
    elif op == 'simplify':
        if a.GetGeometryType() != b.GetGeometryType():
            fail('QC_FAILED', 'MISMATCH', phase='execute')
        deviation_qc(a, b, q['tolerance'])
        oracle = a.SimplifyPreserveTopology(q['tolerance']) if q['preserveTopology'] else a.Simplify(q['tolerance'])
        if oracle is not None:
            oracle = normalize(oracle, b.GetGeometryType())
        if oracle is None or not oracle.Equals(b):
            fail('QC_FAILED', 'MISMATCH', phase='execute')
        if q['preserveTopology'] and topology(a) != topology(b):
            fail('QC_FAILED', 'MISMATCH', phase='execute')
    else:
        oracle = a.MakeValid(['METHOD=LINEWORK'])
        if oracle is None or oracle.GetGeometryType() not in GEOMS:
            fail('QC_FAILED', 'MISMATCH', phase='execute')
        oracle = normalize(oracle, b.GetGeometryType())
        if not oracle.Equals(b):
            fail('QC_FAILED', 'MISMATCH', phase='execute')
        if a.IsValid() and not normalize(a, b.GetGeometryType()).Equals(b):
            fail('QC_FAILED', 'MISMATCH', phase='execute')


def buffer(q):
    source, layer, fields, count, source_type = open_layer(q, q['input'], source=True)
    srs = layer.GetSpatialRef()
    radius, segments = q['distance_m'], q['segments']
    dissolved = q['dissolve']
    if dissolved:
        fields = []
    features = []
    total = 0
    for i, feature in enumerate(layer, 1):
        total += inspect_geometry(feature.GetGeometryRef(), source_type, q, i, source=True)
        if total > q['maxTotalVertices'] or i > count:
            fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED', 'geometry')
        features.append(feature)
    if len(features) != count:
        fail('QC_FAILED', 'MISMATCH', phase='execute')

    def buffers(native):
        records = []
        total = 0
        for i, feature in enumerate(features, 1):
            geom = feature.GetGeometryRef()
            if native:
                buffered = qgeometry(geom).buffer(radius, segments)
                if buffered.isNull() or buffered.lastError():
                    fail('BACKEND_FAILED', 'FAILED', 'geometry', phase='execute')
                result = ogr.CreateGeometryFromWkb(bytes(buffered.asWkb()))
            else:
                result = geom.Buffer(radius, segments)
            result = normalize(result, ogr.wkbMultiPolygon)
            total += inspect_geometry(result, ogr.wkbMultiPolygon, q, i)
            if total > q['maxTotalVertices']:
                fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED', phase='execute')
            records.append((feature, result))
        if not dissolved:
            return records
        if native:
            combined = QgsGeometry.unaryUnion([qgeometry(g) for _, g in records])
            if combined.isNull() or combined.lastError():
                fail('BACKEND_FAILED', 'FAILED', 'geometry', phase='execute')
            union = ogr.CreateGeometryFromWkb(bytes(combined.asWkb()))
        else:
            collection = ogr.Geometry(ogr.wkbMultiPolygon)
            for _, geom in records:
                for i in range(geom.GetGeometryCount()):
                    collection.AddGeometry(geom.GetGeometryRef(i))
            union = collection.UnionCascaded()
        result = normalize(union, ogr.wkbMultiPolygon)
        if inspect_geometry(result, ogr.wkbMultiPolygon, q, 1) > q['maxTotalVertices']:
            fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED', phase='execute')
        return [(None, result)]

    if q['mode'] == 'process':
        if os.path.lexists(q['output']):
            fail('EXPORT_FAILED', 'CONFLICT', 'output', phase='export')
        records = buffers(True)
        with ogr.GetDriverByName('GPKG').CreateDataSource(q['output']) as output:
            dest = output.CreateLayer(q['layer'], srs, ogr.wkbMultiPolygon, options=[
                'FID=' + layer.GetFIDColumn(), 'GEOMETRY_NAME=' + layer.GetGeometryColumn(), 'SPATIAL_INDEX=NO'])
            for field in fields:
                if dest.CreateField(field) != 0:
                    fail('EXPORT_FAILED', 'WRITE_FAILED', 'attribute', phase='export')
            for feature, geom in records:
                new = ogr.Feature(dest.GetLayerDefn())
                if feature is not None:
                    new.SetFrom(feature)
                    new.SetFID(feature.GetFID())
                new.SetGeometry(geom)
                if dest.CreateFeature(new) != 0:
                    fail('EXPORT_FAILED', 'WRITE_FAILED', 'output', phase='export')
            dest = None
        del records

    if Path(q['output']).stat().st_size > q['outputLimit']:
        fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED', phase='execute')
    read, result, result_fields, result_count, _ = open_layer(q, q['output'])
    expected_count = 1 if dissolved else count
    if (read.GetLayerCount() != 1 or result_count != expected_count
            or result.GetGeomType() != ogr.wkbMultiPolygon or not srs.IsSame(result.GetSpatialRef())
            or field_schema(result_fields) != field_schema(fields)):
        fail('QC_FAILED', 'MISMATCH', phase='execute')
    area = 0.0
    output_vertices = 0
    for i, (feature, expected) in enumerate(buffers(False), 1):
        actual = result.GetNextFeature() if feature is None else result.GetFeature(feature.GetFID())
        if actual is None or (feature is not None and actual.items() != feature.items()):
            fail('QC_FAILED', 'MISMATCH', phase='execute')
        geom = actual.GetGeometryRef()
        output_vertices += inspect_geometry(geom, ogr.wkbMultiPolygon, q, i)
        if output_vertices > q['maxTotalVertices']:
            fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED', phase='execute')
        measured = geom.GetArea()
        difference = geom.SymDifference(expected).GetArea()
        if not math.isfinite(measured) or measured <= 0 or not math.isfinite(difference) or difference > measured * 1e-8:
            fail('QC_FAILED', 'MISMATCH', phase='execute')
        area += measured
    before, after = layer.GetExtent(), result.GetExtent()
    expansion = [before[0]-after[0], after[1]-before[1], before[2]-after[2], after[3]-before[3]]
    tolerance = radius * (1 - math.cos(math.pi / (4 * segments))) + max(map(abs, after)) * 1e-14
    if not math.isfinite(area) or any(abs(delta - radius) > tolerance for delta in expansion):
        fail('QC_FAILED', 'MISMATCH', phase='execute')
    output_crs = result.GetSpatialRef()
    authority, code = output_crs.GetAuthorityName(None), output_crs.GetAuthorityCode(None)
    return {'success': True, 'tool': 'vector.buffer',
            'input': {'count': count, 'crs': srs.ExportToWkt(), 'extent': before},
            'output': {'layer': result.GetName(), 'count': result_count,
                       'crs': output_crs.ExportToWkt(), 'extent': after,
                       **({'crsAuthority': f'{authority}:{code}'} if authority and code else {})},
            'engine': {**engine(), 'algorithm': 'QgsGeometry.buffer and unaryUnion; OGR Buffer and UnionCascaded readback'},
            'report': {'areaM2': area, 'extentExpansionM': expansion, 'segments': segments, 'dissolved': dissolved},
            'qc': {'readbackPassed': True, 'fieldSchemaMatches': True, 'featureCountMatches': True,
                   'attributesPreserved': not dissolved, 'validGeometry': True, 'operationPassed': True}}


def process(q):
    source, layer, fields, count, resolved_type = open_layer(q, q['input'], source=True)
    source_type = layer.GetGeomType()
    target_type = MULTI.get(resolved_type, resolved_type) if q['operation'] == 'repair' and q['onTypeChange'] == 'preserve_multi' else resolved_type
    output = None
    rows = []
    totals = {}
    total_vertices = output_vertices = 0
    records = []
    for ordinal, f in enumerate(layer, 1):
        if not 0 <= f.GetFID() <= 9007199254740991:
            fail('INVALID_INPUT', 'INVALID', 'lineage', ordinal=ordinal)
        g = f.GetGeometryRef()
        expected = g.GetGeometryType() if source_type == ogr.wkbUnknown and g is not None else source_type
        before_vertices = inspect_geometry(g, expected, q, ordinal, q['operation'] != 'repair', source=True)
        total_vertices += before_vertices
        if ordinal > count or total_vertices > q['maxTotalVertices']:
            fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED', 'geometry')
        b = transformed(g, q) if q['mode'] == 'process' else None
        if b is not None:
            b = normalize(b, target_type)
            after_vertices = inspect_geometry(b, target_type, q, ordinal)
            output_vertices += after_vertices
            if output_vertices > q['maxTotalVertices']:
                fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED', phase='execute')
            if q['operation'] == 'simplify' and after_vertices > before_vertices:
                fail('QC_FAILED', 'MISMATCH', phase='execute')
        records.append((f.Clone(), b, before_vertices))
    if len(records) != count or len({f.GetFID() for f, _, _ in records}) != count:
        fail('QC_FAILED', 'MISMATCH', phase='execute')
    extra = list(measures(records[0][0].GetGeometryRef(), q['measures'])) if q['operation'] == 'measure' else []
    if any(name.lower() in {f.GetName().lower() for f in fields} for name in extra):
        fail('FIELD_CONFLICT', 'CONFLICT', 'attribute')
    if len(fields) + len(extra) > q['maxFields']:
        fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED', 'attribute')
    if q['mode'] == 'process':
        if os.path.lexists(q['output']):
            fail('EXPORT_FAILED', 'CONFLICT', 'output', phase='export')
        output = ogr.GetDriverByName('GPKG').CreateDataSource(q['output'])
        if os.stat(q['output']).st_size > q['outputLimit']:
            output = None
            fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED', phase='execute')
        dest = output.CreateLayer(q['layer'], layer.GetSpatialRef(), target_type, options=['FID=' + layer.GetFIDColumn(), 'GEOMETRY_NAME=' + layer.GetGeometryColumn(), 'SPATIAL_INDEX=NO'])
        for field in fields:
            if dest.CreateField(field) != 0:
                fail('EXPORT_FAILED', 'WRITE_FAILED', 'attribute', phase='export')
        for name in extra:
            if dest.CreateField(ogr.FieldDefn(name, ogr.OFTReal)) != 0:
                fail('EXPORT_FAILED', 'WRITE_FAILED', 'attribute', phase='export')
        try:
            for f, b, _ in records:
                new = ogr.Feature(dest.GetLayerDefn())
                new.SetFrom(f)
                new.SetFID(f.GetFID())
                new.SetGeometry(b)
                if extra:
                    for key, value in measures(f.GetGeometryRef(), q['measures'], True).items():
                        new.SetField(key, value)
                if dest.CreateFeature(new) != 0:
                    fail('EXPORT_FAILED', 'WRITE_FAILED', 'output', phase='export')
            new = None
        finally:
            dest, output = None, None
    if Path(q['output']).stat().st_size > q['outputLimit']:
        fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED', phase='execute')
    read, result, result_fields, result_count, _ = open_layer(q, q['output'])
    if read.GetLayerCount() != 1 or result_count != count or result.GetGeomType() != target_type or not layer.GetSpatialRef().IsSame(result.GetSpatialRef()):
        fail('QC_FAILED', 'MISMATCH', phase='execute')
    if field_schema(result_fields[:len(fields)]) != field_schema(fields) or [f.GetName() for f in result_fields[len(fields):]] != extra:
        fail('QC_FAILED', 'MISMATCH', phase='execute')
    before_valid = repaired = changed = output_vertices = 0
    report_rows = q['operation'] != 'measure' or q['includePerFeature']
    result.ResetReading()
    for ordinal, (f, _, before_vertices) in enumerate(records, 1):
        other = result.GetNextFeature()
        if other is None or other.GetFID() != f.GetFID() or any(f.IsFieldSet(i) != other.IsFieldSet(i) or f.IsFieldNull(i) != other.IsFieldNull(i) or f.GetField(i) != other.GetField(i) for i in range(len(fields))):
            fail('QC_FAILED', 'MISMATCH', phase='execute')
        a, b = f.GetGeometryRef(), other.GetGeometryRef()
        after_vertices = inspect_geometry(b, target_type, q, ordinal)
        output_vertices += after_vertices
        if output_vertices > q['maxTotalVertices']:
            fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED', phase='execute')
        if q['operation'] == 'simplify' and after_vertices > before_vertices:
            fail('QC_FAILED', 'MISMATCH', phase='execute')
        operation_qc(a, b, q)
        isvalid = bool(a.IsValid())
        before_valid += isvalid
        repaired += not isvalid
        modified = bytes(a.ExportToWkb()) != bytes(b.ExportToWkb())
        changed += modified
        row = {'fid': f.GetFID(), 'beforeType': ogr.GeometryTypeToName(a.GetGeometryType()), 'afterType': ogr.GeometryTypeToName(target_type), 'beforeValid': isvalid, 'afterValid': True, 'beforeVertices': before_vertices, 'afterVertices': after_vertices, 'empty': False, 'changed': modified}
        if q['operation'] == 'measure':
            expected = measures(a, q['measures'])
            for key, value in expected.items():
                actual = other.GetField(key)
                # QGIS and OGR accumulate polygon area differently at large projected offsets.
                abs_tol = 1e-6 if key == 'area_m2' else 1e-9
                if type(actual) not in (int, float) or not math.isfinite(actual) or not math.isclose(actual, value, rel_tol=1e-12, abs_tol=abs_tol):
                    fail('QC_FAILED', 'MISMATCH', phase='execute')
                totals[key] = totals.get(key, 0.0) + actual
            row.update(expected)
        if report_rows and len(rows) < RECEIPT_ROWS:
            rows.append(row)
    if result.GetNextFeature() is not None or any(not math.isfinite(v) for v in totals.values()):
        fail('QC_FAILED', 'MISMATCH', phase='execute')
    srs = layer.GetSpatialRef()
    return {'success': True, 'tool': 'vector.geometry.' + q['operation'],
            'input': {'layer': q['layer'], 'count': count, 'crs': srs.ExportToWkt(), 'axisOrder': 'stored XY, no transformation', 'dimension': 'XY', 'geometryType': ogr.GeometryTypeToName(source_type), 'coordinateUnit': srs.GetLinearUnitsName() if srs.IsProjected() else srs.GetAngularUnitsName()},
            'output': {'layer': q['layer'], 'count': count, 'geometryType': ogr.GeometryTypeToName(target_type)},
            'engine': engine(), 'report': {'total': count, 'returned': len(rows), 'truncated': report_rows and len(rows) < count, 'skipped': 0, 'repaired': repaired, 'changed': changed, 'validBefore': before_valid, 'validAfter': count, 'totals': totals, 'units': {k: 'square metre' if k == 'area_m2' else 'metre' for k in totals}, 'perFeature': rows, 'certifiedDeviationUpperBoundMetres': q['tolerance'] if q['operation'] == 'simplify' else None, 'deviationCheck': 'Bidirectional OGR boundary/line difference against inscribed 32-segment tolerance buffers; conservative full-segment containment' if q['operation'] == 'simplify' else None},
            'qc': {'readbackPassed': True, 'fieldSchemaMatches': True, 'featureCountMatches': True, 'attributesPreserved': True, 'validGeometry': True, 'operationPassed': True, 'checks': ['Fresh read-only OGR reopen; full FID/schema/null/attribute/CRS/type/validity checks', 'Independent OGR operation oracle; measure exact WKB; simplify boundary tolerance containment; MakeValid type and equality']}}


def main():
    q = json.load(sys.stdin, parse_constant=lambda _: fail('INVALID_INPUT', 'INVALID'))
    validate(q)
    os.umask(0o077)
    # GDAL must create its bounded SQLite scaffold before its inode can be receipted.
    file_ceiling = max(1048576, q['outputLimit'])
    resource.setrlimit(resource.RLIMIT_FSIZE, (file_ceiling, file_ceiling))
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = q['maxMemoryBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
    cpu = max(1, math.ceil(q['timeoutMs'] / 1000))
    resource.setrlimit(resource.RLIMIT_CPU, (cpu, cpu + 1))
    if Qgis.QGIS_VERSION != '3.44.12-Solothurn' or gdal.VersionInfo('RELEASE_NAME') != '3.11.5' or engine()['geos'] != '3.14.1' or Qgis.geosVersionInt() != 31401:
        fail('BACKEND_UNAVAILABLE', 'UNSUPPORTED')
    print(json.dumps(buffer(q) if q['operation'] == 'buffer' else process(q), allow_nan=False))


if __name__ == '__main__':
    try:
        main()
    except Refusal as error:
        print(json.dumps({'error': error.diagnostic}))
        sys.exit(1)
    except json.JSONDecodeError:
        print(json.dumps({'error': {'code': 'SCHEMA_INVALID', 'phase': 'input', 'reason': 'INVALID'}}))
        sys.exit(1)
    except MemoryError:
        print(json.dumps({'error': {'code': 'RESOURCE_LIMIT', 'phase': 'execute', 'reason': 'LIMIT_EXCEEDED'}}))
        sys.exit(1)
    except Exception:
        print(json.dumps({'error': {'code': 'BACKEND_FAILED', 'phase': 'execute', 'reason': 'FAILED'}}))
        sys.exit(1)

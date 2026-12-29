"""Fixed QGIS Processing overlays; OGR independently checks every source group."""
import hashlib
import json
import math
import os
from pathlib import Path
import re
import sys
from osgeo import gdal, ogr, osr

gdal.UseExceptions()
ogr.UseExceptions()
osr.UseExceptions()
gdal.PushErrorHandler('CPLQuietErrorHandler')
osr.SetPROJEnableNetwork(False)
gdal.SetConfigOption('OGR_SQLITE_LOAD_EXTENSIONS', '')
gdal.SetConfigOption('GDAL_PAM_ENABLED', 'NO')
gdal.SetConfigOption('OGR_SQLITE_JOURNAL', 'OFF')
gdal.SetConfigOption('OGR_SQLITE_SYNCHRONOUS', 'OFF')
POLYGONS = (ogr.wkbPolygon, ogr.wkbMultiPolygon)
LINEAGE = ('source_a_fid', 'source_a_row', 'source_b_fid', 'source_b_row')
MAX_FIELD_NAME_BYTES = 63
TEXT_CONTROLS = re.compile(r'[\x00-\x1f\x7f-\x9f]')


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


def simple(value):
    return isinstance(value, str) and re.fullmatch('[A-Za-z][A-Za-z0-9_]{0,62}', value)


def versions():
    from qgis.core import Qgis
    return dict(qgisVersion=Qgis.QGIS_VERSION, gdalVersion=gdal.VersionInfo('RELEASE_NAME'),
                geosVersion='.'.join(str(x) for x in (ogr.GetGEOSVersionMajor(), ogr.GetGEOSVersionMinor(), ogr.GetGEOSVersionMicro())),
                qgisGeosVersion=Qgis.geosVersion(), pythonVersion=sys.version.split()[0],
                helperSha256=hashlib.sha256(Path(__file__).read_bytes()).hexdigest(), networkEnabled=False)


def check_geometry(g, ordinal, *, phase='preflight'):
    def reject(code, reason):
        fail(code, reason, 'geometry', phase=phase, ordinal=ordinal)

    if g is None:
        reject('INVALID_GEOMETRY', 'NULL_GEOMETRY')
    if g.IsEmpty():
        reject('INVALID_GEOMETRY', 'EMPTY_GEOMETRY')
    kind = g.GetGeometryType()
    flat = ogr.GT_Flatten(kind)
    if flat == ogr.wkbGeometryCollection:
        reject('HETEROGENEOUS_GEOMETRY', 'GEOMETRY_COLLECTION')
    if flat in (ogr.wkbPoint, ogr.wkbMultiPoint, ogr.wkbLineString, ogr.wkbMultiLineString):
        reject('HETEROGENEOUS_GEOMETRY', 'MIXED_FAMILIES')
    if kind not in POLYGONS or g.Is3D() or g.IsMeasured():
        reject('UNSUPPORTED_GEOMETRY', 'INVALID_TYPE')

    def check_finite(part):
        for i in range(part.GetPointCount()):
            if not all(math.isfinite(x) for x in part.GetPoint(i)[:2]):
                reject('INVALID_GEOMETRY', 'INVALID')
        for i in range(part.GetGeometryCount()):
            check_finite(part.GetGeometryRef(i))

    check_finite(g)
    if not g.IsValid():
        reject('INVALID_GEOMETRY', 'INVALID')


def validate_crs(srs):
    """Require a canonical two-axis EPSG definition with metre or degree units."""
    code = srs.GetAuthorityCode(None) if srs is not None else None
    if not code or srs.GetName() in ('Undefined geographic SRS', 'Undefined Cartesian SRS'):
        fail('CRS_MISSING', 'MISSING', 'crs')
    if srs.GetAuthorityName(None) != 'EPSG' or not re.fullmatch('[0-9]+', code):
        fail('UNSUPPORTED_CRS', 'UNSUPPORTED', 'crs')
    expected = osr.SpatialReference()
    try:
        epsg = int(code)
        status = expected.ImportFromEPSG(epsg)
    except (RuntimeError, ValueError, OverflowError):
        fail('UNSUPPORTED_CRS', 'INVALID', 'crs')
    if status != ogr.OGRERR_NONE:
        fail('UNSUPPORTED_CRS', 'INVALID', 'crs')
    expected.SetAxisMappingStrategy(srs.GetAxisMappingStrategy())
    if not srs.IsSame(expected):
        fail('CRS_MISMATCH', 'MISMATCH', 'crs')
    geographic = srs.IsGeographic() and math.isclose(srs.GetAngularUnits(), math.pi / 180, rel_tol=1e-12)
    metric = srs.IsProjected() and srs.GetLinearUnits() == 1.0
    if srs.IsCompound() or srs.GetAxesCount() != 2 or not (geographic or metric):
        code = 'CRS_GEOGRAPHIC_UNSUPPORTED' if srs.IsGeographic() else 'UNSUPPORTED_CRS'
        fail(code, 'UNSUPPORTED', 'crs')
    return epsg, geographic


def load(q, path, layer_name):
    if not simple(layer_name):
        fail('INVALID_LAYER', 'INVALID', 'layer')
    try:
        ds = gdal.OpenEx(path, gdal.OF_VECTOR | gdal.OF_READONLY, allowed_drivers=['GPKG'])
    except RuntimeError:
        fail('INVALID_LAYER', 'READ_FAILED', 'layer')
    if ds is None:
        fail('INVALID_LAYER', 'READ_FAILED', 'layer')
    layer = ds.GetLayerByName(layer_name)
    if layer is None:
        fail('INVALID_LAYER', 'MISSING', 'layer')
    srs = layer.GetSpatialRef()
    epsg, geographic = validate_crs(srs)
    kind = layer.GetGeomType()
    if ogr.GT_Flatten(kind) == ogr.wkbGeometryCollection:
        fail('HETEROGENEOUS_GEOMETRY', 'GEOMETRY_COLLECTION', 'geometry')
    if kind not in POLYGONS:
        fail('UNSUPPORTED_GEOMETRY', 'INVALID_TYPE', 'geometry')
    definition = layer.GetLayerDefn()
    if definition.GetFieldCount() > q['maxFields']:
        fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED')
    fields = []
    for i in range(definition.GetFieldCount()):
        field = definition.GetFieldDefn(i)
        key = field.GetName()
        if not key.isidentifier() or not key[0].isalpha() or len(key.encode('utf-8')) > MAX_FIELD_NAME_BYTES:
            fail('SCHEMA_INVALID', 'INVALID', 'attribute')
        if field.GetType() not in (ogr.OFTString, ogr.OFTInteger, ogr.OFTInteger64, ogr.OFTReal):
            fail('SCHEMA_INVALID', 'INVALID_TYPE', 'attribute')
        fields.append((key, field.GetType(), field.GetSubType(), field.GetWidth(), field.GetPrecision()))
    if len({f[0].casefold() for f in fields}) != len(fields):
        fail('FIELD_CONFLICT', 'DUPLICATE', 'attribute')
    count = layer.GetFeatureCount()
    if count < 0:
        fail('INVALID_LAYER', 'READ_FAILED', 'layer')
    if count > q['maxFeatures']:
        fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED')
    records = []
    for ordinal, feature in enumerate(layer, 1):
        if ordinal > q['maxFeatures']:
            fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED')
        g = feature.GetGeometryRef()
        check_geometry(g, ordinal)
        values = [feature.GetField(i) for i in range(len(fields))]
        if any(isinstance(v, float) and not math.isfinite(v) or isinstance(v, str) and len(v.encode()) > 65536 for v in values):
            fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED')
        if any(isinstance(v, str) and TEXT_CONTROLS.search(v) for v in values):
            fail('SCHEMA_MISMATCH', 'RULE_VIOLATION', 'attribute', ordinal=ordinal)
        records.append(dict(fid=str(feature.GetFID()), row=ordinal, geometry=g.Clone(), values=values))
    if len(records) != count:
        fail('INVALID_LAYER', 'MISMATCH', 'layer')
    return dict(fields=fields, records=records, srs=srs.Clone(), epsg=epsg, geographic=geographic,
                fact=dict(crs='EPSG:' + str(epsg), geometryType=ogr.GeometryTypeToName(layer.GetGeomType()), count=count,
                          axisOrder='traditional_xy', coordinateUnit=srs.GetAngularUnitsName() if geographic else srs.GetLinearUnitsName()))


def field_plan(a, b, operation, limit):
    both = operation in ('intersection', 'union')
    result = list(a['fields']) + [('source_a_fid', ogr.OFTString, 0, 0, 0), ('source_a_row', ogr.OFTInteger64, 0, 0, 0)]
    if both:
        result += [('overlay_' + f[0], *f[1:]) for f in b['fields']] + [('source_b_fid', ogr.OFTString, 0, 0, 0), ('source_b_row', ogr.OFTInteger64, 0, 0, 0)]
    names = [f[0].casefold() for f in result]
    if any(n in ('fid', 'geom') or n in LINEAGE and names.count(n) > 1 for n in names[:len(a['fields'])]):
        fail('FIELD_CONFLICT', 'RESERVED', 'attribute')
    if len(names) != len(set(names)):
        fail('FIELD_CONFLICT', 'CONFLICT', 'attribute')
    if any(len(f[0].encode('utf-8')) > MAX_FIELD_NAME_BYTES for f in result):
        fail('SCHEMA_INVALID', 'LIMIT_EXCEEDED', 'output')
    if len(result) > limit:
        fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED')
    return result


def memory_layer(data, side):
    from qgis.core import QgsVectorLayer, QgsField, QgsFeature, QgsGeometry
    from qgis.PyQt.QtCore import QVariant
    layer = QgsVectorLayer('MultiPolygon?crs=EPSG:' + str(data['epsg']), side, 'memory')
    if not layer.crs().isValid():
        fail('UNSUPPORTED_CRS', 'UNAVAILABLE', 'crs')
    provider = layer.dataProvider()
    fields = []
    for key, kind, subtype, width, precision in data['fields']:
        fields.append(QgsField(('overlay_' if side == 'b' else '') + key,
                              {ogr.OFTString: QVariant.String, ogr.OFTInteger: QVariant.Int, ogr.OFTInteger64: QVariant.LongLong, ogr.OFTReal: QVariant.Double}[kind], len=width, prec=precision))
    fields += [QgsField('source_' + side + '_fid', QVariant.String), QgsField('source_' + side + '_row', QVariant.LongLong)]
    if not provider.addAttributes(fields):
        fail('BACKEND_UNAVAILABLE', 'UNAVAILABLE', phase='execute')
    layer.updateFields()
    for r in data['records']:
        f = QgsFeature(layer.fields())
        geom = QgsGeometry()
        geom.fromWkb(bytes(r['geometry'].ExportToWkb()))
        geom.convertToMultiType()
        f.setGeometry(geom)
        f.setAttributes(r['values'] + [r['fid'], r['row']])
        if not provider.addFeatures([f])[0]:
            fail('BACKEND_UNAVAILABLE', 'UNAVAILABLE', phase='execute')
    layer.updateExtents()
    return layer


def produce(q, a, b, fields):
    from qgis.core import QgsApplication, QgsProcessingContext, QgsProcessingFeedback, QgsProcessingUtils, QgsVariantUtils
    from qgis.analysis import QgsNativeAlgorithms
    app = QgsApplication([], False, str(Path('/tmp/profile')), 'qgis_process')
    QgsApplication.setPrefixPath(q['qgisPrefix'], True)
    app.initQgis()
    app.processingRegistry().addProvider(QgsNativeAlgorithms())
    algorithm_id = 'native:' + ('difference' if q['operation'] == 'erase' else q['operation'])
    alg = app.processingRegistry().algorithmById(algorithm_id)
    if alg is None:
        fail('BACKEND_UNAVAILABLE', 'UNAVAILABLE')
    left, right = memory_layer(a, 'a'), memory_layer(b, 'b')
    context, feedback = QgsProcessingContext(), QgsProcessingFeedback()
    params = dict(INPUT=left, OVERLAY=right, OUTPUT='memory:')
    if q['operation'] in ('intersection', 'union'):
        params['OVERLAY_FIELDS_PREFIX'] = ''
    result, ok = alg.run(params, context, feedback)
    if not ok:
        fail('BACKEND_FAILED', 'FAILED', phase='execute')
    output = QgsProcessingUtils.mapLayerFromString(result['OUTPUT'], context)
    if output is None:
        fail('BACKEND_UNAVAILABLE', 'UNAVAILABLE', phase='execute')
    actual = [f.name() for f in output.fields()]
    if actual != [f[0] for f in fields]:
        fail('QC_FAILED', 'MISMATCH', phase='execute')
    if output.featureCount() > q['maxFeatures']:
        fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED', phase='execute')
    if os.path.lexists(q['output']):
        fail('EXPORT_FAILED', 'CONFLICT', 'output', phase='export')
    dest = ogr.GetDriverByName('GPKG').CreateDataSource(q['output'])


    layer = dest.CreateLayer('overlay', a['srs'], ogr.wkbMultiPolygon, options=['FID=fid', 'GEOMETRY_NAME=geom', 'SPATIAL_INDEX=NO'])
    for key, kind, subtype, width, precision in fields:
        field = ogr.FieldDefn(key, kind)
        field.SetSubType(subtype)
        field.SetWidth(width)
        field.SetPrecision(precision)
        if layer.CreateField(field) != 0:
            fail('QC_FAILED', 'MISMATCH', phase='execute')
    dest.StartTransaction()
    count = 0
    try:
        for f in output.getFeatures():
            count += 1
            if count > q['maxFeatures']:
                fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED', phase='execute')
            g = ogr.CreateGeometryFromWkb(bytes(f.geometry().asWkb()))
            check_geometry(g, count, phase='execute')
            target = ogr.Feature(layer.GetLayerDefn())
            target.SetGeometry(ogr.ForceToMultiPolygon(g))
            for i, v in enumerate(f.attributes()):
                if QgsVariantUtils.isNull(v):
                    target.SetFieldNull(i)
                else:
                    target.SetField(i, v)
            if layer.CreateFeature(target) != 0:
                fail('QC_FAILED', 'MISMATCH', phase='execute')
            if count % 32 == 0 and os.stat(q['output']).st_size > q['outputLimit']:
                fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED', phase='execute')
        dest.CommitTransaction()
    except BaseException:
        dest.RollbackTransaction()
        raise
    layer, dest = None, None
    if os.stat(q['output']).st_size > q['outputLimit']:
        fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED', phase='execute')
    # Process exit owns QGIS teardown; native provider and memory layers remain alive until then.
    return algorithm_id, count


def polygon_part(g):
    """Discard boundary-only intersections; this API produces polygonal area only."""
    result = ogr.Geometry(ogr.wkbMultiPolygon)
    def append(part):
        if part.GetGeometryType() == ogr.wkbPolygon:
            if not part.IsEmpty() and part.GetArea() > 0:
                result.AddGeometry(part)
        elif part.GetGeometryType() in (ogr.wkbMultiPolygon, ogr.wkbGeometryCollection):
            for i in range(part.GetGeometryCount()):
                append(part.GetGeometryRef(i))
    if g is None:
        fail('QC_FAILED', 'MISMATCH', phase='execute')
    append(g)
    return result


def oracle(q, a, b):
    expected = {}
    count = 0
    def budget():
        nonlocal count
        count += 1
        if count > q['maxComparisons']:
            fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED', phase='execute')
    def add(key, g):
        part = polygon_part(g)
        if not part.IsEmpty():
            expected[key] = part
    op = q['operation']
    for ar in a['records']:
        remainder = ar['geometry'].Clone()
        for br in b['records']:
            budget()
            if op in ('intersection', 'union'):
                add((ar['row'], br['row']), ar['geometry'].Intersection(br['geometry']))
            if op != 'intersection':
                remainder = remainder.Difference(br['geometry'])
        if op != 'intersection':
            add((ar['row'], None), remainder)
    if op == 'union':
        for br in b['records']:
            remainder = br['geometry'].Clone()
            for ar in a['records']:
                budget()
                remainder = remainder.Difference(ar['geometry'])
            add((None, br['row']), remainder)
    if len(expected) > q['maxFeatures']:
        fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED', phase='execute')
    return expected, count


def qc(q, a, b, fields, expected, comparisons):
    try:
        ds = gdal.OpenEx(q['output'], gdal.OF_VECTOR | gdal.OF_READONLY, allowed_drivers=['GPKG'])
    except RuntimeError:
        fail('QC_FAILED', 'READ_FAILED', phase='execute')
    if ds is None or ds.GetLayerCount() != 1:
        fail('QC_FAILED', 'MISMATCH', phase='execute')
    layer = ds.GetLayerByName('overlay')
    if layer is None or layer.GetGeomType() != ogr.wkbMultiPolygon or not layer.GetSpatialRef().IsSame(a['srs']):
        fail('QC_FAILED', 'MISMATCH', phase='execute')
    d = layer.GetLayerDefn()
    actual_fields = [(d.GetFieldDefn(i).GetName(), d.GetFieldDefn(i).GetType(), d.GetFieldDefn(i).GetSubType()) for i in range(d.GetFieldCount())]
    if actual_fields != [f[:3] for f in fields]:
        fail('QC_FAILED', 'MISMATCH', phase='execute')
    names = [f[0] for f in fields]
    both = q['operation'] in ('intersection', 'union')
    groups = {}
    count = 0
    for f in layer:
        count += 1
        if count > q['maxFeatures']:
            fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED', phase='execute')
        g = f.GetGeometryRef()
        check_geometry(g, count, phase='execute')
        values = [f.GetField(i) for i in range(len(fields))]
        row_a = values[names.index('source_a_row')]
        row_b = values[names.index('source_b_row')] if both else None
        key = (row_a, row_b)
        if key not in expected:
            fail('QC_FAILED', 'MISMATCH', phase='execute')
        wanted = []
        for side, row, data in (('a', row_a, a), ('b', row_b, b)):
            if side == 'b' and not both:
                continue
            if row is not None and (type(row) is not int or not 1 <= row <= len(data['records'])):
                fail('QC_FAILED', 'MISMATCH', phase='execute')
            r = data['records'][row - 1] if row is not None else None
            wanted += (r['values'] + [r['fid'], row]) if r else [None] * (len(data['fields']) + 2)
        if values != wanted:
            fail('QC_FAILED', 'MISMATCH', phase='execute')
        if key not in groups:
            groups[key] = g.Clone()
        else:
            overlap = polygon_part(groups[key].Intersection(g))
            if not overlap.IsEmpty():
                fail('QC_FAILED', 'MISMATCH', phase='execute')
            groups[key] = groups[key].Union(g)
    if set(groups) != set(expected):
        fail('QC_FAILED', 'MISMATCH', phase='execute')
    max_error = 0.0
    for key, wanted in expected.items():
        difference = groups[key].SymDifference(wanted)
        if difference is None:
            fail('QC_FAILED', 'MISMATCH', phase='execute')
        error = difference.GetArea()
        tolerance = q['qcAbsoluteAreaTolerance'] + q['qcRelativeAreaTolerance'] * wanted.GetArea()
        max_error = max(max_error, error)
        if error > tolerance:
            fail('QC_FAILED', 'MISMATCH', phase='execute')
    if count != layer.GetFeatureCount():
        fail('QC_FAILED', 'MISMATCH', phase='execute')
    return dict(readbackPassed=True, attributesPreserved=True, geometryValid=True, operationCheck=True,
                featureCount=count, emptyResult=count == 0, sourceGroups=len(groups), comparisons=comparisons,
                absoluteAreaTolerance=q['qcAbsoluteAreaTolerance'], relativeAreaTolerance=q['qcRelativeAreaTolerance'],
                maxSymmetricDifferenceArea=max_error, areaUnit='square degrees' if a['geographic'] else 'square metres')


def main(q):
    op = q.get('operation') if isinstance(q, dict) else None
    if op not in ('intersection', 'union', 'difference', 'erase') or q.get('mode') not in ('overlay', 'qc'):
        fail('INVALID_INPUT', 'INVALID', phase='input')
    engine = versions()
    if any(engine[k] != q[k] for k in ('qgisVersion', 'gdalVersion', 'geosVersion')) or not engine['qgisGeosVersion'].startswith(q['geosVersion']):
        fail('BACKEND_UNAVAILABLE', 'UNAVAILABLE')
    a, b = load(q, q['input'], q['layer']), load(q, q['overlay'], q['overlayLayer'])
    if a['epsg'] != b['epsg'] or not a['srs'].IsSame(b['srs']):
        fail('CRS_MISMATCH', 'MISMATCH', 'crs')
    if len(a['records']) * len(b['records']) * (2 if op == 'union' else 1) > q['maxComparisons']:
        fail('RESOURCE_LIMIT', 'LIMIT_EXCEEDED')
    fields = field_plan(a, b, op, q['maxFields'])
    expected, comparisons = oracle(q, a, b)
    algorithm = 'native:' + ('difference' if op == 'erase' else op)
    if q['mode'] == 'overlay':
        algorithm, count = produce(q, a, b, fields)
    checks = qc(q, a, b, fields, expected, comparisons)
    return dict(success=True, tool='vector.overlay.' + op, operation=op, inputA=a['fact'], inputB=b['fact'],
                output=dict(layer='overlay', crs=a['fact']['crs'], geometryTypes=['MultiPolygon'], count=checks['featureCount']),
                policy=dict(direction='A=input; B=overlay; difference/erase=A\\B', attributePolicy='A unchanged; B overlay_ prefix; collisions refused; absent side null',
                            fragments='per source pair plus side-only remainders; no dissolve across source identities',
                            lineage='FID strings and 1-based iteration rows bound to input hashes', dimensions='linear XY polygons only', precision='engine native; no snap grid'),
                engine=dict(engine, algorithmId=algorithm), qc=checks, scientificStatus='UNVERIFIED', businessStatus='UNVERIFIED',
                warnings=[a['fact']['crs'] + ' uses planar longitude/latitude topology; no ground area, length or accuracy claim.'] if a['geographic'] else [], cleanupWarnings=[])





if __name__ == '__main__':
    request = {}
    try:
        request = json.loads(sys.stdin.read(131073))
        response = main(request)
        status = 0
    except Refusal as error:
        response = {'error': error.diagnostic}
        status = 2
    except json.JSONDecodeError:
        response = {'error': {'code': 'INVALID_INPUT', 'phase': 'input', 'reason': 'INVALID'}}
        status = 2
    except Exception:
        response = {'error': {'code': 'BACKEND_FAILED', 'phase': 'execute', 'reason': 'FAILED'}}
        status = 2

    sys.stdout.write(json.dumps(response, allow_nan=False) + '\n')
    sys.stdout.flush()
    os._exit(status)

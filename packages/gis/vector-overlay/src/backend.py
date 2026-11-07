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
osr.SetPROJEnableNetwork(False)
gdal.SetConfigOption('OGR_SQLITE_LOAD_EXTENSIONS', '')
gdal.SetConfigOption('GDAL_PAM_ENABLED', 'NO')
gdal.SetConfigOption('OGR_SQLITE_JOURNAL', 'OFF')
gdal.SetConfigOption('OGR_SQLITE_SYNCHRONOUS', 'OFF')
POLYGONS = (ogr.wkbPolygon, ogr.wkbMultiPolygon)
LINEAGE = ('source_a_fid', 'source_a_row', 'source_b_fid', 'source_b_row')


class Refusal(Exception):
    def __init__(self, code, message):
        self.code, self.message = code, message
        super().__init__(message)


def fail(code, message):
    raise Refusal(code, message)


def simple(value):
    return isinstance(value, str) and re.fullmatch('[A-Za-z][A-Za-z0-9_]{0,62}', value)


def versions():
    from qgis.core import Qgis
    return dict(qgisVersion=Qgis.QGIS_VERSION, gdalVersion=gdal.VersionInfo('RELEASE_NAME'),
                geosVersion='.'.join(str(x) for x in (ogr.GetGEOSVersionMajor(), ogr.GetGEOSVersionMinor(), ogr.GetGEOSVersionMicro())),
                qgisGeosVersion=Qgis.geosVersion(), pythonVersion=sys.version.split()[0],
                helperSha256=hashlib.sha256(Path(__file__).read_bytes()).hexdigest(), networkEnabled=False)


def check_geometry(g, label):
    if g is None or g.IsEmpty() or g.GetGeometryType() not in POLYGONS or g.Is3D() or g.IsMeasured():
        fail('GEOMETRY', label + ': nonempty linear XY polygons required; Z/M/curves are refused')
    def finite(part):
        for i in range(part.GetPointCount()):
            if not all(math.isfinite(x) for x in part.GetPoint(i)[:2]):
                fail('GEOMETRY', label + ': nonfinite coordinates')
        for i in range(part.GetGeometryCount()):
            finite(part.GetGeometryRef(i))
    finite(g)
    if not g.IsValid():
        fail('GEOMETRY', label + ': invalid geometry; run an explicit geometry repair separately')


def load(q, path, layer_name):
    if not simple(layer_name):
        fail('LAYER', 'Explicit simple layer name required')
    try:
        ds = gdal.OpenEx(path, gdal.OF_VECTOR | gdal.OF_READONLY, allowed_drivers=['GPKG'])
    except RuntimeError:
        fail('FORMAT', 'Readable GeoPackage required')
    if ds is None:
        fail('FORMAT', 'Readable GeoPackage required')
    layer = ds.GetLayerByName(layer_name)
    if layer is None:
        fail('LAYER', 'Explicit source layer does not exist')
    srs = layer.GetSpatialRef()
    if srs is None or srs.GetAuthorityName(None) != 'EPSG' or srs.GetAuthorityCode(None) not in ('4326', '32654'):
        fail('CRS', 'Explicit EPSG:4326 or EPSG:32654 required; no reprojection')
    epsg = int(srs.GetAuthorityCode(None))
    expected = osr.SpatialReference()
    expected.ImportFromEPSG(epsg)
    expected.SetAxisMappingStrategy(srs.GetAxisMappingStrategy())
    if not srs.IsSame(expected):
        fail('CRS', 'CRS definition must match its declared EPSG identity')
    if layer.GetGeomType() not in POLYGONS:
        fail('GEOMETRY', 'Only linear 2D polygon layers are supported')
    definition = layer.GetLayerDefn()
    if definition.GetFieldCount() > q['maxFields']:
        fail('LIMIT', 'Field budget exceeded')
    fields = []
    for i in range(definition.GetFieldCount()):
        field = definition.GetFieldDefn(i)
        key = field.GetName()
        if not simple(key) or field.GetType() not in (ogr.OFTString, ogr.OFTInteger, ogr.OFTInteger64, ogr.OFTReal):
            fail('PARAMETER', 'Source fields require simple names and scalar string/integer/real types')
        fields.append((key, field.GetType(), field.GetSubType(), field.GetWidth(), field.GetPrecision()))
    if len(set(f[0].lower() for f in fields)) != len(fields):
        fail('PARAMETER', 'Case-insensitive field collision')
    count = layer.GetFeatureCount()
    if not 0 <= count <= q['maxFeatures']:
        fail('LIMIT', 'Input feature budget exceeded')
    records = []
    for ordinal, feature in enumerate(layer, 1):
        if ordinal > q['maxFeatures']:
            fail('LIMIT', 'Input feature budget exceeded')
        g = feature.GetGeometryRef()
        check_geometry(g, 'Source feature ' + str(ordinal))
        values = [feature.GetField(i) for i in range(len(fields))]
        if any(isinstance(v, float) and not math.isfinite(v) or isinstance(v, str) and len(v.encode()) > 65536 for v in values):
            fail('LIMIT', 'Attribute values must be finite and at most 65536 UTF-8 bytes')
        records.append(dict(fid=str(feature.GetFID()), row=ordinal, geometry=g.Clone(), values=values))
    if len(records) != count:
        fail('INPUT_CHANGED', 'Input feature count changed')
    return dict(fields=fields, records=records, srs=srs.Clone(), epsg=epsg,
                fact=dict(crs='EPSG:' + str(epsg), geometryType=ogr.GeometryTypeToName(layer.GetGeomType()), count=count,
                          axisOrder='traditional_xy', coordinateUnit=srs.GetAngularUnitsName() if epsg == 4326 else srs.GetLinearUnitsName()))


def field_plan(a, b, operation, limit):
    both = operation in ('intersection', 'union')
    result = list(a['fields']) + [('source_a_fid', ogr.OFTString, 0, 0, 0), ('source_a_row', ogr.OFTInteger64, 0, 0, 0)]
    if both:
        result += [('overlay_' + f[0], *f[1:]) for f in b['fields']] + [('source_b_fid', ogr.OFTString, 0, 0, 0), ('source_b_row', ogr.OFTInteger64, 0, 0, 0)]
    names = [f[0].lower() for f in result]
    if len(names) != len(set(names)) or any(n in ('fid', 'geom') or len(n) > 63 for n in names):
        fail('PARAMETER', 'Attribute prefix or reserved lineage collision; rename fields explicitly before overlay')
    if len(result) > limit:
        fail('LIMIT', 'Combined output field budget exceeded')
    return result


def memory_layer(data, side):
    from qgis.core import QgsVectorLayer, QgsField, QgsFeature, QgsGeometry
    from qgis.PyQt.QtCore import QVariant
    layer = QgsVectorLayer('MultiPolygon?crs=EPSG:' + str(data['epsg']), side, 'memory')
    provider = layer.dataProvider()
    fields = []
    for key, kind, subtype, width, precision in data['fields']:
        fields.append(QgsField(('overlay_' if side == 'b' else '') + key,
                              {ogr.OFTString: QVariant.String, ogr.OFTInteger: QVariant.Int, ogr.OFTInteger64: QVariant.LongLong, ogr.OFTReal: QVariant.Double}[kind], len=width, prec=precision))
    fields += [QgsField('source_' + side + '_fid', QVariant.String), QgsField('source_' + side + '_row', QVariant.LongLong)]
    if not provider.addAttributes(fields):
        fail('NOT_READY', 'QGIS memory schema creation failed')
    layer.updateFields()
    for r in data['records']:
        f = QgsFeature(layer.fields())
        geom = QgsGeometry()
        geom.fromWkb(bytes(r['geometry'].ExportToWkb()))
        geom.convertToMultiType()
        f.setGeometry(geom)
        f.setAttributes(r['values'] + [r['fid'], r['row']])
        if not provider.addFeatures([f])[0]:
            fail('NOT_READY', 'QGIS source creation failed')
    layer.updateExtents()
    return layer


def produce(q, a, b, fields):
    from qgis.core import QgsApplication, QgsProcessingContext, QgsProcessingFeedback, QgsProcessingUtils, QgsVariantUtils
    from qgis.analysis import QgsNativeAlgorithms
    app = QgsApplication([], False, str(Path(q['output']).parent / 'profile'), 'qgis_process')
    QgsApplication.setPrefixPath(q['qgisPrefix'], True)
    app.initQgis()
    app.processingRegistry().addProvider(QgsNativeAlgorithms())
    algorithm_id = 'native:' + ('difference' if q['operation'] == 'erase' else q['operation'])
    alg = app.processingRegistry().algorithmById(algorithm_id)
    if alg is None:
        fail('NOT_READY', 'Approved native Processing algorithm unavailable')
    left, right = memory_layer(a, 'a'), memory_layer(b, 'b')
    context, feedback = QgsProcessingContext(), QgsProcessingFeedback()
    params = dict(INPUT=left, OVERLAY=right, OUTPUT='memory:')
    if q['operation'] in ('intersection', 'union'):
        params['OVERLAY_FIELDS_PREFIX'] = ''
    result, ok = alg.run(params, context, feedback)
    if not ok:
        fail('GEOMETRY', 'QGIS Processing failed; input was not repaired or reprojected')
    output = QgsProcessingUtils.mapLayerFromString(result['OUTPUT'], context)
    if output is None:
        fail('NOT_READY', 'Processing result layer unavailable')
    actual = [f.name() for f in output.fields()]
    if actual != [f[0] for f in fields]:
        fail('QC_FAILED', 'Processing renamed or omitted source attributes')
    if output.featureCount() > q['maxFeatures']:
        fail('LIMIT', 'Output feature budget exceeded')
    if os.path.lexists(q['output']):
        fail('OUTPUT_EXISTS', 'Private output exists')
    dest = ogr.GetDriverByName('GPKG').CreateDataSource(q['output'])
    identity = os.stat(q['output'], follow_symlinks=False)
    with open(q['identityChannel'], 'w') as channel:
        json.dump(dict(dev=identity.st_dev, ino=identity.st_ino), channel)
        channel.flush()
        os.fsync(channel.fileno())
    layer = dest.CreateLayer('overlay', a['srs'], ogr.wkbMultiPolygon, options=['FID=fid', 'GEOMETRY_NAME=geom', 'SPATIAL_INDEX=NO'])
    for key, kind, subtype, width, precision in fields:
        field = ogr.FieldDefn(key, kind)
        field.SetSubType(subtype)
        field.SetWidth(width)
        field.SetPrecision(precision)
        if layer.CreateField(field) != 0:
            fail('QC_FAILED', 'Output field creation failed')
    dest.StartTransaction()
    count = 0
    try:
        for f in output.getFeatures():
            count += 1
            if count > q['maxFeatures']:
                fail('LIMIT', 'Output feature budget exceeded')
            g = ogr.CreateGeometryFromWkb(bytes(f.geometry().asWkb()))
            check_geometry(g, 'Output feature ' + str(count))
            target = ogr.Feature(layer.GetLayerDefn())
            target.SetGeometry(ogr.ForceToMultiPolygon(g))
            for i, v in enumerate(f.attributes()):
                if QgsVariantUtils.isNull(v):
                    target.SetFieldNull(i)
                else:
                    target.SetField(i, v)
            if layer.CreateFeature(target) != 0:
                fail('QC_FAILED', 'Output feature creation failed')
            if count % 32 == 0 and os.stat(q['output']).st_size > q['outputLimit']:
                fail('LIMIT', 'Output byte budget exceeded')
        dest.CommitTransaction()
    except BaseException:
        dest.RollbackTransaction()
        raise
    layer, dest = None, None
    if os.stat(q['output']).st_size > q['outputLimit']:
        fail('LIMIT', 'Output byte budget exceeded')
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
        fail('QC_FAILED', 'OGR operation returned no geometry')
    append(g)
    return result


def oracle(q, a, b):
    expected = {}
    count = 0
    def budget():
        nonlocal count
        count += 1
        if count > q['maxComparisons']:
            fail('LIMIT', 'Independent OGR comparison budget exceeded')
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
        fail('LIMIT', 'Expected fragment budget exceeded')
    return expected, count


def qc(q, a, b, fields, expected, comparisons):
    try:
        ds = gdal.OpenEx(q['output'], gdal.OF_VECTOR | gdal.OF_READONLY, allowed_drivers=['GPKG'])
    except RuntimeError:
        fail('QC_FAILED', 'Output cannot be read independently')
    if ds is None or ds.GetLayerCount() != 1:
        fail('QC_FAILED', 'Expected one output layer')
    layer = ds.GetLayerByName('overlay')
    if layer is None or layer.GetGeomType() != ogr.wkbMultiPolygon or not layer.GetSpatialRef().IsSame(a['srs']):
        fail('QC_FAILED', 'Output layer geometry or CRS mismatch')
    d = layer.GetLayerDefn()
    actual_fields = [(d.GetFieldDefn(i).GetName(), d.GetFieldDefn(i).GetType(), d.GetFieldDefn(i).GetSubType()) for i in range(d.GetFieldCount())]
    if actual_fields != [f[:3] for f in fields]:
        fail('QC_FAILED', 'Output field schema mismatch')
    names = [f[0] for f in fields]
    both = q['operation'] in ('intersection', 'union')
    groups = {}
    count = 0
    for f in layer:
        count += 1
        if count > q['maxFeatures']:
            fail('LIMIT', 'QC output feature budget exceeded')
        g = f.GetGeometryRef()
        check_geometry(g, 'Readback feature ' + str(count))
        values = [f.GetField(i) for i in range(len(fields))]
        row_a = values[names.index('source_a_row')]
        row_b = values[names.index('source_b_row')] if both else None
        key = (row_a, row_b)
        if key not in expected:
            fail('QC_FAILED', 'Unknown or boundary-only output lineage')
        wanted = []
        for side, row, data in (('a', row_a, a), ('b', row_b, b)):
            if side == 'b' and not both:
                continue
            if row is not None and (type(row) is not int or not 1 <= row <= len(data['records'])):
                fail('QC_FAILED', 'Invalid source row')
            r = data['records'][row - 1] if row is not None else None
            wanted += (r['values'] + [r['fid'], row]) if r else [None] * (len(data['fields']) + 2)
        if values != wanted:
            fail('QC_FAILED', 'Source attributes, nulls or FID lineage changed')
        if key not in groups:
            groups[key] = g.Clone()
        else:
            overlap = polygon_part(groups[key].Intersection(g))
            if not overlap.IsEmpty():
                fail('QC_FAILED', 'Duplicate area within one source lineage group')
            groups[key] = groups[key].Union(g)
    if set(groups) != set(expected):
        fail('QC_FAILED', 'Missing or excess source fragments')
    max_error = 0.0
    for key, wanted in expected.items():
        difference = groups[key].SymDifference(wanted)
        if difference is None:
            fail('QC_FAILED', 'Independent OGR difference failed')
        error = difference.GetArea()
        tolerance = q['qcAbsoluteAreaTolerance'] + q['qcRelativeAreaTolerance'] * wanted.GetArea()
        max_error = max(max_error, error)
        if error > tolerance:
            fail('QC_FAILED', 'Geometry differs from independent OGR operation')
    if count != layer.GetFeatureCount():
        fail('QC_FAILED', 'Readback feature count mismatch')
    return dict(readbackPassed=True, attributesPreserved=True, geometryValid=True, operationCheck=True,
                featureCount=count, emptyResult=count == 0, sourceGroups=len(groups), comparisons=comparisons,
                absoluteAreaTolerance=q['qcAbsoluteAreaTolerance'], relativeAreaTolerance=q['qcRelativeAreaTolerance'],
                maxSymmetricDifferenceArea=max_error, areaUnit='square degrees' if a['epsg'] == 4326 else 'square metres')


def main(q):
    op = q.get('operation')
    if op not in ('intersection', 'union', 'difference', 'erase') or q.get('mode') not in ('overlay', 'qc'):
        fail('PARAMETER', 'Fixed overlay operation required')
    engine = versions()
    if any(engine[k] != q[k] for k in ('qgisVersion', 'gdalVersion', 'geosVersion')) or not engine['qgisGeosVersion'].startswith(q['geosVersion']):
        fail('NOT_READY', 'Configured approved QGIS/GDAL/GEOS versions do not match runtime')
    a, b = load(q, q['input'], q['layer']), load(q, q['overlay'], q['overlayLayer'])
    if a['epsg'] != b['epsg'] or not a['srs'].IsSame(b['srs']):
        fail('CRS', 'A and B must explicitly declare the same CRS; no reprojection')
    if len(a['records']) * len(b['records']) * (2 if op == 'union' else 1) > q['maxComparisons']:
        fail('LIMIT', 'Pairwise QC work exceeds maxComparisons')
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
                warnings=['EPSG:4326 uses planar longitude/latitude topology; no ground area, length or accuracy claim.'] if a['epsg'] == 4326 else [], cleanupWarnings=[])


def record_runtime(q):
    """Record only this worker's private runtime entries for identity-checked Host cleanup."""
    if 'runtimeChannel' not in q:
        return
    root = Path(q['output']).parent / 'profile'
    identities = []
    if root.exists():
        for path in sorted(root.rglob('*')):
            rel = str(path.relative_to(root))
            allowed = rel in ('profiles', 'profiles/default', 'profiles/default/Unknown Organization.ini', 'profiles/default/symbology-style.db', 'profiles/default/bookmarks.xml', 'profiles/default/qgis.db', 'profiles/default/palettes', 'profiles/default/fonts', 'Unknown Organization.conf', 'data8', 'prepared', 'http-ranges', 'runtime-master') or re.fullmatch(r'data8/[0-9a-f]', rel) or re.fullmatch(r'qt_temp[-.][A-Za-z0-9]+(/[A-Za-z0-9]+_styles[.]db)?', rel)
            if not allowed:
                fail('CLEANUP_OWNERSHIP', 'Unknown QGIS runtime path; preserve for inspection')
            st = path.lstat()
            if path.is_symlink() or not (path.is_file() or path.is_dir()):
                fail('CLEANUP_OWNERSHIP', 'Unexpected QGIS runtime entry')
            identities.append(dict(path=str(path.relative_to(root)), dev=st.st_dev, ino=st.st_ino, directory=path.is_dir()))
            if len(identities) > 128:
                fail('CLEANUP_OWNERSHIP', 'QGIS runtime entry budget exceeded')
    with open(q['runtimeChannel'], 'w') as channel:
        json.dump(identities, channel)
        channel.flush()
        os.fsync(channel.fileno())


if __name__ == '__main__':
    request = {}
    try:
        request = json.loads(sys.stdin.read(131073))
        response = main(request)
        status = 0
    except Refusal as error:
        response = dict(error=dict(code=error.code, message=error.message))
        status = 2
    except Exception:
        response = dict(error=dict(code='NOT_READY', message='Approved QGIS/OGR backend could not complete; inspect deployment and input format'))
        status = 2
    try:
        record_runtime(request)
    except Exception:
        response = dict(error=dict(code='CLEANUP_OWNERSHIP', message='QGIS runtime identity unavailable; preserve private staging for inspection'))
        status = 2
    sys.stdout.write(json.dumps(response, allow_nan=False) + '\n')
    sys.stdout.flush()
    os._exit(status)

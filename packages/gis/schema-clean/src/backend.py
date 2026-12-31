"""Bounded OGR operations on private snapshots; no expressions or SQL."""
import csv
import datetime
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
gdal.SetConfigOption('OGR_SQLITE_LOAD_EXTENSIONS', '')
gdal.SetConfigOption('GDAL_PAM_ENABLED', 'NO')
osr.SetPROJEnableNetwork(False)
TYPES={'string':ogr.OFTString,'integer':ogr.OFTInteger64,'real':ogr.OFTReal,'boolean':ogr.OFTInteger,'date':ogr.OFTDate}
GEOMS=dict(zip(('Point','MultiPoint','LineString','MultiLineString','Polygon','MultiPolygon'),(ogr.wkbPoint,ogr.wkbMultiPoint,ogr.wkbLineString,ogr.wkbMultiLineString,ogr.wkbPolygon,ogr.wkbMultiPolygon)))
class Refusal(Exception):
    """Keep local report text separate from the sandbox worker diagnostic."""
    def __init__(self, code, message, *, reason=None, field_role=None, feature_ordinal=None, phase=None):
        self.code,self.message=code,message
        super().__init__(message)
        wire_code, default_phase, default_reason = {
            'FORMAT': ('INVALID_LAYER', 'preflight', 'READ_FAILED'),
            'LAYER': ('INVALID_LAYER', 'preflight', 'MISSING'),
            'LIMIT': ('RESOURCE_LIMIT', 'preflight', 'LIMIT_EXCEEDED'),
            'NOT_READY': ('BACKEND_UNAVAILABLE', 'preflight', 'UNAVAILABLE'),
            'SCHEMA': ('SCHEMA_INVALID', 'preflight', 'INVALID'),
            'VALUE': ('SCHEMA_MISMATCH', 'preflight', 'TYPE_MISMATCH'),
            'PUBLISH': ('EXPORT_FAILED', 'export', 'WRITE_FAILED'),
            'OUTPUT_EXISTS': ('EXPORT_FAILED', 'export', 'CONFLICT'),
            'QC': ('QC_FAILED', 'execute', 'MISMATCH'),
        }.get(code, (code, 'preflight', 'INVALID'))
        self.diagnostic = {'code': wire_code, 'phase': phase or default_phase, 'reason': reason or default_reason}
        if field_role is not None:
            self.diagnostic['fieldRole'] = field_role
        if feature_ordinal is not None and 0 <= feature_ordinal <= 2_147_483_647:
            self.diagnostic['featureOrdinal'] = feature_ordinal


def fail(code, message, **details):
    raise Refusal(code, message, **details)
def exact(obj,required,optional=()):
    if not isinstance(obj,dict) or not set(required)<=set(obj) or set(obj)-set(required)-set(optional): fail('SCHEMA','Missing or unused parameters')
def name(v, *, field_role='attribute'):
    if not isinstance(v,str) or not re.fullmatch('[A-Za-z][A-Za-z0-9_]{0,62}',v):
        fail('INVALID_LAYER' if field_role == 'layer' else 'SCHEMA',
             'Names require a letter and up to 62 ASCII letters, digits or underscores', field_role=field_role)
    if v.lower().startswith(('gpkg_', 'sqlite_')):
        fail('FIELD_CONFLICT' if field_role == 'attribute' else 'INVALID_LAYER',
             'Reserved name', reason='RESERVED', field_role=field_role)
    return v
def scalar(v): return v is None or type(v) in (str,bool,int,float) and (type(v) not in (int,float) or math.isfinite(v)) and (type(v) is not str or len(v.encode())<=4096)
def same(a,b): return type(a) is type(b) and a==b or type(a) in (int,float) and type(b) in (int,float) and a==b
def field_type(f):
    if f.GetType()==ogr.OFTInteger and f.GetSubType()==ogr.OFSTBoolean: return 'boolean'
    return {ogr.OFTString:'string',ogr.OFTInteger:'integer',ogr.OFTInteger64:'integer',ogr.OFTReal:'real',ogr.OFTDate:'date'}.get(f.GetType(),'unsupported')
def convert(v,t):
    if v is None:return None
    if t=='string':
        if type(v) is str:return v
        if type(v) is bool:return 'true' if v else 'false'
        if type(v) in (int,float) and math.isfinite(v):return str(v)
    elif t=='integer':
        if type(v) is int and -(2**63)<=v<2**63:return v
        if type(v) is float and math.isfinite(v) and v.is_integer() and abs(v)<=2**53:return int(v)
        if type(v) is str and re.fullmatch('-?(0|[1-9][0-9]*)',v) and -(2**63)<=int(v)<2**63:return int(v)
    elif t=='real':
        if type(v) is float and math.isfinite(v):return v
        if type(v) is int and abs(v)<=2**53:return float(v)
        if type(v) is str and len(v)<=64 and re.fullmatch('-?(0|[1-9][0-9]*)([.][0-9]+)?([eE][+-]?[0-9]+)?',v):
            from decimal import Decimal
            r=float(v)
            if math.isfinite(r) and Decimal(str(r))==Decimal(v):return r
    elif t=='boolean':
        if type(v) is bool:return v
        if type(v) is int and v in (0,1):return bool(v)
        if type(v) is str and v in ('true','false'):return v=='true'
    elif t=='date' and type(v) is str:
        try:
            normalized=v.replace('/','-');d=datetime.date.fromisoformat(normalized)
            if d.isoformat()==normalized:return normalized
        except ValueError:pass
    fail('VALUE','Value cannot be represented losslessly as '+t)
def value(f,i,t):
    v=f.GetField(i)
    return bool(v) if v is not None and t=='boolean' else v.replace('/','-') if v is not None and t=='date' else v


def resolve_layer(ds, path, requested):
    auto = Path(path).suffix == '.geojson' and requested in (None, Path(path).stem)
    if requested is not None:
        layer = ds.GetLayerByName(name(requested, field_role='layer'))
        if layer is not None and layer.GetName() == requested:
            return layer
    if auto and ds.GetLayerCount() == 1:
        layer = ds.GetLayer(0)
        name(layer.GetName(), field_role='layer')
        return layer
    fail('LAYER', 'Specify an exact layer name for this dataset', field_role='layer')


def project_fields(definition, q, *, source=False):
    count = definition.GetFieldCount()
    if count > 512:
        fail('LIMIT', 'At most 512 source fields supported', field_role='attribute')
    indices = {}
    seen = set()
    for i in range(count):
        key = definition.GetFieldDefn(i).GetName()
        if key.lower() in seen:
            fail('FIELD_CONFLICT', 'Conflicting source fields', reason='DUPLICATE', field_role='attribute')
        seen.add(key.lower())
        indices[key] = i
    if source and 'keepFields' in q:
        keys = q['keepFields']
        if not isinstance(keys, list) or not 1 <= len(keys) <= min(q['maxFields'], 128):
            fail('SCHEMA', 'keepFields must be a nonempty list within the field budget', field_role='attribute')
        if len({name(key).lower() for key in keys}) != len(keys):
            fail('FIELD_CONFLICT', 'Duplicate keepFields name', reason='DUPLICATE', field_role='attribute')
        if any(key not in indices for key in keys):
            fail('FIELD_MISSING', 'Unknown keepFields name', reason='MISSING', field_role='attribute')
    else:
        keys = indices.keys()
    if len(keys) > q['maxFields']:
        fail('LIMIT', 'Field budget exceeded', field_role='attribute')
    fields, columns = [], {}
    for key in keys:
        field = definition.GetFieldDefn(indices[key])
        kind = field_type(field)
        if kind == 'unsupported':
            fail('SCHEMA', 'Unsupported source fields', reason='INVALID_TYPE', field_role='attribute')
        fields.append({'name': key, 'type': kind, 'nullable': bool(field.IsNullable())})
        columns[key] = (indices[key], kind)
    return fields, columns


def load(q,path,layer,*,source=False):
    if gdal.VersionInfo('RELEASE_NAME')!='3.11.5':fail('NOT_READY','Approved GDAL 3.11.5 required')
    driver = 'GeoJSON' if Path(path).suffix == '.geojson' else 'GPKG'
    try:ds=gdal.OpenEx(path,gdal.OF_VECTOR|gdal.OF_READONLY,allowed_drivers=[driver])
    except RuntimeError:fail('FORMAT','Readable spatial dataset required', field_role='layer')
    if ds is None:fail('FORMAT','Readable spatial dataset required', field_role='layer')
    l=resolve_layer(ds,path,layer)
    fs,columns=project_fields(l.GetLayerDefn(),q,source=source)
    count=l.GetFeatureCount()
    if not 0<=count<=q['maxFeatures']:fail('LIMIT','Feature budget exceeded')
    s=l.GetSpatialRef()
    if s is None or not s.GetAuthorityCode(None) or s.GetName()=='Undefined geographic SRS':
        fail('CRS_MISSING', 'Missing CRS; no inference permitted', reason='MISSING', field_role='crs')
    if l.GetGeomType() not in GEOMS.values() and not (source and l.GetGeomType() == ogr.wkbUnknown and count):
        kind = ogr.GT_Flatten(l.GetGeomType())
        if kind == ogr.wkbGeometryCollection:
            fail('HETEROGENEOUS_GEOMETRY', 'Geometry collections unsupported', reason='GEOMETRY_COLLECTION', field_role='geometry')
        fail('UNSUPPORTED_GEOMETRY', 'Supported 2D geometry layer required', reason='INVALID_TYPE', field_role='geometry')
    return ds,l,fs,count,columns


def geometry(f, ordinal, *, expected=None, phase='preflight'):
    g=f.GetGeometryRef()
    if g is None:
        code, reason = 'INVALID_GEOMETRY', 'NULL_GEOMETRY'
    elif g.IsEmpty():
        code, reason = 'INVALID_GEOMETRY', 'EMPTY_GEOMETRY'
    elif ogr.GT_Flatten(g.GetGeometryType()) == ogr.wkbGeometryCollection:
        code, reason = 'HETEROGENEOUS_GEOMETRY', 'GEOMETRY_COLLECTION'
    elif g.Is3D() or g.IsMeasured() or g.GetGeometryType() not in GEOMS.values():
        code, reason = 'UNSUPPORTED_GEOMETRY', 'INVALID_TYPE'
    elif expected is not None and g.GetGeometryType() != expected:
        if expected == ogr.wkbMultiPolygon and g.GetGeometryType() == ogr.wkbPolygon:
            multi = ogr.Geometry(ogr.wkbMultiPolygon)
            if multi.AddGeometry(g) != ogr.OGRERR_NONE:
                fail('INVALID_GEOMETRY', 'Cannot promote Polygon', field_role='geometry', feature_ordinal=ordinal)
            return multi
        code, reason = 'HETEROGENEOUS_GEOMETRY', 'MIXED_TYPES'
    else:
        return g
    fail(code, f'Feature {ordinal}: nonempty supported 2D geometry required', reason=reason,
         field_role='geometry', feature_ordinal=ordinal, phase=phase)


def load_source(q):
    ds, layer, fields, count, columns = load(q, q['input'], q.get('layer'), source=True)
    kind = layer.GetGeomType()
    # Unknown layers must pass the MultiPolygon check on every feature.
    if kind == ogr.wkbUnknown:
        kind = ogr.wkbMultiPolygon
    elif kind == ogr.wkbPolygon:
        # A later MultiPolygon determines how to write even the first Polygon.
        for ordinal, feature in enumerate(layer, 1):
            if ordinal > count:
                fail('QC', 'Feature count changed')
            g = feature.GetGeometryRef()
            if g is not None and g.GetGeometryType() == ogr.wkbMultiPolygon:
                kind = ogr.wkbMultiPolygon
                break
        layer.ResetReading()
    return ds, layer, fields, count, columns, kind


def engine():return {'backend':'GDAL/OGR','gdal':gdal.VersionInfo('RELEASE_NAME'),'proj':'.'.join(str(v) for v in (osr.GetPROJVersionMajor(),osr.GetPROJVersionMinor(),osr.GetPROJVersionMicro())),'pythonVersion':sys.version.split()[0],'helperSha256':hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),'networkEnabled':False,'qgis':'not used'}
def read_table(q):
    try:
        with open('/input/table.csv', encoding='utf-8-sig', newline='') as stream:
            reader = csv.reader(stream, strict=True)
            headers = next(reader, [])
            if not 1 <= len(headers) <= q['maxFields']:
                fail('SCHEMA', 'Expected bounded CSV headers')
            aliases = q.get('columnAliases', {})
            if not isinstance(aliases, dict) or len(aliases) > 128 or any(
                    not 1 <= len(raw.encode('utf-8')) <= 512 or '\0' in raw for raw in aliases):
                fail('SCHEMA', 'columnAliases requires up to 128 exact CSV headers of 1–512 UTF-8 bytes', field_role='attribute')
            if aliases.keys() - set(headers):
                fail('FIELD_MISSING', 'columnAliases refers to an unknown raw CSV header',
                     reason='MISSING', field_role='attribute', phase='input')
            for alias in aliases.values():
                name(alias)
            headers = [aliases.get(header, header) for header in headers]
            if len(set(h.casefold() for h in headers)) != len(headers):
                fail('FIELD_CONFLICT', 'CSV column names collide ignoring case after aliasing',
                     reason='DUPLICATE', field_role='attribute', phase='input' if aliases else 'preflight')
            for header in headers:
                name(header)
            rows = []
            for row in reader:
                if len(rows) >= q['maxFeatures']:
                    fail('LIMIT', 'CSV row budget exceeded')
                if len(row) != len(headers) or any(not scalar(v) or chr(0) in v for v in row):
                    fail('SCHEMA', 'Malformed or oversized CSV row')
                rows.append(dict(zip(headers, row)))
            return headers, rows
    except (UnicodeError, csv.Error):
        fail('SCHEMA', 'Expected strict UTF-8 CSV')


def join_table(q, layer, fields, count):
    """Resolve one CSV row per spatial feature and count unused CSV rows."""
    spec = q['join']
    exact(spec, ('input', 'leftKey', 'rightKey', 'normalize'), ('repair',))
    mode = q.get('joinMode', 'strict')
    if mode not in ('strict', 'left'):
        fail('SCHEMA', 'joinMode must be strict or left')
    strict = mode == 'strict'
    left, right = name(spec['leftKey']), name(spec['rightKey'])
    headers, rows = read_table(q)
    if (q['onInvalid'] != 'fail' or spec['normalize'] not in ('exact', 'trim_upper')
            or not any(f['name'] == left and f['type'] == 'string' for f in fields)
            or right not in headers or (strict and not rows) or any(f['name'].lower().startswith('csv.') for f in fields)):
        fail('SCHEMA', 'Expected explicit, unambiguous string keys and fail policy')
    if 'repair' in spec:
        repair = spec['repair']
        exact(repair, ('field', 'equals', 'key'))
        field = name(repair['field'])
        if field not in headers or field == right or not all(isinstance(v, str) and scalar(v) and chr(0) not in v for v in repair.values()):
            fail('SCHEMA', 'Invalid CSV repair selector')
        matches = [row for row in rows if row[field] == repair['equals']]
        if len(matches) != 1 or matches[0][right].strip():
            fail('VALUE', 'Repair must select one blank CSV key')
        matches[0][right] = repair['key']

    def key(value):
        if not isinstance(value, str) or not value.strip():
            if strict:
                fail('VALUE', 'Missing join key')
            return None
        return value.strip().upper() if spec['normalize'] == 'trim_upper' else value

    by_key = {}
    for row in rows:
        k = key(row[right])
        if k is None:
            continue
        if k in by_key:
            fail('VALUE', 'Duplicate CSV key', reason='DUPLICATE' if not strict else None)
        by_key[k] = {'csv.' + h: row[h] for h in headers}
        by_key[k].update({left: k, 'csv.' + right: k})
    joined, used = [], set()
    for ordinal, feature in enumerate(layer, 1):
        if ordinal > count:
            fail('QC', 'Input count mismatch')
        k = key(feature.GetField(left))
        values = by_key.get(k)
        if strict and (values is None or k in used):
            fail('VALUE', 'Unmatched or duplicate spatial key')
        if values is not None:
            used.add(k)
        joined.append(values)
    layer.ResetReading()
    if len(joined) != count:
        fail('QC', 'Input count mismatch')
    extra_rows = len(rows) - len(used)
    if strict and extra_rows:
        fail('VALUE', 'Unmatched CSV key')
    fields.extend({'name': 'csv.' + h, 'type': 'string'} for h in headers)
    return joined, extra_rows


def validate(q):
    ds,l,fs,count,columns,geom_type=load_source(q)
    s=l.GetSpatialRef();schema=q['schema'];exact(schema,(),('geometryType','crs','requiredFields','valueRules'))
    findings=[];geof=[];lookup={f['name']:f for f in fs};required=schema.get('requiredFields',[]);rules=schema.get('valueRules',[])
    if not isinstance(required, list) or not isinstance(rules, list):
        fail('SCHEMA', 'Required fields and rules must be lists', field_role='attribute')
    if len(required)>q['maxFields'] or len(rules)>q['maxFields']:fail('LIMIT','Schema budget exceeded')
    seen=set()
    for r in required:
        exact(r,('name','type'),('nullable',));name(r['name'])
        if r['name'] in seen:
            fail('FIELD_CONFLICT', 'Duplicate required field', reason='DUPLICATE', field_role='attribute')
        if not isinstance(r['type'], str) or r['type'] not in TYPES or 'nullable' in r and type(r['nullable']) is not bool:
            fail('SCHEMA', 'Invalid required field', field_role='attribute')
        seen.add(r['name']);f=lookup.get(r['name'])
        if f is None or f['type']!=r['type']:findings.append({'field':r['name'],'kind':'missing_or_type','expected':r['type']})
    if 'geometryType' in schema:
        if not isinstance(schema['geometryType'], str) or schema['geometryType'] not in GEOMS:
            fail('SCHEMA', 'Unsupported geometryType', reason='INVALID_TYPE', field_role='geometry')
        if geom_type!=GEOMS[schema['geometryType']]:geof.append({'kind':'layer_type','expected':schema['geometryType']})
    if 'crs' in schema:
        if type(schema['crs']) is not str or not re.fullmatch('EPSG:[1-9][0-9]{0,5}',schema['crs']):
            fail('SCHEMA', 'Explicit EPSG CRS required', field_role='crs')
        expected = osr.SpatialReference()
        try:
            expected.ImportFromEPSG(int(schema['crs'][5:]))
        except RuntimeError:
            fail('UNSUPPORTED_CRS', 'Unknown EPSG definition', reason='UNSUPPORTED', field_role='crs')
        expected.SetAxisMappingStrategy(s.GetAxisMappingStrategy())
        if not s.IsSame(expected):findings.append({'kind':'crs_mismatch','expected':schema['crs']})
    seen=set();counts=[]
    for i,r in enumerate(rules):
        exact(r,('field','kind'),('allowed','min','max'));key=r['field'];kind=r['kind']
        if not isinstance(key, str):
            fail('SCHEMA', 'Invalid rule field', field_role='attribute')
        if key not in lookup:
            fail('FIELD_MISSING', 'Rule field must exist', reason='MISSING', field_role='attribute')
        if key in seen:
            fail('FIELD_CONFLICT', 'Rule field must be unique', reason='DUPLICATE', field_role='attribute')
        seen.add(key)
        if kind=='not_null':exact(r,('field','kind'))
        elif kind=='range':
            exact(r,('field','kind'),('min','max'))
            if not ('min' in r or 'max' in r) or lookup[key]['type'] not in ('integer','real') or any(type(r[x]) not in (int,float) or not math.isfinite(r[x]) for x in ('min','max') if x in r) or r.get('min',-math.inf)>r.get('max',math.inf):fail('SCHEMA','Invalid finite numeric range')
        elif kind=='allowed_values':
            exact(r,('field','kind','allowed'))
            if not isinstance(r['allowed'],list) or not 1<=len(r['allowed'])<=256:fail('SCHEMA','Allowed values require 1..256 scalars')
            for v in r['allowed']:
                if not scalar(v):fail('SCHEMA','Invalid scalar')
                try:cv=convert(v,lookup[key]['type'])
                except Refusal:fail('SCHEMA_MISMATCH','Allowed scalar not representable', reason='TYPE_MISMATCH', field_role='attribute')
                if not same(v,cv):fail('SCHEMA_MISMATCH','Allowed scalar must use field type', reason='TYPE_MISMATCH', field_role='attribute')
        else:fail('SCHEMA','Unsupported rule kind; pattern forbidden')
        counts.append({'rule':i,'field':key,'kind':kind,'passed':0,'failed':0,'nulls':0})
    checked=0;nulls={r['name']:0 for r in required if r.get('nullable') is False and r['name'] in lookup}
    for f in l:
        checked+=1
        if checked>q['maxFeatures']:fail('LIMIT','Feature budget exceeded')
        try:geometry(f,checked,expected=geom_type)
        except Refusal as error:
            if error.code == 'HETEROGENEOUS_GEOMETRY' or l.GetGeomType() == ogr.wkbUnknown:
                raise
            if len(geof)<100:geof.append({'feature':checked,'kind':'empty_or_dimension'})
        for key in nulls:
            if f.GetField(columns[key][0]) is None:nulls[key]+=1
        for r,c in zip(rules,counts):
            v=value(f,*columns[r['field']]);c['nulls']+=v is None
            passed=v is not None if r['kind']=='not_null' else any(same(v,a) for a in r['allowed']) if r['kind']=='allowed_values' else type(v) in (int,float) and math.isfinite(v) and r.get('min',-math.inf)<=v<=r.get('max',math.inf)
            c['passed' if passed else 'failed']+=1
    if checked!=count:fail('QC','Feature count changed')
    findings.extend({'field':key,'kind':'nullability','failed':n} for key,n in nulls.items() if n)
    inspection = {}
    if 'table' in q:
        headers, rows = read_table(q)
        inspection['csvReport'] = {'rows': len(rows), 'blankCounts': {
            h: sum(not row[h].strip() for row in rows) for h in headers}}
    geometry_name = 'MultiPolygon' if geom_type == ogr.wkbMultiPolygon else ogr.GeometryTypeToName(geom_type)
    return {**inspection,'success':True,'tool':'dataset.schema_validate','source':{'layer':l.GetName()},'schemaReport':{'checkedFeatures':checked,'fields':fs,'crs':s.ExportToWkt(),'coordinateUnit':s.GetAngularUnitsName() if s.IsGeographic() else s.GetLinearUnitsName(),'geometryType':geometry_name,'fieldFindings':findings,'geometryFindings':geof,'ruleCounts':counts},'warnings':['Structure does not certify topology, position or business meaning.'],'validationStatus':'failed' if findings or geof or any(c['failed'] for c in counts) else 'passed','engine':engine()}
def cleaning_plan(q,fs):
    maps=q['fieldMap'];rules=q['valueRules'];lookup={f['name']:f for f in fs}
    if q['onInvalid'] not in ('fail','quarantine') or not isinstance(maps,list) or not 1<=len(maps)<=q['maxFields'] or not isinstance(rules,list) or len(rules)>q['maxFields']:fail('SCHEMA','Explicit bounded mapping, rules and invalid policy required')
    targets=set()
    for m in maps:
        exact(m,('source','target','type','nullable'));name(m['target'])
        target = m['target'].lower()
        if not isinstance(m['source'], str) or not isinstance(m['type'], str) or m['type'] not in TYPES or type(m['nullable']) is not bool:
            fail('SCHEMA', 'Invalid field mapping', field_role='attribute')
        if m['source'] not in lookup:
            fail('FIELD_MISSING', 'Mapping source field does not exist', reason='MISSING', field_role='attribute')
        if target in ('fid', 'geom'):
            fail('FIELD_CONFLICT', 'Reserved target field', reason='RESERVED', field_role='attribute')
        if target in targets:
            fail('FIELD_CONFLICT', 'Duplicate target field', reason='DUPLICATE', field_role='attribute')
        targets.add(target)
    for r in rules:
        if not isinstance(r, dict) or not isinstance(r.get('field'), str):
            fail('SCHEMA', 'Invalid rule field', field_role='attribute')
        if r['field'] not in [m['target'] for m in maps]:
            fail('FIELD_MISSING', 'Rule must name mapped target field', reason='MISSING', field_role='attribute')
        op=r.get('operation')
        if op=='trim':
            exact(r,('field','operation','trim'))
            if r['trim'] is not True:fail('SCHEMA','trim must be true')
        elif op=='change_case':
            exact(r,('field','operation','caseMode'))
            if r['caseMode'] not in ('lower','upper'):fail('SCHEMA','Invalid caseMode')
        elif op=='replace_value':
            exact(r,('field','operation','from','to'))
            if not scalar(r['from']) or not scalar(r['to']):fail('SCHEMA','Finite scalar replacement required')
        elif op=='map_null':
            exact(r,('field','operation','nullTokens'))
            if not isinstance(r['nullTokens'],list) or not 1<=len(r['nullTokens'])<=256 or any(type(t) is not str or len(t.encode())>4096 for t in r['nullTokens']):fail('SCHEMA','Bounded explicit nullTokens required')
        else:fail('SCHEMA','Unsupported operation')
    return maps,rules
def mapped(f,maps,rules,columns,ordinal,report=None,joined=None):
    vals=[]
    joined_row = joined[ordinal - 1] if joined is not None else None
    for m in maps:
        missing_join = joined is not None and joined_row is None and m['source'].startswith('csv.')
        if missing_join:
            v = None
        elif joined_row is not None and m['source'] in joined_row:
            v = joined_row[m['source']]
        else:
            v = value(f, *columns[m['source']])
        original = v
        location='Feature '+str(ordinal)+', field '+m['target']
        c=report['fields'][m['target']] if report is not None else None
        if c is not None:c['attempted']+=1;c['unattempted']-=1
        try:
            # An absent CSV record contributes SQL NULLs without running value rules.
            for i,r in enumerate(() if missing_join else rules):
                if r['field']!=m['target']:continue
                old=v;op=r['operation'];rc=report['rules'][i] if report is not None else None
                if rc is not None:rc['attempted']+=1;rc['applied']+=1;rc['unattempted']-=1
                try:
                    if op in ('trim','change_case'):
                        if v is not None and type(v) is not str:fail('VALUE',location+', rule '+str(i)+': string required', field_role='attribute', feature_ordinal=ordinal)
                        if v is not None:v=v.strip() if op=='trim' else v.lower() if r['caseMode']=='lower' else v.upper()
                    elif op=='replace_value' and same(v,r['from']):v=r['to']
                    elif op=='map_null' and type(v) is str and v in r['nullTokens']:v=None
                except Refusal:
                    if rc is not None:rc['failed']+=1
                    raise
                else:
                    if rc is not None:
                        rc['passed']+=1;rc['changed']+=not same(old,v);rc['nullified']+=v is None and old is not None
                        report['nullified']+=v is None and old is not None
            try:v=convert(v,m['type'])
            except Refusal:fail('VALUE',location+': lossless conversion failed', field_role='attribute', feature_ordinal=ordinal)
            if v is None and not m['nullable']:fail('VALUE',location+': null forbidden', reason='RULE_VIOLATION', field_role='attribute', feature_ordinal=ordinal)
        except Refusal:
            if c is not None:c['failed']+=1
            raise
        else:
            vals.append(v)
            if c is not None:c['passed']+=1
        finally:
            if c is not None:
                c['nulls']+=v is None;c['changed']+=not same(original,v);c['converted']+=not same(original,v);c['nullified']+=v is None and original is not None
    return vals
def write_feature(dest,g,vals):
    nf=ogr.Feature(dest.GetLayerDefn());nf.SetGeometry(g)
    for i,v in enumerate(vals):
        if v is None:nf.SetFieldNull(i)
        elif type(v) is bool:nf.SetField(i,int(v))
        else:nf.SetField(i,v)
    if dest.CreateFeature(nf)!=0:fail('PUBLISH','Feature creation failed')
def clean(q):
    ds,l,fs,count,columns,geom_type=load_source(q)
    if q['onInvalid'] == 'quarantine':
        # Quarantine always retains every source attribute within the output budget.
        original_fields, _ = project_fields(l.GetLayerDefn(), q)
    joined, extra_rows = join_table(q, l, fs, count) if 'join' in q else (None, 0)
    maps,rules=cleaning_plan(q,fs);layername=name(q.get('outputLayer','cleaned'), field_role='output')
    observation_indices = []
    if joined is not None:
        # A match is complete when every mapped CSV value other than the key is non-null after conversion.
        right_key = 'csv.' + q['join']['rightKey']
        observation_indices = [i for i, m in enumerate(maps)
                               if m['source'].startswith('csv.') and m['source'] != right_key]
    if layername.lower()=='quarantine':
        fail('FIELD_CONFLICT', 'outputLayer conflicts with quarantine', reason='RESERVED', field_role='output')
    report={'counterScope':'Attempted operations across all source records, including quarantined records; QC replay excluded','converted':0,'nullified':0,'rejected':0,'quarantined':0,'fields':{m['target']:{'source':m['source'],'type':m['type'],'attempted':0,'unattempted':count,'passed':0,'failed':0,'nulls':0,'changed':0,'converted':0,'nullified':0} for m in maps},'rules':[dict(r,order=i,attempted=0,unattempted=count,applied=0,passed=0,failed=0,changed=0,nullified=0) for i,r in enumerate(rules)],'issues':[]}
    out=None
    if q['mode']=='clean':
        # The Host owns the private parent; final publication uses exclusive link creation.
        if os.path.lexists(q['output']):fail('OUTPUT_EXISTS','Private output already exists')
        out=ogr.GetDriverByName('GPKG').CreateDataSource(q['output'])


        dest=out.CreateLayer(layername,l.GetSpatialRef(),geom_type,options=['FID=fid','GEOMETRY_NAME=geom'])
        for m in maps:
            fld=ogr.FieldDefn(m['target'],TYPES[m['type']]);fld.SetNullable(m['nullable'])
            if m['type']=='boolean':fld.SetSubType(ogr.OFSTBoolean)
            if dest.CreateField(fld)!=0:fail('PUBLISH','Target field creation failed', field_role='output')
        quarantine=None
        if q['onInvalid']=='quarantine':
            quarantine=out.CreateLayer('quarantine',l.GetSpatialRef(),geom_type)
            for i in range(l.GetLayerDefn().GetFieldCount()):quarantine.CreateField(l.GetLayerDefn().GetFieldDefn(i))
        out.StartTransaction()
        checked=0
        try:
            for f in l:
                checked+=1
                if checked>q['maxFeatures']:fail('LIMIT','Feature budget exceeded')
                g=geometry(f,checked,expected=geom_type)
                try:vals=mapped(f,maps,rules,columns,checked,report,joined)
                except Refusal as error:
                    if error.code!='VALUE':raise
                    report['rejected']+=1
                    if q['onInvalid']=='fail':raise
                    report['quarantined']+=1
                    if len(report['issues'])<100:report['issues'].append({'feature':checked,'fid':f.GetFID(),'message':error.message})
                    qf=ogr.Feature(quarantine.GetLayerDefn());qf.SetFrom(f);qf.SetGeometry(g);qf.SetFID(f.GetFID())
                    if quarantine.CreateFeature(qf)!=0:fail('PUBLISH','Quarantine creation failed')
                    continue
                write_feature(dest,g,vals);report['converted']+=1
            if checked!=count:fail('QC','Input count mismatch')
            out.CommitTransaction()
        except Exception:
            out.RollbackTransaction();raise
        dest,quarantine,out=None,None,None
    # A fresh process also uses this path for independent full delivery readback.
    read,rl,rfs,rcount,_=load(q,q['output'],layername)
    if [dict(name=m['target'],type=m['type'],nullable=m['nullable']) for m in maps]!=rfs:
        fail('SCHEMA_MISMATCH', 'Target field schema mismatch', reason='MISMATCH', field_role='attribute', phase='execute')
    if not l.GetSpatialRef().IsSame(rl.GetSpatialRef()):
        fail('CRS_MISMATCH', 'Readback CRS changed', reason='MISMATCH', field_role='crs', phase='execute')
    if geom_type!=rl.GetGeomType():
        fail('SCHEMA_MISMATCH', 'Readback geometry type changed', reason='TYPE_MISMATCH', field_role='geometry', phase='execute')
    qr=read.GetLayerByName('quarantine');qcount=qr.GetFeatureCount() if qr else 0
    if q['onInvalid']=='quarantine':
        if qr is None:fail('QC','Missing quarantine layer')
        qfields, _ = project_fields(qr.GetLayerDefn(), q)
        if qfields!=original_fields or not l.GetSpatialRef().IsSame(qr.GetSpatialRef()) or geom_type!=qr.GetGeomType():fail('QC','Quarantine structure changed')
    if read.GetLayerCount()!=(2 if q['onInvalid']=='quarantine' else 1):fail('QC','Unexpected output layers')
    l.ResetReading();rl.ResetReading()
    if qr:qr.ResetReading()
    valid=invalid=matched=matched_null=0
    for ordinal,f in enumerate(l,1):
        wkb=geometry(f,ordinal,expected=geom_type).ExportToWkb()
        try:vals=mapped(f,maps,rules,columns,ordinal,joined=joined)
        except Refusal as error:
            if error.code!='VALUE' or q['onInvalid']!='quarantine':raise
            other=qr.GetNextFeature();invalid+=1
            if other is None or other.GetFID()!=f.GetFID() or geometry(other,ordinal,phase='execute').ExportToWkb()!=wkb or any(not same(value(f,i,s['type']),value(other,i,s['type'])) for i,s in enumerate(original_fields)):fail('QC','Quarantine record differs from complete source record')
            continue
        other=rl.GetNextFeature();valid+=1
        if other is None or geometry(other,ordinal,phase='execute').ExportToWkb()!=wkb:
            fail('QC','Readback geometry or attributes differ')
        actual = [value(other, i, m['type']) for i, m in enumerate(maps)]
        if any(not same(v, a) for v, a in zip(vals, actual)):
            fail('QC','Readback geometry or attributes differ')
        if joined is not None and joined[ordinal - 1] is not None:
            matched += 1
            matched_null += any(actual[i] is None for i in observation_indices)
    if valid!=rcount or invalid!=qcount or valid+invalid!=count or rl.GetNextFeature() is not None or qr and qr.GetNextFeature() is not None:fail('QC','Record counts disagree')
    if q['mode']=='clean' and (report['converted']!=valid or report['quarantined']!=invalid):fail('QC','Report counts disagree')
    join_receipt = {}
    if joined is not None:
        unmatched = count - matched
        join_receipt['matchRate'] = {
            'totalFeatures': count, 'matchedFeatures': matched, 'validObservations': matched - matched_null,
            'unmatchedFeatures': unmatched, 'matchedNullFeatures': matched_null,
            'noDataFeatures': unmatched + matched_null, 'extraTableRows': extra_rows,
        }
    return {**join_receipt,'success':True,'tool':'dataset.attributes.clean','input':{'layer':l.GetName()},'mapping':maps,'report':report,'output':{'layer':layername,'featureCount':valid,'quarantineLayer':'quarantine' if qr else None,'quarantineCount':invalid},'qc':{'fieldSchemaMatches':True,'featureCountMatches':True,'readbackPassed':True,'geometryPreserved':True,'sourceFeatures':count,'cleanedFeatures':valid,'quarantinedFeatures':invalid,'method':'Fresh OGR reopen with per-record typed attributes, exact WKB after polygon promotion, CRS, schema, FIDs and full quarantine records'},'engine':engine()}
def main():
    q=json.load(sys.stdin)
    if not isinstance(q, dict) or q.get('mode') not in ('validate','clean','qc'):
        fail('INVALID_INPUT', 'Unsupported mode', phase='input')
    result=validate(q) if q['mode']=='validate' else clean(q)
    print(json.dumps(result,allow_nan=False))
if __name__=='__main__':
    try:main()
    except Refusal as error:
        print(json.dumps({'error': error.diagnostic}))
        sys.exit(1)
    except json.JSONDecodeError:
        print(json.dumps({'error': {'code': 'INVALID_INPUT', 'phase': 'input', 'reason': 'INVALID'}}))
        sys.exit(1)
    except Exception:
        print(json.dumps({'error': {'code': 'BACKEND_FAILED', 'phase': 'execute', 'reason': 'FAILED'}}))
        sys.exit(1)

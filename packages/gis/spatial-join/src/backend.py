"""QGIS indexed exact spatial pairs; OGR output and independent full readback QC.

The caller supplies only immutable private snapshots. Publication belongs to the
native engine, which rechecks original sources after this worker has exited.
"""
import hashlib
import json
import math
import os
from pathlib import Path
import re
import resource
import sqlite3
import sys
import time
from osgeo import gdal, ogr, osr
from qgis.core import Qgis, QgsApplication, QgsFeature, QgsGeometry, QgsSpatialIndex, QgsWkbTypes


gdal.UseExceptions()
ogr.UseExceptions()
gdal.PushErrorHandler('CPLQuietErrorHandler')
MAX_FIELD_NAME_BYTES = 63
MAX_ATTRIBUTE_TEXT_BYTES = 65536
TEXT_CONTROLS = re.compile(r'[\x00-\x1f\x7f-\x9f]')


class Refusal(Exception):
    """Keep local exception text separate from closed sandbox diagnostics."""
    def __init__(self, code, message, *, reason=None, field_role=None, ordinal=None):
        self.code = code
        super().__init__(message)
        wire_code, phase, default_reason = {
            'INPUT': ('INVALID_LAYER', 'preflight', 'READ_FAILED'),
            'LAYER': ('INVALID_LAYER', 'preflight', 'MISSING'),
            'INPUT_CHANGED': ('INVALID_LAYER', 'preflight', 'MISMATCH'),
            'SCHEMA': ('SCHEMA_INVALID', 'preflight', 'INVALID'),
            'FIELD': ('FIELD_MISSING', 'preflight', 'MISSING'),
            'FIELD_TYPE': ('SCHEMA_MISMATCH', 'preflight', 'TYPE_MISMATCH'),
            'FIELD_CONFLICT': ('FIELD_CONFLICT', 'preflight', 'CONFLICT'),
            'IDENTITY': ('FIELD_CONFLICT', 'preflight', 'INVALID'),
            'NUMERIC': ('SCHEMA_MISMATCH', 'preflight', 'INVALID'),
            'OVERFLOW': ('RESOURCE_LIMIT', 'execute', 'LIMIT_EXCEEDED'),
            'OUTPUT_EXISTS': ('EXPORT_FAILED', 'export', 'CONFLICT'),
            'WRITE': ('EXPORT_FAILED', 'export', 'WRITE_FAILED'),
            'QC': ('QC_FAILED', 'execute', 'MISMATCH'),
            'RESOURCE_LIMIT': ('RESOURCE_LIMIT', 'preflight', 'LIMIT_EXCEEDED'),
            'TIMEOUT': ('TIMEOUT', 'execute', 'LIMIT_EXCEEDED'),
        }.get(code, (code, 'preflight', 'INVALID'))
        self.diagnostic = {'code': wire_code, 'phase': phase, 'reason': reason or default_reason}
        if field_role is not None:
            self.diagnostic['fieldRole'] = field_role
        if ordinal is not None and 0 <= ordinal <= 2_147_483_647:
            self.diagnostic['featureOrdinal'] = ordinal


def require(condition, code, message, **details):
    if not condition:
        raise Refusal(code, message, **details)


def digest(path):
    with open(path, 'rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def safe_field_name(value):
    """Accept letter-led Unicode identifiers up to the plugin's UTF-8 field name limit."""
    return (isinstance(value, str) and value.isidentifier() and value[0].isalpha()
            and len(value.encode('utf-8')) <= MAX_FIELD_NAME_BYTES)


def null_value(feature, i):
    return feature.GetField(i) if feature.IsFieldSetAndNotNull(i) else None


class Work:
    """One finite relation, including independent QC work under the same budget."""
    def __init__(self, request):
        self.r = request
        self.budgets = request['budgets']
        self.started = time.monotonic()
        caps = dict(max_input_features=100000, max_pairs=1000000, max_candidates=1000000,
                    max_output_rows=100000, max_bytes=128 << 20, deadline_ms=300000)
        require(self.budgets.keys() == caps.keys() and all(type(v) is int and 1 <= v <= caps[k]
                for k, v in self.budgets.items()), 'RESOURCE_LIMIT', 'Invalid relation limits')
        cap = request.get('maxFileBytes', 128 << 20)
        require(type(cap) is int and 1 <= cap <= 128 << 20 and
                all(0 < os.stat(request[k]['input']).st_size <= cap for k in ('a','b')),
                'RESOURCE_LIMIT', 'File size exceeds configured budget')
        require(type(request['maxFields']) is int and 1 <= request['maxFields'] <= 128,
                'RESOURCE_LIMIT', 'Invalid field limit')
        self.candidates = self.qc_candidates = 0
        self.pairs = 0
        self.rows = 0
        self.qc_pairs = 0
        self.unmatched = 0
        self.empty = {'a': 0, 'b': 0}
        self.hashes = {side:digest(request[side]['input']) for side in ('a','b')}

    def check(self):
        require((time.monotonic() - self.started)*1000 < self.budgets['deadline_ms'], 'TIMEOUT', 'Relation deadline reached')
        out = self.r['output']
        if os.path.exists(out):
            require(os.stat(out).st_size <= self.budgets['max_bytes'], 'RESOURCE_LIMIT', 'Output bytes exceed budget')

    def candidate(self, independent=False):
        if independent:
            self.qc_candidates += 1
        else:
            self.candidates += 1
        require(max(self.candidates, self.qc_candidates) <= self.budgets['max_candidates'],
                'RESOURCE_LIMIT', 'Spatial candidate budget exceeded')
        self.check()

    def validate(self):
        r = self.r
        require(r.get('mode') in ('relation_join', 'relation_count', 'relation_aggregate'), 'SCHEMA', 'Select a relation mode')
        require(r.get('predicate') in ('intersects','within','contains','touches','overlaps','crosses','equals'), 'SCHEMA', 'Select a supported directed predicate')
        keys = set(r)
        common = {'a', 'b', 'mode', 'predicate', 'output', 'limits', 'action', 'budgets', 'maxFields', 'maxFileBytes'}
        mode_keys = {'relation_join': {'join_type','b_fields','b_prefix'}, 'relation_count': set(), 'relation_aggregate': {'group_by','aggregates'}}[r['mode']]
        require(not keys-common-mode_keys, 'SCHEMA', 'Arguments do not apply to selected mode')
        if r['mode'] == 'relation_join':
            require(r.get('join_type') in ('left','inner') and isinstance(r.get('b_fields'),list) and isinstance(r.get('b_prefix'),str), 'SCHEMA', 'Join requires join_type, explicit b_fields and b_prefix')
            require(re.fullmatch('[A-Za-z][A-Za-z0-9_]{0,30}',r['b_prefix']) is not None, 'SCHEMA', 'Use a safe nonempty B prefix')
        elif r['mode'] == 'relation_aggregate':
            require(isinstance(r.get('aggregates'),list) and 0<len(r['aggregates'])<=32, 'SCHEMA', 'Provide 1..32 numeric aggregates')
            if 'group_by' in r:
                require(isinstance(r['group_by'],list) and 0<len(r['group_by'])<=32, 'SCHEMA', 'Omit group_by for per-A output, or provide nonempty A fields')
            for spec in r['aggregates']:
                require(isinstance(spec, dict) and set(spec) == {'b_field', 'reducer', 'output_field'}
                        and spec['reducer'] in ('sum', 'mean', 'min', 'max') and safe_field_name(spec['output_field']),
                        'SCHEMA', 'Use explicit reducer, b_field and a letter-led output_field of at most 63 UTF-8 bytes')

    def source(self, side):
        ref = self.r[side]
        try:
            ds = ogr.Open(ref['input'],0)
        except RuntimeError:
            raise Refusal('INPUT', 'Only readable GeoPackage inputs supported', field_role='layer') from None
        require(ds is not None and ds.GetDriver().GetName()=='GPKG','INPUT','Only single-file GeoPackage inputs are supported', field_role='layer')
        layer = ds.GetLayerByName(ref['layer'])
        require(layer is not None, 'LAYER', 'Selected source layer does not exist', field_role='layer')
        count = layer.GetFeatureCount()
        require(0<=count<=self.budgets['max_input_features'], 'RESOURCE_LIMIT', 'Source feature count exceeds budget')
        srs = layer.GetSpatialRef()
        require(srs is not None and bool(srs.ExportToWkt()) and srs.GetName() not in ('Undefined geographic SRS', 'Undefined Cartesian SRS'),
                'CRS_MISSING', 'Every source must declare a CRS', reason='MISSING', field_role='crs')
        require(srs.Validate()==0, 'UNSUPPORTED_CRS', 'Every source must declare a valid CRS', field_role='crs')
        typ = layer.GetGeomType()
        allowed = (ogr.wkbPoint,ogr.wkbMultiPoint,ogr.wkbLineString,ogr.wkbMultiLineString,ogr.wkbPolygon,ogr.wkbMultiPolygon)
        require(ogr.GT_Flatten(typ) != ogr.wkbGeometryCollection, 'HETEROGENEOUS_GEOMETRY',
                'Geometry collections are unsupported', reason='GEOMETRY_COLLECTION', field_role='geometry')
        require(typ in allowed, 'UNSUPPORTED_GEOMETRY', 'Only simple 2D declared geometry types are supported',
                reason='INVALID_TYPE', field_role='geometry')
        definition = layer.GetLayerDefn()
        fields = [definition.GetFieldDefn(i) for i in range(definition.GetFieldCount())]
        require(len(fields)<=self.r['maxFields'], 'RESOURCE_LIMIT', 'Too many source fields')
        names = [f.GetName() for f in fields]
        require(all(safe_field_name(n) for n in names), 'FIELD_CONFLICT',
                'Use source field identifiers beginning with a letter and at most 63 UTF-8 bytes', reason='INVALID', field_role='attribute')
        require(len({n.casefold() for n in names}) == len(names), 'FIELD_CONFLICT',
                'Source field names must be case-insensitively unique', reason='DUPLICATE', field_role='attribute')
        scalar_types = (ogr.OFTInteger,ogr.OFTInteger64,ogr.OFTReal,ogr.OFTString,ogr.OFTDate,ogr.OFTDateTime)
        require(all(f.GetType() in scalar_types for f in fields), 'FIELD_TYPE', 'Unsupported source field type', field_role='attribute')
        data = {'ds':ds, 'layer':layer, 'srs':srs.Clone(), 'type':typ, 'fields':fields, 'names':names, 'count':count}
        if side == 'b':
            require(count * len(fields) <= 4000000, 'RESOURCE_LIMIT', 'Indexed attribute cell budget exceeded')
            data['records'] = {row['fid']:row for row in self.records(data, side)}
        return data

    def records(self, data, side):
        layer = data['layer']
        layer.ResetReading()
        self.empty[side] = 0
        allowed = (ogr.wkbPoint,ogr.wkbMultiPoint,ogr.wkbLineString,ogr.wkbMultiLineString,ogr.wkbPolygon,ogr.wkbMultiPolygon)
        count = 0
        previous = -1
        for f in layer:
            self.check()
            fid = f.GetFID()
            count += 1
            require(count <= data['count'], 'RESOURCE_LIMIT', 'Source grew past feature limit')
            require(fid > previous, 'IDENTITY', 'GeoPackage FIDs must be unique, nonnegative and increasing')
            previous = fid
            geom = f.GetGeometryRef()
            q = None
            wkb = None
            if geom is not None:
                kind = geom.GetGeometryType()
                require(ogr.GT_Flatten(kind) != ogr.wkbGeometryCollection, 'HETEROGENEOUS_GEOMETRY',
                        'Geometry collections are unsupported', reason='GEOMETRY_COLLECTION', field_role='geometry', ordinal=count)
                require(kind in allowed, 'UNSUPPORTED_GEOMETRY', 'Z/M/curved geometries are unsupported',
                        reason='INVALID_TYPE', field_role='geometry', ordinal=count)
                wkb = bytes(geom.ExportToWkb())
                if not geom.IsEmpty():
                    q = QgsGeometry()
                    q.fromWkb(wkb)
                    require(not q.isNull(), 'INVALID_GEOMETRY', 'Unreadable source geometry', field_role='geometry', ordinal=count)
                    require(q.isGeosValid() and q.isSimple() and not q.lastError(), 'INVALID_GEOMETRY',
                            'Invalid nonempty geometry; repair explicitly before relating', field_role='geometry', ordinal=count)
            if q is None:
                self.empty[side] += 1
            values = [null_value(f,i) for i in range(len(data['fields']))]
            require(all(not isinstance(v,float) or math.isfinite(v) for v in values),'NUMERIC','Nonfinite source attribute')
            for value in values:
                if isinstance(value, str):
                    require(len(value.encode('utf-8')) <= MAX_ATTRIBUTE_TEXT_BYTES, 'RESOURCE_LIMIT',
                            'Attribute text must fit within 65536 UTF-8 bytes', field_role='attribute', ordinal=count)
                    require(not TEXT_CONTROLS.search(value), 'FIELD_TYPE',
                            'Attribute text must not contain control characters', reason='RULE_VIOLATION', field_role='attribute', ordinal=count)
            yield {'fid':fid, 'wkb':wkb if side == 'a' else None, 'q':q, 'values':values}
        require(count == data['count'], 'INPUT_CHANGED', 'Snapshot count changed')

    def schema(self, a, b):
        r=self.r
        grouped='group_by' in r
        names=[]
        definitions=[]
        def add(name,typ,subtype=ogr.OFSTNone):
            require(safe_field_name(name), 'FIELD_CONFLICT',
                    'Output field identifiers including prefixes and suffixes must fit within 63 UTF-8 bytes')
            folded = name.casefold()
            require(folded not in {'fid','geom','geometry'}, 'FIELD_CONFLICT', 'Output name is reserved',
                    reason='RESERVED', field_role='attribute')
            require(folded not in {n.casefold() for n in names}, 'FIELD_CONFLICT',
                    'Output name collides with source or generated field', field_role='attribute')
            names.append(name)
            d=ogr.FieldDefn(name,typ)
            d.SetSubType(subtype)
            definitions.append(d)
        def copy_fields(source, selected, prefix=''):
            require(isinstance(selected,list) and len(selected)==len(set(selected)),'FIELD_CONFLICT','Explicit unique source field list required',
                    reason='DUPLICATE', field_role='attribute')
            for n in selected:
                require(n in source['names'],'FIELD','Source field does not exist', field_role='attribute')
                d=source['fields'][source['names'].index(n)]
                add(prefix+n,d.GetType(),d.GetSubType())
        copy_fields(a, r['group_by'] if grouped else a['names'])
        if not grouped:
            for n,t in [('a_fid',ogr.OFTInteger64),('a_layer',ogr.OFTString),('a_sha256',ogr.OFTString)]:add(n,t)
        if r['mode']=='relation_join':
            for n,t in [('b_fid',ogr.OFTInteger64),('b_layer',ogr.OFTString),('b_sha256',ogr.OFTString)]:add(n,t)
            copy_fields(b,r['b_fields'],r['b_prefix'])
        else:
            add('match_count',ogr.OFTInteger64)
            for s in r.get('aggregates',[]):
                require(s['b_field'] in b['names'],'FIELD','Aggregate B field does not exist', field_role='attribute')
                d=b['fields'][b['names'].index(s['b_field'])]
                require(d.GetType() in (ogr.OFTInteger,ogr.OFTInteger64,ogr.OFTReal) and d.GetSubType()!=ogr.OFSTBoolean,'FIELD_TYPE','Aggregate requires numeric B field')
                t=ogr.OFTReal if s['reducer']=='mean' or d.GetType()==ogr.OFTReal else ogr.OFTInteger64
                add(s['output_field'],t)
                add(s['output_field']+'_valid_value_count',ogr.OFTInteger64)
        require(len(names)<=self.r['maxFields'],'RESOURCE_LIMIT','Output fields exceed configured budget')
        return names,definitions

    def matches(self, a, b, independent=False):
        """No whole relation materialization; candidates are charged before evaluation."""
        if independent:
            # Build a separate envelope filter from OGR's own full scan. Never trust
            # a missing or stale GeoPackage RTree to exclude a QC candidate.
            method={'intersects':'Intersects','within':'Within','contains':'Contains','touches':'Touches','overlaps':'Overlaps','crosses':'Crosses'}
            layer=b['layer']
            layer.ResetReading()
            db=sqlite3.connect(':memory:')
            try:
                db.execute('CREATE VIRTUAL TABLE boxes USING rtree(fid,x0,x1,y0,y1)')
                for f in layer:
                    self.check()
                    g=f.GetGeometryRef()
                    if g is not None and not g.IsEmpty():
                        db.execute('INSERT INTO boxes VALUES(?,?,?,?,?)',(f.GetFID(),*g.GetEnvelope()))
                for ar in self.records(a,'a'):
                    matches=[]
                    if ar['q'] is not None:
                        ag=ogr.CreateGeometryFromWkb(ar['wkb'])
                        bounds=ag.GetEnvelope()
                        for fid, in db.execute('SELECT fid FROM boxes WHERE x1>=? AND x0<=? AND y1>=? AND y0<=?',bounds):
                            self.candidate(True)
                            feature=layer.GetFeature(fid)
                            require(feature is not None and feature.GetFID()==fid,'QC','Unstable OGR feature reference')
                            bg=feature.GetGeometryRef()
                            # Mutual Within tests topological equality regardless of vertex order.
                            hit=(ag.Within(bg) and bg.Within(ag)) if self.r['predicate']=='equals' else getattr(ag,method[self.r['predicate']])(bg)
                            if hit:
                                require(self.qc_pairs<self.budgets['max_pairs'],'RESOURCE_LIMIT','Independent pair limit reached before materialization')
                                self.qc_pairs+=1
                                matches.append(fid)
                    yield ar,sorted(matches)
            finally:
                db.close()
            return
        index=QgsSpatialIndex()
        by_id=b['records']
        for br in by_id.values():
            if br['q'] is not None:
                feature=QgsFeature(br['fid']);feature.setGeometry(br['q'])
                require(index.addFeature(feature),'BACKEND_FAILED','QGIS index insert failed')
        for ar in self.records(a,'a'):
            matches=[]
            if ar['q'] is not None:
                # A single returned bbox list is bounded by max_input_features.
                candidates=index.intersects(ar['q'].boundingBox())
                for fid in sorted(set(candidates)):
                    self.candidate()
                    ag=ar['q'];bg=by_id[fid]['q']
                    result=ag.isGeosEqual(bg) if self.r['predicate']=='equals' else getattr(ag,self.r['predicate'])(bg)
                    require(not ag.lastError() and not bg.lastError(),'BACKEND_FAILED','Exact QGIS predicate failed')
                    if result:
                        require(self.pairs<self.budgets['max_pairs'],'RESOURCE_LIMIT','Matched pair limit reached before materialization')
                        self.pairs+=1;matches.append(fid)
            if not matches:self.unmatched+=1
            yield ar,matches

    def rows_for(self,a,b,independent=False):
        r=self.r;by_id=b['records']
        def ref(side,f):return [f['fid'],r[side]['layer'],self.hashes[side]] if f else [None,None,None]
        def aggregate(acc,ids):
            acc[0]+=len(ids)
            for j,s in enumerate(r.get('aggregates',[])):
                idx=b['names'].index(s['b_field']);state=acc[j+1]
                for fid in ids:
                    v=by_id[fid]['values'][idx]
                    if v is None:continue
                    state[0]+=1
                    reducer=s['reducer']
                    if state[1] is None:state[1]=v
                    elif reducer in ('sum','mean'):state[1]+=v
                    elif reducer=='min':state[1]=min(state[1],v)
                    else:state[1]=max(state[1],v)
                    require(not isinstance(state[1],float) or math.isfinite(state[1]),'OVERFLOW','Nonfinite aggregate')
                    require(not isinstance(state[1],int) or -(2**63)<=state[1]<2**63,'OVERFLOW','Aggregate exceeds signed 64-bit range')
                    if reducer=='mean' and isinstance(state[1],int):require(abs(state[1])<=2**53,'OVERFLOW','Mean numerator cannot be represented exactly as double')
        def fresh():return [0]+[[0,None] for _ in r.get('aggregates',[])]
        def finish(acc):
            out=[acc[0]]
            for s,(n,v) in zip(r.get('aggregates',[]),acc[1:]):out.extend([v/n if n and s['reducer']=='mean' else v,n])
            return out
        groups={}
        for ar,ids in self.matches(a,b,independent):
            self.check()
            base=ar['values']+ref('a',ar)
            if r['mode']=='relation_join':
                for fid in ids or ([None] if r['join_type']=='left' else []):
                    br=by_id.get(fid)
                    attrs=[br['values'][b['names'].index(n)] if br else None for n in r['b_fields']]
                    yield ar['wkb'],base+ref('b',br)+attrs
            elif 'group_by' in r:
                key=tuple(ar['values'][a['names'].index(n)] for n in r['group_by'])
                if key not in groups:
                    require(len(groups)<self.budgets['max_output_rows'],'RESOURCE_LIMIT','Group row budget reached')
                    require((len(groups)+1)*(1+len(r['aggregates'])) <= 500000,
                            'RESOURCE_LIMIT', 'Grouped accumulator budget exceeded')
                    groups[key]=fresh()
                aggregate(groups[key],ids)
            else:
                acc=fresh();aggregate(acc,ids)
                yield ar['wkb'],base+finish(acc)
        for key,acc in groups.items():yield None,list(key)+finish(acc)

    def execute(self):
        self.validate();a=self.source('a');b=self.source('b')
        require(a['srs'].IsSame(b['srs']) and a['srs'].ExportToWkt()==b['srs'].ExportToWkt(), 'CRS_MISMATCH',
                'Input CRS definitions differ. Reproject the inputs to a common CRS before spatial joining, then retry.',
                reason='MISMATCH', field_role='crs')
        names,fields=self.schema(a,b)
        if self.r['mode']=='relation_count' or self.r['mode']=='relation_aggregate' and 'group_by' not in self.r or self.r['mode']=='relation_join' and self.r['join_type']=='left':
            require(a['count']<=self.budgets['max_output_rows'],'RESOURCE_LIMIT','Predictable per-A/left minimum exceeds row budget')
        if self.r['action']=='relate':
            require(not os.path.lexists(self.r['output']),'OUTPUT_EXISTS','Private output already exists')
            require(self.budgets['max_bytes']>=65536,'RESOURCE_LIMIT','Byte budget cannot hold a valid GeoPackage')
            soft,hard=resource.getrlimit(resource.RLIMIT_FSIZE)
            resource.setrlimit(resource.RLIMIT_FSIZE,(min(self.budgets['max_bytes'],soft) if soft!=-1 else self.budgets['max_bytes'],hard))
            ds=ogr.GetDriverByName('GPKG').CreateDataSource(self.r['output'])


            ds.ExecuteSQL('PRAGMA journal_mode=OFF')
            layer=ds.CreateLayer('relations',srs=None if 'group_by' in self.r else a['srs'],geom_type=ogr.wkbNone if 'group_by' in self.r else a['type'],options=['SPATIAL_INDEX=NO'])
            for d in fields:require(layer.CreateField(d)==0,'WRITE','Cannot create exact output field')
            layer.StartTransaction()
            for wkb,values in self.rows_for(a,b):
                self.check()
                require(self.rows<self.budgets['max_output_rows'],'RESOURCE_LIMIT','Output row budget reached before creation')
                f=ogr.Feature(layer.GetLayerDefn())
                for i,v in enumerate(values):
                    if v is None:f.SetFieldNull(i)
                    else:f.SetField(i,v)
                if wkb is not None:f.SetGeometry(ogr.CreateGeometryFromWkb(wkb))
                require(layer.CreateFeature(f)==0,'WRITE','Output row creation failed')
                self.rows+=1
                if self.rows%1024==0:
                    layer.CommitTransaction()
                    self.check()
                    layer.StartTransaction()
            layer.CommitTransaction()
            ds.FlushCache();layer=None;ds=None;self.check()
        qc=self.readback(a,b,names,fields)
        return {'success':True,'status':'SUCCEEDED','tool':'spatial.relate','plugin':'gis-vector-spatial-join','variant':'qgis','mode':self.r['mode'],'predicate':self.r['predicate'],
                'engine':versions(),'crs':{'wkt':a['srs'].ExportToWkt(),'axisMapping':a['srs'].GetDataAxisToSRSAxisMapping(),'units':a['srs'].GetAngularUnitsName() if a['srs'].IsGeographic() else a['srs'].GetLinearUnitsName(),'dimensions':'XY'},
                'field_mapping':names,'schema':[{'name':d.GetName(),'type':d.GetFieldTypeName(d.GetType()),'subtype':d.GetSubType()} for d in fields],
                'metrics':{'a':a['count'],'b':b['count'],'pairs':self.pairs if self.r['action']=='relate' else self.qc_pairs,'unmatched_a':self.unmatched if self.r['action']=='relate' else None,'output_rows':self.rows,'candidate_work':self.candidates,'qc_candidate_work':self.qc_candidates,'empty_or_null':self.empty},
                'budgets':self.budgets,'output':{'layer':'relations','featureCount':self.rows,'geometry': 'none' if 'group_by' in self.r else ogr.GeometryTypeToName(a['type'])},'qc':qc,
                'limitations':['Bounded relational correctness; no general scientific certification','QGIS/Qt/GDAL/GEOS/PROJ are external platform dependencies','Windows UNVERIFIED']}

    def readback(self,a,b,names,fields):
        ds=ogr.Open(self.r['output'],0);require(ds is not None,'QC','Cannot reopen output')
        layer=ds.GetLayerByName('relations');require(layer is not None,'QC','Missing output layer')
        d=layer.GetLayerDefn()
        require(d.GetFieldCount()==len(fields),'QC','Output schema length mismatch')
        for i,expected in enumerate(fields):
            actual=d.GetFieldDefn(i)
            require((actual.GetName(),actual.GetType(),actual.GetSubType())==(expected.GetName(),expected.GetType(),expected.GetSubType()),'QC','Output field name or type changed')
        require(layer.GetGeomType()==(ogr.wkbNone if 'group_by' in self.r else a['type']),'QC','Output geometry type changed')
        if 'group_by' not in self.r:require(layer.GetSpatialRef().IsSame(a['srs']),'QC','Output CRS changed')
        n=0
        for wkb,values in self.rows_for(a,b,True):
            self.check();f=layer.GetNextFeature();require(f is not None,'QC','Output omitted relation row')
            actual=[null_value(f,i) for i in range(len(fields))]
            require(actual==values,'QC','Output attributes or pair values differ from independent OGR relations')
            geom=f.GetGeometryRef()
            require((None if geom is None else bytes(geom.ExportToWkb()))==wkb,'QC','A geometry changed')
            n+=1
        require(layer.GetNextFeature() is None,'QC','Extra output relation rows')
        self.rows=n
        if self.r['action']=='relate':require(self.pairs==self.qc_pairs,'QC','Pair count differs from independent relations')
        return {'readbackPassed':True,'fieldSchemaMatches':True,'featureCountMatches':True,'geometryPreserved':True,'pairOracle':'independent envelope-filtered OGR/GEOS predicates and full row readback','rows':n}


def versions():
    return {'name':'QGIS','qgis':Qgis.QGIS_VERSION,'gdal':gdal.VersionInfo('RELEASE_NAME'),'geos':Qgis.geosVersion(),
            'ogrGeos':f'{ogr.GetGEOSVersionMajor()}.{ogr.GetGEOSVersionMinor()}.{ogr.GetGEOSVersionMicro()}',
            'proj':f'{osr.GetPROJVersionMajor()}.{osr.GetPROJVersionMinor()}.{osr.GetPROJVersionMicro()}',
            'index':'QgsSpatialIndex','exact':'QgsGeometry directed predicates','helperSha256':digest(__file__),'networkEnabled':False}


def main():
    app=None
    try:
        os.umask(0o077)
        request=json.loads(sys.stdin.read(65537));require(isinstance(request,dict),'SCHEMA','Request must be object')
        os.environ['QT_QPA_PLATFORM']='offscreen'
        app=QgsApplication([],False);app.initQgis()
        if request.get('action')=='probe':result=versions()
        else:result=Work(request).execute()
        print(json.dumps(result,allow_nan=False,separators=(',',':')))
        return 0
    except Refusal as error:
        print(json.dumps({'error': error.diagnostic}))
        return 1
    except json.JSONDecodeError:
        print(json.dumps({'error': {'code': 'INVALID_INPUT', 'phase': 'input', 'reason': 'INVALID'}}))
        return 1
    except Exception:
        print(json.dumps({'error': {'code': 'BACKEND_FAILED', 'phase': 'execute', 'reason': 'FAILED'}}))
        return 1
    finally:
        if app is not None:app.exitQgis()


if __name__=='__main__':raise SystemExit(main())

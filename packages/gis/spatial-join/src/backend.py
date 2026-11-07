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
import sys
import time
from osgeo import gdal, ogr, osr
from qgis.core import Qgis, QgsApplication, QgsFeature, QgsGeometry, QgsSpatialIndex, QgsWkbTypes


gdal.UseExceptions()
ogr.UseExceptions()


class Refusal(Exception):
    """Stable worker error; never a successful partial result."""
    def __init__(self, code, message):
        self.code = code
        super().__init__(message)


def require(condition, code, message):
    if not condition:
        raise Refusal(code, message)


def digest(path):
    with open(path, 'rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def safe_name(value):
    return isinstance(value, str) and re.fullmatch(r'[A-Za-z][A-Za-z0-9_]{0,62}', value) is not None


def null_value(feature, i):
    return feature.GetField(i) if feature.IsFieldSetAndNotNull(i) else None


class Work:
    """One finite relation, including independent QC work under the same budget."""
    def __init__(self, request):
        self.r = request
        self.budgets = request['budgets']
        self.started = time.monotonic()
        self.candidates = request.get('prior_candidates',0)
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

    def candidate(self):
        self.candidates += 1
        require(self.candidates <= self.budgets['max_candidates'], 'RESOURCE_LIMIT', 'Candidate plus independent QC work exceeds budget')
        self.check()

    def validate(self):
        r = self.r
        require(r.get('mode') in ('relation_join', 'relation_count', 'relation_aggregate'), 'SCHEMA', 'Select a relation mode')
        require(r.get('predicate') in ('intersects','within','contains','touches','overlaps','crosses','equals'), 'SCHEMA', 'Select a supported directed predicate')
        keys = set(r)
        common = {'a','b','mode','predicate','output','limits','action','budgets','maxFields','identityChannel','prior_candidates'}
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
                require(isinstance(spec,dict) and set(spec)=={'b_field','reducer','output_field'} and spec['reducer'] in ('sum','mean','min','max') and safe_name(spec['output_field']), 'SCHEMA', 'Use explicit reducer, b_field and output_field')

    def source(self, side):
        ref = self.r[side]
        ds = ogr.Open(ref['input'],0)
        require(ds is not None and ds.GetDriver().GetName()=='GPKG','INPUT','Only single-file GeoPackage inputs are supported')
        layer = ds.GetLayerByName(ref['layer'])
        require(layer is not None, 'LAYER', 'Selected source layer does not exist')
        count = layer.GetFeatureCount()
        require(0<=count<=self.budgets['max_input_features'], 'RESOURCE_LIMIT', 'Source feature count exceeds budget')
        srs = layer.GetSpatialRef()
        require(srs is not None and srs.Validate()==0 and bool(srs.ExportToWkt()), 'CRS', 'Every source must declare a valid CRS')
        typ = layer.GetGeomType()
        allowed = (ogr.wkbPoint,ogr.wkbMultiPoint,ogr.wkbLineString,ogr.wkbMultiLineString,ogr.wkbPolygon,ogr.wkbMultiPolygon)
        require(typ in allowed,'GEOMETRY','Only simple 2D declared geometry types are supported')
        definition = layer.GetLayerDefn()
        fields = [definition.GetFieldDefn(i) for i in range(definition.GetFieldCount())]
        require(len(fields)<=self.r['maxFields'], 'RESOURCE_LIMIT', 'Too many source fields')
        names = [f.GetName() for f in fields]
        require(all(safe_name(n) for n in names) and len({n.lower() for n in names})==len(names), 'FIELD_CONFLICT', 'Source field names must be safe and case-insensitively unique')
        scalar_types = (ogr.OFTInteger,ogr.OFTInteger64,ogr.OFTReal,ogr.OFTString,ogr.OFTDate,ogr.OFTDateTime)
        require(all(f.GetType() in scalar_types for f in fields), 'FIELD_TYPE', 'Unsupported source field type')
        records = []
        ids = set()
        for f in layer:
            self.check()
            fid = f.GetFID()
            require(fid>=0 and fid not in ids,'IDENTITY','Source fids must be stable and unique')
            ids.add(fid)
            geom = f.GetGeometryRef()
            q = None
            wkb = None
            if geom is not None:
                require(geom.GetGeometryType() in allowed, 'GEOMETRY', 'Z/M/curved and collection geometries are unsupported')
                wkb = bytes(geom.ExportToWkb())
                if not geom.IsEmpty():
                    q = QgsGeometry()
                    q.fromWkb(wkb)
                    require(not q.isNull(), 'GEOMETRY', 'Unreadable source geometry')
                    require(q.isGeosValid() and q.isSimple() and not q.lastError(), 'GEOMETRY', 'Invalid nonempty geometry; repair explicitly before relating')
            if q is None:
                self.empty[side] += 1
            values = [null_value(f,i) for i in range(len(fields))]
            require(all(not isinstance(v,float) or math.isfinite(v) for v in values),'NUMERIC','Nonfinite source attribute')
            records.append({'fid':fid,'wkb':wkb,'q':q,'values':values})
            require(len(records)<=self.budgets['max_input_features'],'RESOURCE_LIMIT','Source grew past feature limit')
        require(len(records)==count,'INPUT_CHANGED','Snapshot count changed')
        return {'ds':ds,'layer':layer,'srs':srs.Clone(),'type':typ,'fields':fields,'names':names,'records':sorted(records,key=lambda f:f['fid'])}

    def schema(self, a, b):
        r=self.r
        grouped='group_by' in r
        names=[]
        definitions=[]
        def add(name,typ,subtype=ogr.OFSTNone):
            require(safe_name(name) and name.lower() not in {'fid','geom','geometry'} and name.lower() not in {n.lower() for n in names},'FIELD_CONFLICT','Output name collides with source, generated or reserved field')
            names.append(name)
            d=ogr.FieldDefn(name,typ)
            d.SetSubType(subtype)
            definitions.append(d)
        def copy_fields(source, selected, prefix=''):
            require(isinstance(selected,list) and len(selected)==len(set(selected)),'FIELD_CONFLICT','Explicit unique source field list required')
            for n in selected:
                require(n in source['names'],'FIELD','Source field does not exist')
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
                require(s['b_field'] in b['names'],'FIELD','Aggregate B field does not exist')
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
            # Complete all-pairs QC charges every B, including bbox false positives.
            method={'intersects':'Intersects','within':'Within','contains':'Contains','touches':'Touches','overlaps':'Overlaps','crosses':'Crosses'}
            for ar in a['records']:
                matches=[]
                if ar['q'] is not None:
                    ag=ogr.CreateGeometryFromWkb(ar['wkb'])
                    for br in b['records']:
                        self.candidate()
                        if br['q'] is None:continue
                        bg=ogr.CreateGeometryFromWkb(br['wkb'])
                        # OGR Equals compares coordinate order; mutual Within is topological equality.
                        hit=(ag.Within(bg) and bg.Within(ag)) if self.r['predicate']=='equals' else getattr(ag,method[self.r['predicate']])(bg)
                        if hit:
                            require(self.qc_pairs<self.budgets['max_pairs'],'RESOURCE_LIMIT','Independent pair limit reached before materialization')
                            self.qc_pairs+=1
                            matches.append(br['fid'])
                yield ar,matches
            return
        index=QgsSpatialIndex()
        by_id={f['fid']:f for f in b['records']}
        for br in b['records']:
            if br['q'] is not None:
                feature=QgsFeature(br['fid']);feature.setGeometry(br['q'])
                require(index.addFeature(feature),'BACKEND','QGIS index insert failed')
        for ar in a['records']:
            matches=[]
            if ar['q'] is not None:
                # A single returned bbox list is bounded by max_input_features.
                candidates=index.intersects(ar['q'].boundingBox())
                for fid in sorted(set(candidates)):
                    self.candidate()
                    ag=ar['q'];bg=by_id[fid]['q']
                    result=ag.isGeosEqual(bg) if self.r['predicate']=='equals' else getattr(ag,self.r['predicate'])(bg)
                    require(not ag.lastError() and not bg.lastError(),'BACKEND','Exact QGIS predicate failed')
                    if result:
                        require(self.pairs<self.budgets['max_pairs'],'RESOURCE_LIMIT','Matched pair limit reached before materialization')
                        self.pairs+=1;matches.append(fid)
            if not matches:self.unmatched+=1
            yield ar,matches

    def rows_for(self,a,b,independent=False):
        r=self.r;by_id={f['fid']:f for f in b['records']}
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
                    groups[key]=fresh()
                aggregate(groups[key],ids)
            else:
                acc=fresh();aggregate(acc,ids)
                yield ar['wkb'],base+finish(acc)
        for key,acc in groups.items():yield None,list(key)+finish(acc)

    def execute(self):
        self.validate();a=self.source('a');b=self.source('b')
        require(a['srs'].IsSame(b['srs']) and a['srs'].ExportToWkt()==b['srs'].ExportToWkt(),'CRS_MISMATCH','Sources must declare the same CRS; reproject explicitly')
        names,fields=self.schema(a,b)
        if self.r['mode']=='relation_count' or self.r['mode']=='relation_aggregate' and 'group_by' not in self.r or self.r['mode']=='relation_join' and self.r['join_type']=='left':
            require(len(a['records'])<=self.budgets['max_output_rows'],'RESOURCE_LIMIT','Predictable per-A/left minimum exceeds row budget')
        if self.r['action']=='relate':
            require(not os.path.lexists(self.r['output']),'OUTPUT_EXISTS','Private output already exists')
            require(self.budgets['max_bytes']>=65536,'RESOURCE_LIMIT','Byte budget cannot hold a valid GeoPackage')
            soft,hard=resource.getrlimit(resource.RLIMIT_FSIZE)
            resource.setrlimit(resource.RLIMIT_FSIZE,(min(self.budgets['max_bytes'],soft) if soft!=-1 else self.budgets['max_bytes'],hard))
            ds=ogr.GetDriverByName('GPKG').CreateDataSource(self.r['output'])
            st=os.stat(self.r['output'])
            Path(self.r['identityChannel']).write_text(json.dumps({'dev':st.st_dev,'ino':st.st_ino}))
            ds.ExecuteSQL('PRAGMA journal_mode=OFF')
            layer=ds.CreateLayer('relations',srs=None if 'group_by' in self.r else a['srs'],geom_type=ogr.wkbNone if 'group_by' in self.r else a['type'],options=['SPATIAL_INDEX=NO'])
            for d in fields:require(layer.CreateField(d)==0,'WRITE','Cannot create exact output field')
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
                if self.rows%32==0:ds.FlushCache();self.check()
            ds.FlushCache();layer=None;ds=None;self.check()
        qc=self.readback(a,b,names,fields)
        return {'success':True,'status':'SUCCEEDED','tool':'spatial.relate','plugin':'gis-vector-spatial-join','variant':'qgis','mode':self.r['mode'],'predicate':self.r['predicate'],
                'engine':versions(),'crs':{'wkt':a['srs'].ExportToWkt(),'axisMapping':a['srs'].GetDataAxisToSRSAxisMapping(),'units':a['srs'].GetAngularUnitsName() if a['srs'].IsGeographic() else a['srs'].GetLinearUnitsName(),'dimensions':'XY'},
                'field_mapping':names,'schema':[{'name':d.GetName(),'type':d.GetFieldTypeName(d.GetType()),'subtype':d.GetSubType()} for d in fields],
                'metrics':{'a':len(a['records']),'b':len(b['records']),'pairs':self.pairs if self.r['action']=='relate' else self.qc_pairs,'unmatched_a':self.unmatched if self.r['action']=='relate' else None,'output_rows':self.rows,'candidate_work':self.candidates,'empty_or_null':self.empty},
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
        return {'readbackPassed':True,'fieldSchemaMatches':True,'featureCountMatches':True,'geometryPreserved':True,'pairOracle':'independent complete all-pairs OGR/GEOS predicates and full row readback','rows':n}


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
        print(json.dumps({'error':{'code':error.code,'message':str(error)}}));return 1
    except Exception:
        print(json.dumps({'error':{'code':'BACKEND','message':'QGIS/OGR operation failed; inspect approved runtime and input types'}}));return 1
    finally:
        if app is not None:app.exitQgis()


if __name__=='__main__':raise SystemExit(main())

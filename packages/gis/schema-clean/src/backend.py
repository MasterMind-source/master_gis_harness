"""Bounded OGR operations on private snapshots; no expressions or SQL."""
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
gdal.SetConfigOption('OGR_SQLITE_LOAD_EXTENSIONS', '')
gdal.SetConfigOption('GDAL_PAM_ENABLED', 'NO')
osr.SetPROJEnableNetwork(False)
TYPES={'string':ogr.OFTString,'integer':ogr.OFTInteger64,'real':ogr.OFTReal,'boolean':ogr.OFTInteger,'date':ogr.OFTDate}
GEOMS=dict(zip(('Point','MultiPoint','LineString','MultiLineString','Polygon','MultiPolygon'),(ogr.wkbPoint,ogr.wkbMultiPoint,ogr.wkbLineString,ogr.wkbMultiLineString,ogr.wkbPolygon,ogr.wkbMultiPolygon)))
class Refusal(Exception):
    def __init__(self,code,message):
        self.code,self.message=code,message
        super().__init__(message)
def fail(code,message): raise Refusal(code,message)
def exact(obj,required,optional=()):
    if not isinstance(obj,dict) or not set(required)<=set(obj) or set(obj)-set(required)-set(optional): fail('SCHEMA','Missing or unused parameters')
def name(v):
    if not isinstance(v,str) or not re.fullmatch('[A-Za-z][A-Za-z0-9_]{0,62}',v) or v.lower().startswith(('gpkg_','sqlite_')): fail('SCHEMA','Names require a letter and up to 62 ASCII letters, digits or underscores')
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
def load(q,path,layer):
    if gdal.VersionInfo('RELEASE_NAME')!='3.11.5':fail('NOT_READY','Approved GDAL 3.11.5 required')
    try:ds=gdal.OpenEx(path,gdal.OF_VECTOR|gdal.OF_READONLY,allowed_drivers=['GPKG'])
    except RuntimeError:fail('FORMAT','Readable GeoPackage required')
    if ds is None:fail('FORMAT','Readable GeoPackage required')
    l=ds.GetLayerByName(name(layer))
    if l is None:fail('LAYER','Explicit layer missing')
    d=l.GetLayerDefn()
    if d.GetFieldCount()>q['maxFields']:fail('LIMIT','Field budget exceeded')
    fs=[{'name':d.GetFieldDefn(i).GetName(),'type':field_type(d.GetFieldDefn(i)),'nullable':bool(d.GetFieldDefn(i).IsNullable())} for i in range(d.GetFieldCount())]
    if len({f['name'].lower() for f in fs})!=len(fs) or any(f['type']=='unsupported' for f in fs):fail('SCHEMA','Unsupported or conflicting source fields')
    count=l.GetFeatureCount()
    if not 0<=count<=q['maxFeatures']:fail('LIMIT','Feature budget exceeded')
    s=l.GetSpatialRef()
    if s is None or not s.GetAuthorityCode(None) or s.GetName()=='Undefined geographic SRS':fail('SCHEMA','Missing CRS; no inference permitted')
    if l.GetGeomType() not in GEOMS.values():fail('SCHEMA','Supported 2D geometry layer required')
    return ds,l,fs,count
def geometry(f,ordinal):
    g=f.GetGeometryRef()
    if g is None or g.IsEmpty() or g.Is3D() or g.IsMeasured() or g.GetGeometryType() not in GEOMS.values():fail('SCHEMA',f'Feature {ordinal}: nonempty supported 2D geometry required')
    return bytes(g.ExportToWkb())
def engine():return {'backend':'GDAL/OGR','gdal':gdal.VersionInfo('RELEASE_NAME'),'proj':'.'.join(str(v) for v in (osr.GetPROJVersionMajor(),osr.GetPROJVersionMinor(),osr.GetPROJVersionMicro())),'pythonVersion':sys.version.split()[0],'helperSha256':hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),'networkEnabled':False,'qgis':'not used'}
def validate(q):
    ds,l,fs,count=load(q,q['input'],q['layer']);s=l.GetSpatialRef();schema=q['schema'];exact(schema,(),('geometryType','crs','requiredFields','valueRules'))
    findings=[];geof=[];lookup={f['name']:f for f in fs};required=schema.get('requiredFields',[]);rules=schema.get('valueRules',[])
    if not isinstance(required,list) or len(required)>q['maxFields'] or not isinstance(rules,list) or len(rules)>q['maxFields']:fail('LIMIT','Schema budget exceeded')
    seen=set()
    for r in required:
        exact(r,('name','type'),('nullable',));name(r['name'])
        if r['name'] in seen or r['type'] not in TYPES or 'nullable' in r and type(r['nullable']) is not bool:fail('SCHEMA','Invalid required field')
        seen.add(r['name']);f=lookup.get(r['name'])
        if f is None or f['type']!=r['type']:findings.append({'field':r['name'],'kind':'missing_or_type','expected':r['type']})
    if 'geometryType' in schema:
        if schema['geometryType'] not in GEOMS:fail('SCHEMA','Unsupported geometryType')
        if l.GetGeomType()!=GEOMS[schema['geometryType']]:geof.append({'kind':'layer_type','expected':schema['geometryType']})
    if 'crs' in schema:
        if type(schema['crs']) is not str or not re.fullmatch('EPSG:[1-9][0-9]{0,5}',schema['crs']):fail('SCHEMA','Explicit EPSG CRS required')
        expected=osr.SpatialReference();expected.ImportFromEPSG(int(schema['crs'][5:]));expected.SetAxisMappingStrategy(s.GetAxisMappingStrategy())
        if not s.IsSame(expected):findings.append({'kind':'crs_mismatch','expected':schema['crs']})
    seen=set();counts=[]
    for i,r in enumerate(rules):
        exact(r,('field','kind'),('allowed','min','max'));key=r['field'];kind=r['kind']
        if key not in lookup or key in seen:fail('SCHEMA','Rule field must exist and be unique')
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
                except Refusal:fail('SCHEMA','Allowed scalar not representable')
                if not same(v,cv):fail('SCHEMA','Allowed scalar must use field type')
        else:fail('SCHEMA','Unsupported rule kind; pattern forbidden')
        counts.append({'rule':i,'field':key,'kind':kind,'passed':0,'failed':0,'nulls':0})
    checked=0;nulls={r['name']:0 for r in required if r.get('nullable') is False and r['name'] in lookup}
    for f in l:
        checked+=1
        if checked>q['maxFeatures']:fail('LIMIT','Feature budget exceeded')
        try:geometry(f,checked)
        except Refusal:
            if len(geof)<100:geof.append({'feature':checked,'kind':'empty_or_dimension'})
        for key in nulls:
            if f.GetField(key) is None:nulls[key]+=1
        for r,c in zip(rules,counts):
            v=value(f,l.GetLayerDefn().GetFieldIndex(r['field']),lookup[r['field']]['type']);c['nulls']+=v is None
            passed=v is not None if r['kind']=='not_null' else any(same(v,a) for a in r['allowed']) if r['kind']=='allowed_values' else type(v) in (int,float) and math.isfinite(v) and r.get('min',-math.inf)<=v<=r.get('max',math.inf)
            c['passed' if passed else 'failed']+=1
    if checked!=count:fail('QC','Feature count changed')
    findings.extend({'field':key,'kind':'nullability','failed':n} for key,n in nulls.items() if n)
    return {'success':True,'tool':'dataset.schema_validate','source':{'layer':q['layer']},'schemaReport':{'checkedFeatures':checked,'fields':fs,'crs':s.ExportToWkt(),'coordinateUnit':s.GetAngularUnitsName() if s.IsGeographic() else s.GetLinearUnitsName(),'geometryType':ogr.GeometryTypeToName(l.GetGeomType()),'fieldFindings':findings,'geometryFindings':geof,'ruleCounts':counts},'warnings':['Structure does not certify topology, position or business meaning.'],'validationStatus':'failed' if findings or geof or any(c['failed'] for c in counts) else 'passed','engine':engine()}
def cleaning_plan(q,fs):
    maps=q['fieldMap'];rules=q['valueRules'];lookup={f['name']:f for f in fs}
    if q['onInvalid'] not in ('fail','quarantine') or not isinstance(maps,list) or not 1<=len(maps)<=q['maxFields'] or not isinstance(rules,list) or len(rules)>q['maxFields']:fail('SCHEMA','Explicit bounded mapping, rules and invalid policy required')
    targets=set()
    for m in maps:
        exact(m,('source','target','type','nullable'));name(m['target'])
        if m['source'] not in lookup or m['target'].lower() in targets or m['target'].lower() in ('fid','geom') or m['type'] not in TYPES or type(m['nullable']) is not bool:fail('SCHEMA','Invalid or conflicting field mapping')
        targets.add(m['target'].lower())
    for r in rules:
        if not isinstance(r,dict) or r.get('field') not in [m['target'] for m in maps]:fail('SCHEMA','Rule must name mapped target field')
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
def mapped(f,maps,rules,fs,ordinal,report=None):
    vals=[]
    for m in maps:
        index=next(i for i,s in enumerate(fs) if s['name']==m['source']);v=value(f,index,fs[index]['type']);original=v
        location='Feature '+str(ordinal)+', field '+m['target']
        c=report['fields'][m['target']] if report is not None else None
        if c is not None:c['attempted']+=1;c['unattempted']-=1
        try:
            for i,r in enumerate(rules):
                if r['field']!=m['target']:continue
                old=v;op=r['operation'];rc=report['rules'][i] if report is not None else None
                if rc is not None:rc['attempted']+=1;rc['applied']+=1;rc['unattempted']-=1
                try:
                    if op in ('trim','change_case'):
                        if v is not None and type(v) is not str:fail('VALUE',location+', rule '+str(i)+': string required')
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
            except Refusal:fail('VALUE',location+': lossless conversion failed')
            if v is None and not m['nullable']:fail('VALUE',location+': null forbidden')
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
    ds,l,fs,count=load(q,q['input'],q['layer']);maps,rules=cleaning_plan(q,fs);layername=name(q.get('outputLayer','cleaned'))
    if layername.lower()=='quarantine':fail('SCHEMA','outputLayer conflicts with quarantine')
    report={'counterScope':'Attempted operations across all source records, including quarantined records; QC replay excluded','converted':0,'nullified':0,'rejected':0,'quarantined':0,'fields':{m['target']:{'source':m['source'],'type':m['type'],'attempted':0,'unattempted':count,'passed':0,'failed':0,'nulls':0,'changed':0,'converted':0,'nullified':0} for m in maps},'rules':[dict(r,order=i,attempted=0,unattempted=count,applied=0,passed=0,failed=0,changed=0,nullified=0) for i,r in enumerate(rules)],'issues':[]}
    out=None
    if q['mode']=='clean':
        # The Host owns the private parent; final publication uses exclusive link creation.
        if os.path.lexists(q['output']):fail('OUTPUT_EXISTS','Private output already exists')
        out=ogr.GetDriverByName('GPKG').CreateDataSource(q['output'])
        identity=os.stat(q['output'],follow_symlinks=False)
        with open(q['identityChannel'],'w') as channel:json.dump({'dev':identity.st_dev,'ino':identity.st_ino},channel);channel.flush()
        dest=out.CreateLayer(layername,l.GetSpatialRef(),l.GetGeomType(),options=['FID=fid','GEOMETRY_NAME=geom'])
        for m in maps:
            fld=ogr.FieldDefn(m['target'],TYPES[m['type']]);fld.SetNullable(m['nullable'])
            if m['type']=='boolean':fld.SetSubType(ogr.OFSTBoolean)
            if dest.CreateField(fld)!=0:fail('SCHEMA','Target field creation failed')
        quarantine=None
        if q['onInvalid']=='quarantine':
            quarantine=out.CreateLayer('quarantine',l.GetSpatialRef(),l.GetGeomType())
            for i in range(l.GetLayerDefn().GetFieldCount()):quarantine.CreateField(l.GetLayerDefn().GetFieldDefn(i))
        out.StartTransaction()
        checked=0
        try:
            for f in l:
                checked+=1
                if checked>q['maxFeatures']:fail('LIMIT','Feature budget exceeded')
                geometry(f,checked)
                try:vals=mapped(f,maps,rules,fs,checked,report)
                except Refusal as error:
                    if error.code!='VALUE':raise
                    report['rejected']+=1
                    if q['onInvalid']=='fail':raise
                    report['quarantined']+=1
                    if len(report['issues'])<100:report['issues'].append({'feature':checked,'fid':f.GetFID(),'message':error.message})
                    qf=ogr.Feature(quarantine.GetLayerDefn());qf.SetFrom(f);qf.SetFID(f.GetFID())
                    if quarantine.CreateFeature(qf)!=0:fail('PUBLISH','Quarantine creation failed')
                    continue
                write_feature(dest,f.GetGeometryRef(),vals);report['converted']+=1
            if checked!=count:fail('QC','Input count mismatch')
            out.CommitTransaction()
        except Exception:
            out.RollbackTransaction();raise
        dest,quarantine,out=None,None,None
    # A fresh process also uses this path for independent full delivery readback.
    read,rl,rfs,rcount=load(q,q['output'],layername)
    if [dict(name=m['target'],type=m['type'],nullable=m['nullable']) for m in maps]!=rfs:fail('QC','Target field schema mismatch')
    if not l.GetSpatialRef().IsSame(rl.GetSpatialRef()) or l.GetGeomType()!=rl.GetGeomType():fail('QC','CRS or geometry type changed')
    qr=read.GetLayerByName('quarantine');qcount=qr.GetFeatureCount() if qr else 0
    if q['onInvalid']=='quarantine':
        if qr is None:fail('QC','Missing quarantine layer')
        qfields=[{'name':qr.GetLayerDefn().GetFieldDefn(i).GetName(),'type':field_type(qr.GetLayerDefn().GetFieldDefn(i)),'nullable':bool(qr.GetLayerDefn().GetFieldDefn(i).IsNullable())} for i in range(qr.GetLayerDefn().GetFieldCount())]
        if qfields!=fs or not l.GetSpatialRef().IsSame(qr.GetSpatialRef()) or l.GetGeomType()!=qr.GetGeomType():fail('QC','Quarantine structure changed')
    if read.GetLayerCount()!=(2 if q['onInvalid']=='quarantine' else 1):fail('QC','Unexpected output layers')
    l.ResetReading();rl.ResetReading()
    if qr:qr.ResetReading()
    valid=invalid=0
    for ordinal,f in enumerate(l,1):
        wkb=geometry(f,ordinal)
        try:vals=mapped(f,maps,rules,fs,ordinal)
        except Refusal as error:
            if error.code!='VALUE' or q['onInvalid']!='quarantine':raise
            other=qr.GetNextFeature();invalid+=1
            if other is None or other.GetFID()!=f.GetFID() or geometry(other,ordinal)!=wkb or any(not same(value(f,i,s['type']),value(other,i,s['type'])) for i,s in enumerate(fs)):fail('QC','Quarantine record differs from complete source record')
            continue
        other=rl.GetNextFeature();valid+=1
        if other is None or geometry(other,ordinal)!=wkb or any(not same(v,value(other,i,m['type'])) for i,(m,v) in enumerate(zip(maps,vals))):fail('QC','Readback geometry or attributes differ')
    if valid!=rcount or invalid!=qcount or valid+invalid!=count or rl.GetNextFeature() is not None or qr and qr.GetNextFeature() is not None:fail('QC','Record counts disagree')
    if q['mode']=='clean' and (report['converted']!=valid or report['quarantined']!=invalid):fail('QC','Report counts disagree')
    return {'success':True,'tool':'dataset.attributes.clean','mapping':maps,'report':report,'output':{'layer':layername,'featureCount':valid,'quarantineLayer':'quarantine' if qr else None,'quarantineCount':invalid},'qc':{'fieldSchemaMatches':True,'featureCountMatches':True,'readbackPassed':True,'geometryPreserved':True,'sourceFeatures':count,'cleanedFeatures':valid,'quarantinedFeatures':invalid,'method':'Fresh OGR reopen; per-record typed attributes and exact WKB; CRS, schema, FIDs and full quarantine records'},'engine':engine()}
def main():
    q=json.load(sys.stdin)
    if q.get('mode') not in ('validate','clean','qc'):fail('SCHEMA','Unsupported mode')
    result=validate(q) if q['mode']=='validate' else clean(q)
    print(json.dumps(result,allow_nan=False))
if __name__=='__main__':
    try:main()
    except Refusal as error:print(json.dumps({'error':{'code':error.code,'message':error.message}}));sys.exit(1)
    except Exception:print(json.dumps({'error':{'code':'NOT_READY','message':'OGR backend refused the operation; verify approved runtime and data'}}));sys.exit(1)

"""Run a bounded GRASS r.lake static connected water-level scenario."""
from contextlib import ExitStack
import hashlib, json, math, os, re, resource, subprocess, sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
from files import Refusal, Snapshot, exists, require, workspace
from publication import publish_bundle
from runtime import deny_network
TOOL='hydro.flood_scenario'; PLUGIN='gis-hydro-flood'; METHOD='GRASS r.lake 8.4.1'

def finite(v,code,msg): require(isinstance(v,(int,float)) and not isinstance(v,bool) and math.isfinite(v),code,msg)
def path_value(v,suffix):
 require(isinstance(v,str) and 0<len(v)<=1024 and v.lower().endswith(suffix) and not v.startswith('/') and not v.startswith('//') and '\\' not in v and ':' not in v and '\x00' not in v,'PATH','Use a workspace-relative path')
 require(all(part not in ('','.','..') and len(os.fsencode(part))<=255 for part in v.split('/')),'PATH','Invalid path components'); return v
def output_name(v): require(isinstance(v,str) and re.fullmatch(r'[A-Za-z][A-Za-z0-9_-]{0,80}',v),'PATH','Use a new ASCII output directory name'); return v

def local_tiff(path):
 from osgeo import gdal
 d=gdal.OpenEx(str(path),gdal.OF_RASTER|gdal.OF_READONLY,allowed_drivers=['GTiff'],sibling_files=[])
 require(d is not None and d.GetDriver().ShortName=='GTiff' and d.GetFileList()==[str(path)],'DRIVER','Expected a self-contained GeoTIFF'); return d

def read_dem(path,max_cells):
 from osgeo import gdal,osr
 import numpy as np
 d=local_tiff(path); require(d.RasterCount==1 and d.RasterXSize>=3 and d.RasterYSize>=3 and d.RasterXSize*d.RasterYSize<=max_cells,'GRID','DEM grid is outside the supported domain')
 gt=d.GetGeoTransform(); require(gt and gt[1]>0 and gt[5]==-gt[1] and gt[2]==gt[4]==0,'GRID','Use a north-up square-pixel grid')
 srs=d.GetSpatialRef(); code=srs.GetAuthorityCode(None) if srs else None; require(srs is not None and srs.IsProjected() and srs.GetAuthorityName(None)=='EPSG' and code,'CRS','Use a projected EPSG CRS')
 require(srs.GetLinearUnits()==1,'CRS','DEM horizontal units must be metres')
 band=d.GetRasterBand(1); arr=band.ReadAsArray(buf_type=gdal.GDT_Float64); valid=np.isfinite(arr); nd=band.GetNoDataValue()
 if nd is not None and math.isfinite(nd): valid &= arr!=nd
 if band.GetMaskFlags()!=gdal.GMF_ALL_VALID: valid &= band.GetMaskBand().ReadAsArray()!=0
 require(valid.any(),'NO_DATA','DEM has no valid cells')
 unit=band.GetUnitType().strip().lower(); require(unit in ('','m','meter','meters','metre','metres'),'UNITS','DEM elevation units must be metres')
 return d,arr,valid,gt,srs,int(code)

def run_grass(binary,location,args,timeout):
 env={**os.environ,'SHELL':'/bin/bash','GRASS_MESSAGE_FORMAT':'plain','GRASS_OVERWRITE':'1','PROJ_NETWORK':'OFF','GDAL_PAM_ENABLED':'NO','GDAL_DISABLE_READDIR_ON_OPEN':'EMPTY_DIR','HOME':str(location.parent.parent),'TMPDIR':str(location.parent.parent)}
 try: p=subprocess.run([binary,str(location/'PERMANENT'),'--exec',*args],env=env,cwd=str(location.parent.parent),stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,timeout=timeout,check=False)
 except FileNotFoundError as e: raise Refusal('BACKEND_UNAVAILABLE','GRASS binary is unavailable') from e
 except subprocess.TimeoutExpired as e: raise Refusal('TIMEOUT','GRASS r.lake exceeded the deployment timeout') from e
 require(p.returncode==0,'BACKEND_FAILED','GRASS r.lake failed to produce a complete scenario')

def create_location(binary,location,epsg,source,timeout):
 env={**os.environ,'SHELL':'/bin/bash','GRASS_MESSAGE_FORMAT':'plain','GRASS_OVERWRITE':'1','PROJ_NETWORK':'OFF','GDAL_PAM_ENABLED':'NO','HOME':str(location.parent.parent),'TMPDIR':str(location.parent.parent)}
 try: p=subprocess.run([binary,'-c',f'EPSG:{epsg}',str(location),'--exec','r.in.gdal',f'input={source}','output=dem','--overwrite','--quiet'],env=env,cwd=str(location.parent.parent),stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,timeout=timeout,check=False)
 except FileNotFoundError as e: raise Refusal('BACKEND_UNAVAILABLE','GRASS binary is unavailable') from e
 except subprocess.TimeoutExpired as e: raise Refusal('TIMEOUT','GRASS import exceeded timeout') from e
 require(p.returncode==0,'BACKEND_FAILED','GRASS could not import the DEM')
 run_grass(binary,location,['g.region','raster=dem','--quiet'],timeout)

def write_tiff(path,array,transform,srs,nodata,dtype,valid):
 from osgeo import gdal
 import numpy as np
 d=gdal.GetDriverByName('GTiff').Create(str(path),array.shape[1],array.shape[0],1,dtype,options=['TILED=YES','COMPRESS=DEFLATE']); require(d is not None,'BACKEND_FAILED','Could not create raster')
 d.SetGeoTransform(transform); d.SetSpatialRef(srs); b=d.GetRasterBand(1); b.SetNoDataValue(nodata); b.WriteArray(array); b.FlushCache(); d.FlushCache(); d=None
 with local_tiff(path) as q:
  require(q.GetGeoTransform()==transform and q.GetSpatialRef().IsSame(srs) and np.array_equal(q.GetRasterBand(1).ReadAsArray(),array),'QC_FAILED','Raster readback changed')
  require(np.array_equal(q.GetRasterBand(1).GetMaskBand().ReadAsArray()!=0,valid),'QC_FAILED','Raster mask readback changed')

def entry(path,exposed,media,remaining):
 size=path.stat().st_size; require(0<size<=remaining,'OUTPUT_LIMIT','Flood bundle exceeds maxOutputBytes'); return {'path':exposed,'sha256':hashlib.file_digest(path.open('rb'),'sha256').hexdigest(),'sizeBytes':size,'mediaType':media}

def execute(job,temp,versions):
 from osgeo import gdal,osr
 import numpy as np
 args,limits=job['args'],job['limits']; require(job['tool']==TOOL,'INPUT_INVALID','Unexpected flood tool')
 require(set(args)=={'model','dem','target_water_level','vertical_reference','seed','neighbourhood','mask_policy','output_dir','resource_profile'},'INPUT_INVALID','Unexpected flood parameters')
 require(args['model']=='connected_static_water_level' and args['neighbourhood']=='eight_connected' and args['mask_policy']=='preserve_dem_valid_mask' and args['resource_profile']=='deployment_default','INPUT_INVALID','Unsupported flood scenario contract')
 dem_path=path_value(args['dem'],'.tif'); output=output_name(args['output_dir']); finite(args['target_water_level'],'LEVEL_UNIT_MISMATCH','Water level must be finite')
 vr=args['vertical_reference']; require(isinstance(vr,dict) and set(vr)=={'vertical_unit','vertical_datum','horizontal_crs','source_ref'} and vr['vertical_unit']=='m' and all(isinstance(vr[k],str) and vr[k].strip() for k in ('vertical_datum','horizontal_crs','source_ref')),'VERTICAL_DATUM_UNRESOLVED','Declare metre vertical reference and source')
 seed=args['seed']; require(isinstance(seed,dict) and set(seed)=={'x','y','crs','source_ref'},'SEED_AMBIGUOUS','Seed requires x, y, crs and source_ref'); finite(seed['x'],'SEED_AMBIGUOUS','Seed x must be finite'); finite(seed['y'],'SEED_AMBIGUOUS','Seed y must be finite'); require(isinstance(seed['crs'],str) and isinstance(seed['source_ref'],str) and seed['crs'].strip() and seed['source_ref'].strip(),'SEED_AMBIGUOUS','Seed CRS and source are required')
 with ExitStack() as stack:
  root=workspace(job['root'],job['trustedRoots'],stack); require(not exists(root,output),'OUTPUT_EXISTS','Choose a new output directory')
  source=Snapshot(root,dem_path,temp/'dem.tif',limits['maxFileBytes']); d,arr,valid,gt,srs,epsg=read_dem(source.destination,limits['maxCells'])
  require(vr['horizontal_crs']==f'EPSG:{epsg}' and seed['crs']==f'EPSG:{epsg}','GRID_MISMATCH','Vertical reference or seed CRS differs from DEM CRS')
  px=gt[1]; x0,y0=gt[0],gt[3]; colf=(seed['x']-x0)/px-0.5; rowf=(y0-seed['y'])/px-0.5; col=int(round(colf)); row=int(round(rowf)); require(abs(colf-col)<=1e-9 and abs(rowf-row)<=1e-9,'SEED_AMBIGUOUS','Seed must be an exact pixel centre'); require(0<=row<valid.shape[0] and 0<=col<valid.shape[1] and valid[row,col],'SEED_OUTSIDE_VALID_DOMAIN','Seed is outside the valid DEM domain'); require(arr[row,col]<args['target_water_level'],'SEED_OUTSIDE_VALID_DOMAIN','Seed elevation must be below the target water level')
  location=temp/'grassdb'/'flood-location'; location.parent.mkdir(parents=True,exist_ok=True); create_location(job['grassBinary'],location,epsg,source.destination,limits['timeoutMs'])
  raw=temp/'grass-depth.tif'; run_grass(job['grassBinary'],location,['r.lake', 'elevation=dem',f"water_level={args['target_water_level']:.17g}",f"coordinates={seed['x']:.17g},{seed['y']:.17g}",'lake=depth','--overwrite','--quiet'],limits['timeoutMs']); run_grass(job['grassBinary'],location,['r.out.gdal','-c','-m','input=depth',f'output={raw}','format=GTiff','type=Float32','nodata=-9999','createopt=COMPRESS=DEFLATE','--overwrite','--quiet'],limits['timeoutMs'])
  with local_tiff(raw) as rd: depth=np.asarray(rd.GetRasterBand(1).ReadAsArray(buf_type=gdal.GDT_Float64)); grass_nd=rd.GetRasterBand(1).GetNoDataValue()
  wet=valid & np.isfinite(depth) & (depth>0); require(wet.any(),'QC_FAILED','GRASS produced no wet cells'); require(np.all(depth[wet]>0),'QC_FAILED','Relative depth is not positive'); require(np.all(depth[~wet] <= 0) or np.all(~np.isfinite(depth[~wet]) | (depth[~wet] <= 0)),'QC_FAILED','Dry cells contain positive depth')
  depth_out=np.where(wet,depth,-9999).astype('float32'); wet_out=np.where(valid,wet.astype('uint8'),255).astype('uint8'); valid_depth=wet
  write_tiff(temp/'wet-mask.tif',wet_out,gt,srs,255,gdal.GDT_Byte,valid); write_tiff(temp/'depth.tif',depth_out,gt,srs,-9999,gdal.GDT_Float32,valid_depth)
  boundary=bool(np.any(wet[0,:]) or np.any(wet[-1,:]) or np.any(wet[:,0]) or np.any(wet[:,-1]))
  if np.any(~valid):
   boundary = boundary or bool(np.any(wet[:-1,:]&~valid[1:,:]) or np.any(wet[1:,:]&~valid[:-1,:]) or np.any(wet[:,:-1]&~valid[:,1:]) or np.any(wet[:,1:]&~valid[:,:-1]))
  pixel_area=abs(gt[1]*gt[5]); summary={'validCellCount':int(valid.sum()),'wettedCellCount':int(wet.sum()),'wettedAreaM2':float(wet.sum()*pixel_area),'maxDepth':float(depth[wet].max()),'depthUnit':'m'}; scenario={'targetWaterLevel':float(args['target_water_level']),'verticalUnit':'m','verticalDatum':vr['vertical_datum'],'seedX':float(seed['x']),'seedY':float(seed['y']),'row':row,'column':col,'snapDistancePixel':0.0,'connectivity':'eight_connected'}; qc={'status':'PASSED','readbackPassed':True,'gridUnchanged':True,'wetMaskDomainChecked':True,'depthDomainChecked':True,'seedChecked':True,'boundaryTruncated':boundary}
  limitations=['STATIC_LEVEL','NO_RUNOFF_OR_FLOW_ROUTING','NO_DURATION_OR_VELOCITY','DEM_AND_WATER_DATUM_UNVERIFIED']
  source_record={'schema_id':'hydro-flood-result/1','producer':PLUGIN,'pluginVersion':'1.0.0','method':METHOD,'source':source.receipt,'scenario':scenario,'grid':{'width':int(valid.shape[1]),'height':int(valid.shape[0]),'crs':f'EPSG:{epsg}','geotransform':list(gt),'pixelAreaM2':pixel_area},'summary':summary,'qc':qc,'limitations':limitations}
  qcp=temp/'qc.json'; qcp.write_text(json.dumps(qc,ensure_ascii=True,indent=2)+'\n'); mp=temp/'manifest.json'; mp.write_text(json.dumps(source_record,ensure_ascii=True,indent=2)+'\n')
  artifacts={}; rem=limits['maxOutputBytes']
  for role,name,media in [('wetMask','wet-mask.tif','image/tiff'),('relativeDepth','depth.tif','image/tiff'),('manifest','manifest.json','application/json'),('qc','qc.json','application/json')]: artifacts[role]=entry(temp/name,f'{output}/{name}',media,rem); rem-=artifacts[role]['sizeBytes']
  publish_bundle(job,root,output,temp,source,list(artifacts.values()))
  return {'success':True,'tool':TOOL,**job['context'],'plugin':PLUGIN,'pluginVersion':'1.0.0','method':METHOD,'model':'connected_static_water_level','source':source.receipt,'scenario':scenario,'outputs':artifacts,'summary':summary,'qc':qc,'limitations':limitations,'execution':{'state':'completed'}}

def run(job):
 limits=job['limits']
 _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
 as_limit = limits['memoryBytes']
 if as_hard != resource.RLIM_INFINITY:
     as_limit = min(as_limit, as_hard)
 resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
 resource.setrlimit(resource.RLIMIT_FSIZE,(max(limits['maxOutputBytes'],limits['maxFileBytes']),)*2)
 try:
  deny_network(); from osgeo import gdal,osr; import numpy as np
 except (ImportError,RuntimeError,OSError) as e: raise Refusal('BACKEND_UNAVAILABLE','GDAL Python bindings are unavailable') from e
 require(gdal.VersionInfo('RELEASE_NAME')==job['gdalVersion'],'BACKEND_VERSION_MISMATCH','GDAL version differs from deployment'); gdal.UseExceptions(); osr.UseExceptions(); gdal.SetConfigOption('PROJ_NETWORK','OFF'); gdal.SetCacheMax(min(32, int(os.getenv('GDAL_CACHEMAX', '32'))) << 20); return execute(job,Path.cwd(),{'name':'GRASS GIS','grassVersion':job['grassVersion'],'gdalVersion':gdal.VersionInfo('RELEASE_NAME'),'numpyVersion':np.__version__})
def main():
 try:
  require(len(sys.argv)==3 and sys.argv[1]=='--job','CONTRACT','Expected a private host job'); data=open(sys.argv[2],'rb').read(65537); require(len(data)<=65536,'CONTRACT','Job too large'); result=run(json.loads(data))
 except Refusal as e: result={'success':False,'code':e.code,'message':str(e)}
 except (MemoryError,OverflowError): result={'success':False,'code':'RESOURCE_LIMIT','message':'Flood worker resource limit exceeded'}
 except FileNotFoundError: result={'success':False,'code':'NOT_FOUND','message':'Authorized input missing'}
 except (RuntimeError,ValueError,OSError) as e: result={'success':False,'code':'BACKEND_FAILED','message':'GRASS failed to produce a complete static flood result'}
 print(json.dumps(result,ensure_ascii=True,allow_nan=False,separators=(',',':')))
if __name__=='__main__': main()

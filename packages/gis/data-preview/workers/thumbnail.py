"""Read a private preview snapshot after runner admission."""
import json
import resource
import sys
_, as_hard = resource.getrlimit(resource.RLIMIT_AS)
as_limit = 1024**3
if as_hard != resource.RLIM_INFINITY:
    as_limit = min(as_limit, as_hard)
resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
sys.argv = [__file__, *json.load(sys.stdin)['args']]
import sys,json,io,base64,math,warnings
from PIL import Image,ImageDraw
warnings.simplefilter('error', Image.DecompressionBombWarning)
p=sys.argv[1]; kind=sys.argv[2]
def fail(code):
 print(json.dumps({'error':code})); sys.exit(0)
try:
 if kind not in ('gpkg','tif','tiff'):
  Image.MAX_IMAGE_PIXELS=16000000
  with Image.open(p) as im:
   expected='PNG' if kind=='png' else 'JPEG'
   if im.format!=expected: fail('FORMAT')
   if im.width*im.height>16000000: fail('PIXEL_LIMIT')
   im.load(); dimensions=[im.width,im.height]
   im.thumbnail((960,640)); image=im.convert('RGB'); image.info.clear()
  result={'format':expected,'dimensions':dimensions,'layers':[]}
 elif kind in ('tif','tiff'):
  from osgeo import gdal
  gdal.UseExceptions()
  ds=gdal.OpenEx(p,gdal.OF_RASTER|gdal.OF_READONLY,allowed_drivers=['GTiff'])
  if ds is None: fail('FORMAT')
  width=ds.RasterXSize; height=ds.RasterYSize
  if width*height>16000000: fail('PIXEL_LIMIT')
  if ds.RasterCount<1 or ds.RasterCount>32: fail('BAND_LIMIT')
  if ds.GetSubDatasets(): fail('FORMAT')
  import numpy as np
  band=ds.GetRasterBand(1)
  if gdal.DataTypeIsComplex(band.DataType): fail('RASTER_TYPE')
  scale=min(960/width,640/height,1)
  size=(max(1,int(width*scale)),max(1,int(height*scale)))
  values=band.ReadAsArray(buf_xsize=size[0],buf_ysize=size[1],buf_type=gdal.GDT_Float64,resample_alg=gdal.GRIORA_NearestNeighbour)
  if values is None: fail('FORMAT')
  mask=band.GetMaskBand().ReadAsArray(buf_xsize=size[0],buf_ysize=size[1],resample_alg=gdal.GRIORA_NearestNeighbour)
  if mask is None: fail('FORMAT')
  nodata=band.GetNoDataValue()
  valid=np.isfinite(values) & (mask!=0)
  if nodata is not None: valid &= values!=nodata
  if not valid.any(): fail('NO_VALID_DATA')
  low=float(values[valid].min()); high=float(values[valid].max())
  gray=np.zeros(values.shape,dtype=np.uint8)
  if high>low:
   magnitude=max(abs(low),abs(high))
   scaled=(values[valid]-low)/(high-low) if math.isfinite(high-low) else (values[valid]/magnitude-low/magnitude)/(high/magnitude-low/magnitude)
   gray[valid]=np.rint(np.clip(scaled,0,1)*255).astype(np.uint8)
  else: gray[valid]=127
  image=Image.fromarray(gray).convert('RGBA')
  image.putalpha(Image.fromarray(np.where(valid,255,0).astype(np.uint8)))
  flags=band.GetMaskFlags()
  mask_type='all-valid' if flags & gdal.GMF_ALL_VALID else 'nodata' if flags & gdal.GMF_NODATA else 'alpha' if flags & gdal.GMF_ALPHA else 'per-dataset' if flags & gdal.GMF_PER_DATASET else 'per-band'
  transform=ds.GetGeoTransform(can_return_null=True)
  spatial=ds.GetSpatialRef()
  result={'format':'GeoTIFF','dimensions':[width,height],'layers':[],
   'bandCount':ds.RasterCount,'crs':spatial.ExportToWkt() if spatial else None,
   'resolution':[math.hypot(transform[1],transform[4]),math.hypot(transform[2],transform[5])] if transform else None,
   'noData':nodata if nodata is None or math.isfinite(nodata) else str(nodata),
   'range':[low,high],'scienceStatus':'EXPLORATORY_ONLY',
   'display':'first-band-nearest-sampled-finite-range-grayscale','maskType':mask_type}
  if transform and spatial:
   xs,ys=zip(*(gdal.ApplyGeoTransform(transform,x,y) for x in (0,width) for y in (0,height)))
   if all(map(math.isfinite,(*xs,*ys))):
    result['bbox']=[min(xs),min(ys),max(xs),max(ys)]
  datum=ds.GetMetadataItem('VERTICAL_DATUM')
  if datum and len(datum)<=128 and datum.isprintable():
   result['verticalDatum']=datum

 else:
  from osgeo import gdal,ogr
  gdal.UseExceptions(); gdal.SetConfigOption('OGR_SQLITE_LOAD_EXTENSIONS','NO')
  ds=gdal.OpenEx(p,gdal.OF_VECTOR|gdal.OF_READONLY,allowed_drivers=['GPKG'])
  if ds is None: fail('FORMAT')
  if ds.GetLayerCount()>8: fail('LAYER_LIMIT')
  layers=[]; shapes=[]; coords=[]; vertices=0; seen=0; map_layers=[]; map_bytes=0; map_available=True
  def points(g):
   global vertices
   a=[]
   for i in range(g.GetPointCount()):
    x,y,*_=g.GetPoint(i)
    if not math.isfinite(x) or not math.isfinite(y): fail('GEOMETRY')
    vertices+=1
    if vertices>40000: fail('VERTEX_LIMIT')
    a.append((x,y)); coords.append((x,y))
   return a
  def geom(g):
   t=ogr.GT_Flatten(g.GetGeometryType())
   if t==ogr.wkbPoint: shapes.append(('point',points(g)))
   elif t in (ogr.wkbLineString,ogr.wkbLinearRing): shapes.append(('line',points(g)))
   elif t==ogr.wkbPolygon:
    shapes.append(('polygon',[points(g.GetGeometryRef(i)) for i in range(g.GetGeometryCount())]))
   elif t in (ogr.wkbMultiPoint,ogr.wkbMultiLineString,ogr.wkbMultiPolygon,ogr.wkbGeometryCollection):
    for i in range(g.GetGeometryCount()): geom(g.GetGeometryRef(i))
   else: fail('GEOMETRY')
  first_crs=None; first_crs_wkt=None
  for layer in ds:
   spatial=layer.GetSpatialRef()
   key=spatial.ExportToWkt() if spatial else None
   if layers and (key is None or first_crs is None or not spatial.IsSame(first_crs)): fail('MIXED_CRS')
   if not layers:
    first_crs=spatial.Clone() if spatial else None
    first_crs_wkt=spatial.ExportToWkt() if spatial else None
   s=layer.GetSpatialRef(); crs='unknown'
   if s:
    auth=s.GetAuthorityName(None); code=s.GetAuthorityCode(None)
    crs=(auth+':'+code) if auth and code else s.GetName()
   count=layer.GetFeatureCount(0)
   layers.append({'name':layer.GetName(),'crs':crs,'featureCount':count if count>=0 else None})
   map_features=[]
   for f in layer:
    seen+=1
    if seen>2000: fail('FEATURE_LIMIT')
    g=f.GetGeometryRef()
    if g:
     first_shape=len(shapes)
     geom(g)
     if map_available and len(shapes)>first_shape:
      properties={}
      definition=layer.GetLayerDefn()
      for field_index in range(min(definition.GetFieldCount(),32)):
       field=definition.GetFieldDefn(field_index); field_name=field.GetName()
       if len(field_name)>128: continue
       field_value=f.GetField(field_index)
       if field_value is None or isinstance(field_value,(bool,int,float,str)):
        if isinstance(field_value,str): field_value=field_value[:256]
        if isinstance(field_value,float) and not math.isfinite(field_value): field_value=None
        if isinstance(field_value,int) and abs(field_value)>9007199254740991: field_value=str(field_value)
        properties[field_name]=field_value
      parts=[{'kind':kind,'paths':part if kind=='polygon' else [part]} for kind,part in shapes[first_shape:]]
      feature={'id':str(f.GetFID()),'shapes':parts,'properties':properties}
      map_bytes+=len(json.dumps(feature,separators=(',',':')).encode('utf-8'))
      if map_bytes>245760: map_available=False
      else: map_features.append(feature)
   map_layers.append({'name':layer.GetName(),'features':map_features})
  if not coords: fail('EMPTY_GEOMETRY')
  xs,ys=zip(*coords); xmin,xmax=min(xs),max(xs); ymin,ymax=min(ys),max(ys)
  scale=min(576/max(xmax-xmin,1e-12),336/max(ymax-ymin,1e-12))
  cx=(xmin+xmax)/2; cy=(ymin+ymax)/2
  def project(a): return [(320+(x-cx)*scale,200-(y-cy)*scale) for x,y in a]
  image=Image.new('RGB',(640,400),'#edf4f7'); draw=ImageDraw.Draw(image)
  for t,a in shapes:
   if t=='polygon':
    for i,ring in enumerate(a):
     if len(ring)>=3: draw.polygon(project(ring),fill='#63aec7' if i==0 else '#edf4f7',outline='#175e76',width=2)
   elif t=='line' and len(a)>=2: draw.line(project(a),fill='#175e76',width=3)
   elif t=='point':
    for x,y in project(a): draw.ellipse((x-4,y-4,x+4,y+4),fill='#175e76')
  result={'format':'GPKG','layers':layers,'bbox':[xmin,ymin,xmax,ymax],'renderedFeatures':seen,'vertices':vertices}
  if map_available and first_crs_wkt and len(first_crs_wkt)<=16384: result['map']={'crs':first_crs_wkt,'layers':map_layers}
 out=io.BytesIO(); image.save(out,format='PNG')
 if len(out.getvalue())>524288: fail('OUTPUT_LIMIT')
 result['image']='data:image/png;base64,'+base64.b64encode(out.getvalue()).decode('ascii')
 print(json.dumps(result))
except (Image.DecompressionBombError,Image.DecompressionBombWarning): fail('PIXEL_LIMIT')
except Exception: fail('FORMAT')

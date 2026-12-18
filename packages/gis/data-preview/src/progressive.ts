import { basename, extname } from 'node:path'
import { createHash } from 'node:crypto'
import { SnapshotCache } from './snapshots.ts'
import type { PreviewSource } from './types.ts'
import { z } from 'zod'
import { withPreviewFile } from './preview.ts'
import type { PreviewRunner } from './runner.ts'
import type { DatasetPreviewRequest, DatasetPreviewResult } from './types.ts'

const formats = new Map<string, readonly [string, number]>([['.gpkg', ['GPKG', 256]], ['.geojson', ['GeoJSON', 32]],
  ['.fgb', ['FlatGeobuf', 256]], ['.tif', ['GTiff', 256]], ['.tiff', ['GTiff', 256]]])
const window = z.object({ west: z.number(), south: z.number(), east: z.number(), north: z.number() })
  .refine(box => box.west <= box.east && box.south <= box.north)
const revision = z.string().regex(/^[0-9a-f]{64}$/)
const requestId = z.string().max(128).optional()
const targetCrs = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,15}:[0-9]{1,9}$/).optional()
const vector = { revision, layer: z.number().int().min(0).max(63), requestId }
const band = z.number().int().min(1).max(256)
const offset = z.number().int().min(0).max(20000)
const requestSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('metadata') }).strict(),
  z.object({ kind: z.literal('vector'), revision, layer: z.number().int().min(0).max(63),
    offset: z.number().int().min(0).max(20000), window: window.nullable() }).strict(),
  z.object({ kind: z.literal('vector-viewport'), ...vector, window: window.nullable(), targetCrs }).strict(),
  z.object({ kind: z.literal('vector-feature'), ...vector, fid: z.union([z.number().int(), z.string().regex(/^-?[0-9]{1,19}$/)]), targetCrs }).strict(),
  z.object({ kind: z.literal('vector-attributes'), ...vector, offset, limit: z.number().int().min(1).max(100).optional() }).strict(),
  z.object({ kind: z.literal('raster'), revision, band: band.optional(), requestId, window: window.nullish(),
    targetCrs: targetCrs.nullable(), maxWidth: z.number().int().min(1).max(640).optional(),
    maxHeight: z.number().int().min(1).max(420).optional(),
    bands: z.array(band).refine(values => values.length === 1 || values.length === 3).optional(),
    stretch: z.object({ mode: z.enum(['minmax', 'percentile', 'histogram']), low: z.number().min(0).max(100).optional(),
      high: z.number().min(0).max(100).optional() }).strict().refine(item => (item.low ?? 2) < (item.high ?? 98)).optional(),
    noDataMask: z.enum(['transparent', 'highlight']).optional() }).strict(),
])
const primitive = z.union([z.string().max(256), z.number(), z.boolean(), z.null()])
const layer = z.object({ name: z.string().max(256), crs: z.string().max(256), crsKnown: z.boolean(), geometry: z.string().max(80),
  featureCount: z.number().int().nonnegative().nullable(), indexed: z.boolean(), bounds: window.nullable() })
const field = z.object({ name: z.string().max(256), type: z.string().max(64) })
const feature = z.object({ id: z.string().max(64), properties: z.record(z.string().max(256), primitive),
  shapes: z.array(z.object({ kind: z.enum(['point','line','polygon']),
    paths: z.array(z.array(z.array(z.number()).length(2)).max(512)).max(64) })).max(64) })
const row = z.object({ id: z.string().max(64), values: z.array(primitive).max(24) })
const crs = z.string().max(256)
const noData = z.string().max(64).nullable()
const dataType = z.string().max(64)
const replySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('metadata'), format: z.string(), totalLayers: z.number().int().nonnegative(),
    layers: z.array(layer).max(64), raster: z.object({ width: z.number().int().positive(),
      height: z.number().int().positive(), bands: z.number().int().positive(),
      bounds: window.nullable().default(null), crs, crsKnown: z.boolean(), noData, dataType,
      resolution: z.array(z.number()).length(2).nullable() }).nullable() }),
  z.object({ kind: z.literal('vector'), layer: z.number().int(), offset: z.number().int(), more: z.boolean(),
    fields: z.array(field).max(24), totalFields: z.number().int(), bounds: window.nullable(),
    rows: z.array(z.object({ id: z.string().max(64), values: z.array(primitive).max(24) })).max(25),
    features: z.array(feature).max(144), sampleLimited: z.boolean() }),
  z.object({ kind: z.literal('vector-attributes'), fields: z.array(field).max(24), totalFields: z.number().int(),
    rows: z.array(row).max(100), totalRows: z.number().int().nullable(), more: z.boolean(), requestId }),
  z.object({ kind: z.literal('vector-feature'), feature: feature.nullable(), bounds: window.nullable(), crs, requestId }),
  z.object({ kind: z.literal('vector-viewport'), features: z.array(feature).max(144), bounds: window.nullable(), crs,
    renderedFeatures: z.number().int(), vertices: z.number().int(), sampleLimited: z.boolean(), requestId }),
  z.object({ kind: z.literal('raster'), crs, bounds: window.nullable(), bands: z.array(band).max(3),
    histogram: z.array(z.array(z.number().int()).length(32)).max(3), requestId, band: z.number().int(), image: z.string().max(1600000).startsWith('data:image/png;base64,'),
    sampledWidth: z.number().int().positive(), sampledHeight: z.number().int().positive(),
    dataType: z.string().max(64), noData: z.string().max(64).nullable(), range: z.array(z.number()).length(2).nullable(),
    overviews: z.number().int().nonnegative() }),
])

/** File identity shared by rendered snapshots and live selection checks.
 * @param full - Resolved dataset path.
 * @param info - Metadata from the open file descriptor.
 * @returns Digest of the path and file revision.
 */
export function datasetRevision(full: string, info: import('node:fs').BigIntStats): string {
  return createHash('sha256').update(JSON.stringify([full, ...[
    info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs,
  ].map(String)])).digest('hex')
}

const defaults = new SnapshotCache()

/**
 * Read a bounded dataset snapshot under both workspace roots.
 * @returns Metadata or a bounded view over a private snapshot.
 * @param runner - Isolated dataset reader.
 * @param workspace - Root authorized by the deployment.
 * @param session - Authorized Session workspace.
 * @param path - Workspace file to preview.
 * @param request - Requested dataset operation and view bounds.
 * @param signal - Cancels the operation.
 * @param cache - Private snapshot cache.
 * @param resolveSource - Looks up recorded evidence for the file digest.
 */
export async function readDataset(runner: PreviewRunner, workspace: string, session: string, path: string,
  request: DatasetPreviewRequest, signal: AbortSignal, cache = defaults,
  resolveSource?: (path: string, sha256: string) => Promise<PreviewSource>): Promise<DatasetPreviewResult> {
  const suffix = extname(path).toLowerCase()
  const format = formats.get(suffix)
  if (!format) return { ok: false, code: 'FORMAT' }
  if (!requestSchema.safeParse(request).success) return { ok: false, code: 'VIEW_REQUEST' }
  let release: (() => void) | undefined
  try {
    const snapshot = await withPreviewFile(workspace, session, path, format[1] * 1024 * 1024, async (fd, bytes, full) => {
      signal.throwIfAborted()
      const info = await fd.stat({ bigint: true })
      const key = datasetRevision(full, info)
      if (request.kind !== 'metadata' && request.revision !== key) return null
      const lease = await cache.acquire(key, fd, bytes, suffix, signal)
      release = () => { lease.release() }
      return { ...lease, bytes, key, full }
    })
    if (!snapshot) return { ok: false, code: 'CHANGED' }
    const raw: unknown = JSON.parse(await runner.run(['-I', '-c', DATASET_RENDER, snapshot.copy, format[0], JSON.stringify(request)],
      { signal, timeoutMs: 12000, maxBytes: 2097152 }))
    const failure = z.object({ error: z.enum(['FORMAT', 'VIEW_REQUEST', 'RASTER_TYPE', 'NO_VALID_DATA', 'UNKNOWN_CRS', 'LIMIT']) }).safeParse(raw)
    if (failure.success) return { ok: false, code: failure.data.error }
    const parsed = replySchema.parse(raw)
    if (parsed.kind === 'metadata' || parsed.kind === 'raster') {
      const source = await resolveSource?.(snapshot.full, snapshot.sha256)
        ?? { sessionId: '', callId: null, qc: null, recordedHash: null, verified: false }
      signal.throwIfAborted()
      const scienceStatus = source.verified ? 'VERIFIED' : 'UNKNOWN'
      if (parsed.kind === 'raster') return { ok: true, value: { ...parsed, scienceStatus } }
      return { ok: true, value: { ...parsed, schemaVersion: 2, bytes: snapshot.bytes, sha256: snapshot.sha256,
        name: basename(snapshot.full), revision: snapshot.key, scienceStatus, source } }
    }
    return { ok: true, value: parsed }
  } catch (error) {
    const code = signal.aborted ? 'CANCELLED' : (error as NodeJS.ErrnoException | null)?.code ?? 'READ_FAILED'
    return { ok: false, code: ({ ENOENT: 'NOT_FOUND', EACCES: 'PERMISSION', EPERM: 'PERMISSION' } as Record<string, string>)[code] ?? code }
  } finally { release?.() }
}

// Only explicit drivers, a local copy and schema-validated view coordinates reach GDAL.
const DATASET_RENDER = String.raw`
import base64,io,json,math,sys
from osgeo import gdal,ogr,osr
gdal.UseExceptions()
gdal.SetCacheMax(48 * 1024 * 1024)
gdal.SetConfigOption('OGR_SQLITE_LOAD_EXTENSIONS','NO')
path,driver,raw=sys.argv[1:]
request=json.loads(raw)
def stop(code):
 print(json.dumps({'error':code})); sys.exit(0)
def crs_name(srs):
 if not srs or not srs.ExportToWkt() or (srs.GetName() or '').lower().startswith(('undefined','unknown')): return ''
 a,b=srs.GetAuthorityName(None),srs.GetAuthorityCode(None)
 return (a+':'+b if a and b else srs.GetName() or '')[:256]
def box(x0,y0,x1,y1):
 if all(math.isfinite(x) for x in (x0,y0,x1,y1)) and x0<=x1 and y0<=y1:
  return dict(west=x0,south=y0,east=x1,north=y1)
def raster_bounds(transform,width,height):
 if not transform: return None
 corners=[gdal.ApplyGeoTransform(transform,x,y) for x,y in ((0,0),(width,0),(0,height),(width,height))]
 xs,ys=zip(*corners)
 return box(min(xs),min(ys),max(xs),max(ys))
def extent(layer):
 try:
  e=layer.GetExtent(0)
  return box(e[0],e[2],e[1],e[3]) if e else None
 except (RuntimeError,TypeError): return None
def clean(value):
 if isinstance(value,str): return value[:256]
 if isinstance(value,bool) or value is None: return value
 if isinstance(value,int): return value if abs(value)<=9007199254740991 else str(value)
 if isinstance(value,float): return value if math.isfinite(value) else None
 return str(value)[:256]
def shape_parts(g,budget,exact=False):
 if not g or g.IsEmpty(): return
 if budget[0]<=0 or len(budget[1])>=64:
  if exact: stop('LIMIT')
  return
 tag=ogr.GT_Flatten(g.GetGeometryType())
 if tag in (ogr.wkbPoint,ogr.wkbLineString,ogr.wkbLinearRing,ogr.wkbPolygon):
  if exact and tag==ogr.wkbPolygon and g.GetGeometryCount()>64: stop('LIMIT')
  rings=[g.GetGeometryRef(i) for i in range(min(64,g.GetGeometryCount()))] if tag==ogr.wkbPolygon else [g]
  paths=[]
  for ring in rings:
   n=ring.GetPointCount()
   if n<1 or n>512 or n>budget[0]:
    if exact: stop('LIMIT')
    return
   ps=[[ring.GetX(i),ring.GetY(i)] for i in range(n)] if exact else [[round(ring.GetX(i),8),round(ring.GetY(i),8)] for i in range(n)]
   if not all(math.isfinite(c) for p in ps for c in p):
    if exact: stop('LIMIT')
    continue
   budget[0]-=n
   paths.append(ps)
  if paths:
   budget[1].append(dict(kind='polygon' if tag==ogr.wkbPolygon else 'point' if tag==ogr.wkbPoint else 'line',paths=paths))
 else:
  count=g.GetGeometryCount()
  if exact and (count==0 or count>64): stop('LIMIT')
  for i in range(min(64,count)):
   shape_parts(g.GetGeometryRef(i),budget,exact)
def projection(source,target):
 if not target: return None,source
 if not crs_name(source): stop('UNKNOWN_CRS')
 dest=osr.SpatialReference()
 if dest.SetFromUserInput(target)!=0: stop('VIEW_REQUEST')
 source=source.Clone()
 for srs in (source,dest): srs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
 return (None if source.IsSame(dest) else osr.CoordinateTransformation(source,dest)),dest
def rebox(bounds,transform):
 if not bounds or not transform: return bounds
 coordinates=[bounds[k] for k in ('west','south','east','north')]
 return box(*transform.TransformBounds(*coordinates,21))
def geometry_bounds(g):
 if not g or g.IsEmpty(): return None
 w,e,s,n=g.GetEnvelope()
 return box(w,s,e,n)
def get_sample(layer,bounds,transform=None):
 if not bounds: return [],False
 a,b,c,d=(bounds[n] for n in ('west','south','east','north'))
 dx,dy=(c-a)/6,(d-b)/4
 tolerance=max(dx,dy)/90
 indexed=layer.TestCapability(ogr.OLCFastSpatialFilter)
 regions=[(a+dx*x,b+dy*y,a+dx*(x+1),b+dy*(y+1)) for y in range(4) for x in range(6)] if indexed and dx and dy else [(a,b,c,d)]
 sample=[]; ids=set(); size=0; points=0; limited=False
 for x0,y0,x1,y1 in regions:
  layer.SetSpatialFilterRect(x0,y0,x1,y1)
  layer.ResetReading()
  cap=6 if len(regions)>1 else 144
  for n in range(cap+1):
   f=layer.GetNextFeature()
   if not f: break
   if n==cap: limited=True; break
   key=str(f.GetFID())
   if key in ids: continue
   ids.add(key)
   g=f.GetGeometryRef()
   if not g: continue
   if tolerance>0 and ogr.GT_Flatten(g.GetGeometryType()) not in (ogr.wkbPoint,ogr.wkbMultiPoint):
    try: g=g.SimplifyPreserveTopology(tolerance)
    except RuntimeError: limited=True; continue
   if transform:
    g=g.Clone()
    if g.Transform(transform)!=0: limited=True; continue
   budget=[min(512,4300-points),[]]
   budget0=budget[0]
   shape_parts(g,budget)
   if not budget[1]:
    limited=True; continue
   names={f.GetFieldDefnRef(i).GetName()[:256]:clean(f.GetField(i)) for i in range(min(5,f.GetFieldCount()))}
   item=dict(id=key,shapes=budget[1],properties=names)
   cost=len(json.dumps(item,separators=(',',':')))
   if size+cost>164000:
    layer.SetSpatialFilter(None)
    return sample,True
   sample.append(item); size+=cost; points+=budget0-budget[0]
 layer.SetSpatialFilter(None)
 return sample,limited
try:
 raster=driver=='GTiff'
 flags=(gdal.OF_RASTER if raster else gdal.OF_VECTOR)|gdal.OF_READONLY
 ds=gdal.OpenEx(path,flags,allowed_drivers=[driver])
 if not ds: stop('FORMAT')
 mode=request['kind']
 if mode=='metadata':
  layers=[]
  if not raster:
   for i in range(min(ds.GetLayerCount(),64)):
    layer=ds.GetLayerByIndex(i)
    count=layer.GetFeatureCount(0)
    layers.append(dict(name=layer.GetName()[:256],crs=crs_name(layer.GetSpatialRef()),
      crsKnown=bool(crs_name(layer.GetSpatialRef())),geometry=ogr.GeometryTypeToName(layer.GetGeomType())[:80],featureCount=count if count>=0 else None,
      indexed=bool(layer.TestCapability(ogr.OLCFastSpatialFilter)),bounds=extent(layer)))
  transform=ds.GetGeoTransform(can_return_null=True) if raster else None
  first=ds.GetRasterBand(1) if raster else None
  nd=first.GetNoDataValue() if first else None
  meta=dict(bounds=raster_bounds(transform,ds.RasterXSize,ds.RasterYSize),width=ds.RasterXSize,height=ds.RasterYSize,bands=ds.RasterCount,crs=crs_name(ds.GetSpatialRef()),
   crsKnown=bool(crs_name(ds.GetSpatialRef())),noData=None if nd is None else str(nd),dataType=gdal.GetDataTypeName(first.DataType),
   resolution=[math.hypot(transform[1],transform[4]),math.hypot(transform[2],transform[5])] if transform else None) if raster else None
  out=dict(kind=mode,format=driver,totalLayers=ds.GetLayerCount(),layers=layers,raster=meta)
 elif mode.startswith('vector') and not raster and request['layer']<ds.GetLayerCount():
  i=request['layer']; layer=ds.GetLayerByIndex(i)
  source=layer.GetSpatialRef()
  target=request.get('targetCrs')
  transform,target_srs=projection(source,target)
  crs=crs_name(target_srs)
  if mode=='vector-feature':
   fid=int(request['fid'])
   if not -(2**63)<=fid<2**63: stop('VIEW_REQUEST')
   f=layer.GetFeature(fid)
   feature=None; bounds=None
   if f:
    g=f.GetGeometryRef()
    if g and transform:
     g=g.Clone()
     if g.Transform(transform)!=0: stop('VIEW_REQUEST')
    bounds=geometry_bounds(g)
    budget=[4300,[]]
    shape_parts(g,budget,True)
    if f.GetFieldCount()>64: stop('LIMIT')
    if bounds and not budget[1]: stop('LIMIT')
    feature=dict(id=str(f.GetFID()),shapes=budget[1],
     properties={f.GetFieldDefnRef(n).GetName()[:256]:clean(f.GetField(n)) for n in range(f.GetFieldCount())})
   out=dict(kind=mode,feature=feature,bounds=bounds,crs=crs)
  elif mode=='vector-viewport':
   bounds=request['window'] or rebox(extent(layer),transform)
   inverse=None
   # Use the actual source SRS for inverse transforms, including custom WKT.
   if transform:
    inverse_source=source.Clone()
    inverse_source.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    inverse=osr.CoordinateTransformation(target_srs,inverse_source)
   features,limited=get_sample(layer,rebox(bounds,inverse),transform)
   vertices=sum(len(path) for f in features for shape in f['shapes'] for path in shape['paths'])
   out=dict(kind=mode,features=features,bounds=bounds,crs=crs,renderedFeatures=len(features),
    vertices=vertices,sampleLimited=limited or bounds is None)
  else:
   offset=request['offset']; limit=request.get('limit',25)
   definition=layer.GetLayerDefn()
   count=definition.GetFieldCount()
   fields=[dict(name=definition.GetFieldDefn(n).GetName()[:256],type=definition.GetFieldDefn(n).GetTypeName()[:64]) for n in range(min(count,24))]
   rows=[]
   total=layer.GetFeatureCount(0)
   if offset==0 or ((total<0 or offset<total) and layer.SetNextByIndex(offset)==ogr.OGRERR_NONE):
    for _ in range(limit+1):
     f=layer.GetNextFeature()
     if not f: break
     rows.append(dict(id=str(f.GetFID()),values=[clean(f.GetField(n)) for n in range(len(fields))]))
   out=dict(kind=mode,more=len(rows)>limit and offset+limit<=20000,fields=fields,totalFields=count,rows=rows[:limit])
   if mode=='vector-attributes': out.update(totalRows=total if total>=0 else None)
   else:
    bounds=request['window'] or extent(layer)
    features,limited=get_sample(layer,bounds)
    out.update(layer=i,offset=offset,bounds=bounds,features=features,sampleLimited=limited or not bounds)
 elif mode=='raster' and raster:
  import numpy as np
  from PIL import Image
  bands=request.get('bands',[request.get('band',1)])
  if max(bands)>ds.RasterCount: stop('VIEW_REQUEST')
  source=ds.GetSpatialRef()
  target=request.get('targetCrs')
  conversion,target_srs=projection(source,target)
  transform=ds.GetGeoTransform(can_return_null=True)
  requested=request.get('window')
  width=ds.RasterXSize; height=ds.RasterYSize
  bounds=raster_bounds(transform,width,height)
  if requested or conversion:
   if not bounds: stop('VIEW_REQUEST')
   window=requested or rebox(bounds,conversion)
   w,s,e,n=(window[k] for k in ('west','south','east','north'))
   if e<=w or n<=s: stop('VIEW_REQUEST')
   width=max(1,round(width*(e-w)/(bounds['east']-bounds['west']))) if not conversion else width
   height=max(1,round(height*(n-s)/(bounds['north']-bounds['south']))) if not conversion else height
  scale=min(request.get('maxWidth',640)/width,request.get('maxHeight',420)/height,1)
  width=max(1,int(width*scale)); height=max(1,int(height*scale))
  original=ds
  if requested or conversion:
   if crs_name(source):
    ds=gdal.Warp('',ds,format='MEM',dstSRS=target_srs.ExportToWkt(),outputBounds=(w,s,e,n),
     width=width,height=height,dstAlpha=True,warpMemoryLimit=32,srcBands=bands)
    alpha=ds.GetRasterBand(len(bands)+1).ReadAsArray()!=0
   elif requested:
    ds=gdal.Translate('',ds,format='MEM',projWin=(w,n,e,s),width=width,height=height,bandList=bands,errorIfWindowOutsideSource=True)
    alpha=True
   bounds=window
  else: alpha=True
  channels=[]; histograms=[]; ranges=[]; masks=[]
  stretch=request.get('stretch',{'mode':'minmax'})
  for index,number in enumerate(bands):
   band=ds.GetRasterBand(index+1 if ds is not original else number)
   if gdal.DataTypeIsComplex(band.DataType): stop('RASTER_TYPE')
   values=band.ReadAsArray(buf_xsize=width,buf_ysize=height,buf_type=gdal.GDT_Float64)
   mask=band.GetMaskBand().ReadAsArray(buf_xsize=width,buf_ysize=height,buf_type=gdal.GDT_Byte)
   nd=original.GetRasterBand(number).GetNoDataValue()
   valid=np.isfinite(values)&(mask!=0)&alpha
   if nd is not None: valid &= values!=nd
   masks.append(valid)
   gray=np.zeros(values.shape,dtype=np.uint8)
   sample=values[valid]
   if not sample.size:
    histograms.append([0]*32); ranges.append(None); channels.append(gray); continue
   low=float(sample.min()); high=float(sample.max())
   ranges.append([low,high])
   magnitude=max(abs(low),abs(high),1e-300)
   normalized=sample/magnitude
   histograms.append(np.histogram(normalized,bins=32)[0].tolist() if low<high else [int(sample.size)]+[0]*31)
   low/=magnitude; high/=magnitude
   if stretch['mode']=='percentile':
    low,high=np.percentile(normalized,[stretch.get('low',2),stretch.get('high',98)])
   if high<=low: gray[valid]=127
   elif stretch['mode']=='histogram':
    unique,counts=np.unique(normalized,return_counts=True)
    cdf=counts.cumsum()
    gray[valid]=np.rint(np.interp(normalized,unique,(cdf-cdf[0])/(cdf[-1]-cdf[0])*255)).astype(np.uint8)
   else:
    gray[valid]=np.rint(np.clip((normalized-low)/(high-low),0,1)*255).astype(np.uint8)
   channels.append(gray)
  valid=np.logical_and.reduce(masks)
  if not valid.any() and set(request)<=set(('kind','revision','band')): stop('NO_VALID_DATA')
  rgb=np.stack(channels if len(channels)==3 else channels*3,axis=-1)
  if request.get('noDataMask')=='highlight':
   rgb[~valid]=[255,0,255]; mask=np.full(valid.shape,255,dtype=np.uint8)
  else: mask=np.where(valid,255,0).astype(np.uint8)
  image=Image.fromarray(np.dstack((rgb,mask)))
  buffer=io.BytesIO(); image.save(buffer,format='PNG')
  first=original.GetRasterBand(bands[0]); nd=first.GetNoDataValue()
  out=dict(kind=mode,band=bands[0],bands=bands,crs=crs_name(target_srs),bounds=bounds,histogram=histograms,
   image='data:image/png;base64,'+base64.b64encode(buffer.getvalue()).decode(),sampledWidth=width,sampledHeight=height,
   dataType=gdal.GetDataTypeName(first.DataType),noData=None if nd is None else str(nd),range=ranges[0],
   overviews=first.GetOverviewCount())
 else: stop('VIEW_REQUEST')
 if 'requestId' in request: out['requestId']=request['requestId']
 print(json.dumps(out,separators=(',',':'),allow_nan=False))
except Exception:
 stop('FORMAT')
`

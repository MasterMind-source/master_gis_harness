/** Bounded metadata and selected-layer requests over private, read-only snapshots. */
import { createWriteStream } from 'node:fs'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'
import { withPreviewFile } from './preview.ts'
import type { PreviewRunner } from './runner.ts'
import type { DatasetPreviewRequest, DatasetPreviewResult } from './types.ts'

const formats = new Map<string, readonly [string, number]>([['.gpkg', ['GPKG', 256]], ['.geojson', ['GeoJSON', 32]],
  ['.fgb', ['FlatGeobuf', 256]], ['.tif', ['GTiff', 256]], ['.tiff', ['GTiff', 256]]])
const window = z.object({ west: z.number(), south: z.number(), east: z.number(), north: z.number() })
  .refine(box => box.west <= box.east && box.south <= box.north)
const revision = z.string().regex(/^[0-9a-f]{64}$/)
const requestSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('metadata') }).strict(),
  z.object({ kind: z.literal('vector'), revision, layer: z.number().int().min(0).max(63),
    offset: z.number().int().min(0).max(20000), window: window.nullable() }).strict(),
  z.object({ kind: z.literal('raster'), revision, band: z.number().int().min(1).max(256) }).strict(),
])
const primitive = z.union([z.string().max(256), z.number(), z.boolean(), z.null()])
const layer = z.object({ name: z.string().max(256), crs: z.string().max(256), geometry: z.string().max(80),
  featureCount: z.number().int().nonnegative().nullable(), indexed: z.boolean(), bounds: window.nullable() })
const field = z.object({ name: z.string().max(256), type: z.string().max(64) })
const feature = z.object({ id: z.string().max(64), properties: z.record(z.string().max(256), primitive),
  shapes: z.array(z.object({ kind: z.enum(['point','line','polygon']),
    paths: z.array(z.array(z.array(z.number()).length(2)).max(512)).max(64) })).max(64) })
const replySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('metadata'), format: z.string(), totalLayers: z.number().int().nonnegative(),
    layers: z.array(layer).max(64), raster: z.object({ width: z.number().int().positive(),
      height: z.number().int().positive(), bands: z.number().int().positive(),
      crs: z.string().max(256), resolution: z.array(z.number()).length(2).nullable() }).nullable() }),
  z.object({ kind: z.literal('vector'), layer: z.number().int(), offset: z.number().int(), more: z.boolean(),
    fields: z.array(field).max(24), totalFields: z.number().int(), bounds: window.nullable(),
    rows: z.array(z.object({ id: z.string().max(64), values: z.array(primitive).max(24) })).max(25),
    features: z.array(feature).max(144), sampleLimited: z.boolean() }),
  z.object({ kind: z.literal('raster'), band: z.number().int(), image: z.string().max(540000).startsWith('data:image/png;base64,'),
    sampledWidth: z.number().int().positive(), sampledHeight: z.number().int().positive(),
    dataType: z.string().max(64), noData: z.string().max(64).nullable(), range: z.array(z.number()).length(2).nullable(),
    overviews: z.number().int().nonnegative() }),
])

/** @returns Metadata or a bounded view. The source file is never given to GDAL. */
export async function readDataset(runner: PreviewRunner, workspace: string, session: string, path: string,
  request: DatasetPreviewRequest, signal: AbortSignal): Promise<DatasetPreviewResult> {
  const suffix = extname(path).toLowerCase()
  const format = formats.get(suffix)
  if (!format) return { ok: false, code: 'FORMAT' }
  if (!requestSchema.safeParse(request).success) return { ok: false, code: 'VIEW_REQUEST' }
  let temporary: string | undefined
  try {
    const snapshot = await withPreviewFile(workspace, session, path, format[1] * 1024 * 1024, async (fd, bytes, full, modified) => {
      signal.throwIfAborted()
      const info = await fd.stat({ bigint: true })
      const key = createHash('sha256').update(JSON.stringify([full, bytes, modified,
        String(info.dev), String(info.ino), String(info.ctimeNs)])).digest('hex')
      if (request.kind !== 'metadata' && request.revision !== key) return null
      temporary = await mkdtemp(join(tmpdir(), 'dsh-gis-dataset-'))
      const copy = join(temporary, 'snapshot' + suffix)
      await pipeline(fd.createReadStream({ autoClose: false, start: 0, end: bytes - 1 }),
        createWriteStream(copy, { mode: 0o600, flags: 'wx' }), { signal })
      if ((await stat(copy)).size !== bytes) return null
      return { copy, bytes, key, full }
    })
    if (!snapshot) return { ok: false, code: 'CHANGED' }
    const raw: unknown = JSON.parse(await runner.run(['-I', '-c', DATASET_RENDER, snapshot.copy, format[0], JSON.stringify(request)],
      { signal, timeoutMs: 12000 }))
    const failure = z.object({ error: z.enum(['FORMAT', 'VIEW_REQUEST', 'RASTER_TYPE', 'NO_VALID_DATA']) }).safeParse(raw)
    if (failure.success) return { ok: false, code: failure.data.error }
    const parsed = replySchema.parse(raw)
    return { ok: true, value: parsed.kind === 'metadata' ? { ...parsed, bytes: snapshot.bytes,
      name: basename(snapshot.full), revision: snapshot.key } : parsed }
  } catch (error) {
    const code = signal.aborted ? 'CANCELLED' : (error as NodeJS.ErrnoException | null)?.code ?? 'READ_FAILED'
    return { ok: false, code: ({ ENOENT: 'NOT_FOUND', EACCES: 'PERMISSION', EPERM: 'PERMISSION' } as Record<string, string>)[code] ?? code }
  } finally { if (temporary) await rm(temporary, { recursive: true, force: true }) }
}

// Only explicit drivers, a local copy and schema-validated view coordinates reach GDAL.
const DATASET_RENDER = String.raw`
import base64,io,json,math,sys
from osgeo import gdal,ogr
gdal.UseExceptions()
gdal.SetCacheMax(48 * 1024 * 1024)
gdal.SetConfigOption('OGR_SQLITE_LOAD_EXTENSIONS','NO')
path,driver,raw=sys.argv[1:]
request=json.loads(raw)
def stop(code):
 print(json.dumps({'error':code})); sys.exit(0)
def crs_name(srs):
 if not srs: return ''
 a,b=srs.GetAuthorityName(None),srs.GetAuthorityCode(None)
 return (a+':'+b if a and b else srs.GetName() or '')[:256]
def box(x0,y0,x1,y1):
 if all(math.isfinite(x) for x in (x0,y0,x1,y1)) and x0<=x1 and y0<=y1:
  return dict(west=x0,south=y0,east=x1,north=y1)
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
def shape_parts(g,budget):
 if not g or g.IsEmpty() or budget[0]<=0 or len(budget[1])>=64: return
 tag=ogr.GT_Flatten(g.GetGeometryType())
 if tag in (ogr.wkbPoint,ogr.wkbLineString,ogr.wkbLinearRing,ogr.wkbPolygon):
  rings=[g.GetGeometryRef(i) for i in range(min(64,g.GetGeometryCount()))] if tag==ogr.wkbPolygon else [g]
  paths=[]
  for ring in rings:
   n=ring.GetPointCount()
   if n<1 or n>512 or n>budget[0]:
    return
   ps=[[round(ring.GetX(i),8),round(ring.GetY(i),8)] for i in range(n)]
   if not all(math.isfinite(c) for p in ps for c in p): continue
   budget[0]-=n
   paths.append(ps)
  if paths:
   budget[1].append(dict(kind='polygon' if tag==ogr.wkbPolygon else 'point' if tag==ogr.wkbPoint else 'line',paths=paths))
 else:
  for i in range(min(64,g.GetGeometryCount())):
   shape_parts(g.GetGeometryRef(i),budget)
def get_sample(layer,bounds):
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
      geometry=ogr.GeometryTypeToName(layer.GetGeomType())[:80],featureCount=count if count>=0 else None,
      indexed=bool(layer.TestCapability(ogr.OLCFastSpatialFilter)),bounds=extent(layer)))
  transform=ds.GetGeoTransform(can_return_null=True) if raster else None
  meta=dict(width=ds.RasterXSize,height=ds.RasterYSize,bands=ds.RasterCount,crs=crs_name(ds.GetSpatialRef()),
   resolution=[math.hypot(transform[1],transform[4]),math.hypot(transform[2],transform[5])] if transform else None) if raster else None
  out=dict(kind=mode,format=driver,totalLayers=ds.GetLayerCount(),layers=layers,raster=meta)
 elif mode=='vector' and not raster and request['layer']<ds.GetLayerCount():
  i=request['layer']; offset=request['offset']; layer=ds.GetLayerByIndex(i)
  definition=layer.GetLayerDefn()
  count=definition.GetFieldCount()
  fields=[dict(name=definition.GetFieldDefn(n).GetName()[:256],type=definition.GetFieldDefn(n).GetTypeName()[:64]) for n in range(min(count,24))]
  rows=[]
  # Attribute pages are in source order and independent of the spatial sample.
  total=layer.GetFeatureCount(0)
  if offset==0 or ((total<0 or offset<total) and layer.SetNextByIndex(offset)==ogr.OGRERR_NONE):
   for _ in range(26):
    f=layer.GetNextFeature()
    if not f: break
    rows.append(dict(id=str(f.GetFID()),values=[clean(f.GetField(n)) for n in range(len(fields))]))
  bounds=request['window'] or extent(layer)
  features,limited=get_sample(layer,bounds)
  out=dict(kind=mode,layer=i,offset=offset,more=len(rows)>25 and offset+25<=20000,fields=fields,totalFields=count,
   rows=rows[:25],bounds=bounds,features=features,sampleLimited=limited or not bounds)
 elif mode=='raster' and raster and request['band']<=ds.RasterCount:
  import numpy as np
  from PIL import Image
  band=ds.GetRasterBand(request['band'])
  if gdal.DataTypeIsComplex(band.DataType): stop('RASTER_TYPE')
  scale=min(640/ds.RasterXSize,420/ds.RasterYSize,1)
  width=max(1,int(ds.RasterXSize*scale)); height=max(1,int(ds.RasterYSize*scale))
  values=band.ReadAsArray(buf_xsize=width,buf_ysize=height,buf_type=gdal.GDT_Float64,resample_alg=gdal.GRIORA_NearestNeighbour)
  mask=band.GetMaskBand().ReadAsArray(buf_xsize=width,buf_ysize=height,buf_type=gdal.GDT_Byte,resample_alg=gdal.GRIORA_NearestNeighbour)
  if values is None or mask is None: stop('FORMAT')
  valid=np.isfinite(values)&(mask!=0); nd=band.GetNoDataValue()
  if nd is not None: valid &= values!=nd
  if not valid.any(): stop('NO_VALID_DATA')
  low=float(values[valid].min()); high=float(values[valid].max())
  gray=np.zeros(values.shape,dtype=np.uint8)
  if high>low:
   m=max(abs(high),abs(low))
   gray[valid]=np.rint((values[valid]/m-low/m)/(high/m-low/m)*255).astype(np.uint8)
  else: gray[valid]=127
  image=Image.fromarray(gray).convert('RGBA')
  image.putalpha(Image.fromarray(np.where(valid,255,0).astype(np.uint8)))
  buffer=io.BytesIO(); image.save(buffer,format='PNG')
  out=dict(kind=mode,band=request['band'],image='data:image/png;base64,'+base64.b64encode(buffer.getvalue()).decode(),
   sampledWidth=width,sampledHeight=height,dataType=gdal.GetDataTypeName(band.DataType),noData=None if nd is None else str(nd),
   range=[low,high],overviews=band.GetOverviewCount())
 else: stop('VIEW_REQUEST')
 print(json.dumps(out,separators=(',',':'),allow_nan=False))
except Exception:
 stop('FORMAT')
`

/** Bounded, offline, read-only GIS data preview. Never passes an arbitrary live path to GDAL. */
import { constants } from 'node:fs'
import { lstat, realpath, open, mkdtemp, writeFile, rm, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, relative, sep, isAbsolute, join, extname, basename } from 'node:path'
import { createHash } from 'node:crypto'
import type { PreviewRunner } from './runner.ts'
import type { GisPreview, PreviewResult } from './types.ts'
import { decodeRender } from './decode.ts'

/** Largest input accepted for a static thumbnail, in bytes. */
export const PREVIEW_MAX_BYTES = 16 * 1024 * 1024
class PreviewError extends Error { constructor(readonly code: string) { super(code) } }
const reject = (code: string): never => { throw new PreviewError(code) }
function within(root: string, full: string): boolean {
  const part = relative(root, full)
  return part !== '' && part !== '..' && !part.startsWith(`..${sep}`) && !isAbsolute(part)
}
/**
 * Read a pinned regular file within both authorized roots.
 * @param workspace - Root authorized by the deployment.
 * @param sessionRoot - Working directory authorized by the Session.
 * @param path - Workspace file to preview.
 * @param maxBytes - Maximum permitted input size in bytes.
 * @param consume - Reads the open file before the handle is released.
 * @returns Result of consuming the pinned file.
 */
export async function withPreviewFile<T>(
  workspace: string, sessionRoot: string, path: string, maxBytes: number,
  consume: (file: FileHandle, size: number, path: string, modifiedAt: string) => Promise<T>,
): Promise<T> {
  if (!workspace || !sessionRoot || !path || path.includes('\0') || path.length > 4096 || /^(?:[a-z][a-z0-9+.-]*:|\/vsi)/i.test(path)) reject('PATH')
  // Do not canonicalize away a symlink in either authorization root.
  const root = resolve(workspace)
  const session = resolve(sessionRoot)
  for (const original of [root, session]) {
    let parent: string = sep
    for (const name of original.split(sep).filter(Boolean)) {
      parent = join(parent, name)
      if ((await lstat(parent)).isSymbolicLink()) reject('SYMLINK')
    }
    if (await realpath(original) !== original) reject('CHANGED')
  }
  const full = resolve(session, path)
  if (!within(root, full) || !within(session, full)) reject('OUTSIDE_WORKSPACE')
  // Walk from filesystem root too: a symlink in a parent of the allowed root is not a bypass.
  let component: string = sep
  for (const name of full.split(sep).filter(Boolean)) {
    component = join(component, name)
    const info = await lstat(component)
    if (info.isSymbolicLink()) reject('SYMLINK')
  }
  const checkSidecars = async () => {
    if (!/\.gpkg$/i.test(full)) return
    for (const suffix of ['-wal', '-shm', '-journal']) {
      try { await lstat(full + suffix) }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
      reject('BUSY_DATASET')
    }
  }
  await checkSidecars()
  const info = await lstat(full)
  if (!info.isFile()) reject('NOT_FILE')
  if ((info.mode & 0o444) === 0) reject('PERMISSION')
  if (info.size > maxBytes) reject('TOO_LARGE')
  const fd = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await fd.stat({ bigint: true })
    if (!stat.isFile() || stat.dev !== BigInt(info.dev) || stat.ino !== BigInt(info.ino)) reject('CHANGED')
    const actual = await realpath(`/proc/self/fd/${fd.fd}`)
    if (actual !== full || !within(root, actual) || !within(session, actual)) reject('CHANGED')
    if (stat.size > maxBytes) reject('TOO_LARGE')
    if (stat.size === 0n) reject('FORMAT')
    const result = await consume(fd, Number(stat.size), full, new Date(Number(stat.mtimeMs)).toISOString())
    await checkSidecars()
    const after = await fd.stat({ bigint: true })
    const named = await lstat(full, { bigint: true })
    if (after.size !== stat.size || after.mtimeNs !== stat.mtimeNs || after.ctimeNs !== stat.ctimeNs
      || named.dev !== stat.dev || named.ino !== stat.ino) reject('CHANGED')
    return result
  } finally { await fd.close() }
}

/**
 * Snapshot the legacy, bounded thumbnail input.
 * @param workspace - Root authorized by the deployment.
 * @param sessionRoot - Working directory authorized by the Session.
 * @param path - Workspace file to preview.
 * @returns Input bytes, resolved path and modification time.
 */
export async function snapshotBytes(
  workspace: string, sessionRoot: string, path: string,
): Promise<{ bytes: Buffer; path: string; modifiedAt: string }> {
  return withPreviewFile(workspace, sessionRoot, path, PREVIEW_MAX_BYTES, async (fd, size, full, modifiedAt) => {
    const bytes = Buffer.alloc(size)
    let position = 0
    while (position < size) {
      const { bytesRead } = await fd.read(bytes, position, size - position, position)
      if (bytesRead === 0) reject('CHANGED')
      position += bytesRead
    }
    return { bytes, path: full, modifiedAt }
  })
}

// Fixed program, isolated Python, no interpolation of path/SQL/HTML. Output is a metadata-free PNG.
// Point/line/polygon geometry comes exclusively from OGR; coordinates are projected to the actual bbox.
/** Isolated renderer program for the pinned input snapshot. */
export const RENDER = String.raw`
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
`
/**
 * Snapshot and render only files accepted by both configured and Session workspace boundaries.
 * @param engine - Isolated thumbnail runner.
 * @param workspace - Root authorized by the deployment.
 * @param sessionRoot - Working directory authorized by the Session.
 * @param path - Workspace file to preview.
 * @param signal - Cancels the operation.
 * @returns Static preview or a safe refusal code.
 */
export async function readPreview(
  engine: PreviewRunner, workspace: string, sessionRoot: string, path: string, signal: AbortSignal,
): Promise<PreviewResult> {
  let temporary: string | undefined
  try {
    signal.throwIfAborted()
    const kind = extname(path).slice(1).toLowerCase()
    if (!['gpkg', 'png', 'jpg', 'jpeg', 'tif', 'tiff'].includes(kind)) reject('FORMAT')
    const file = await snapshotBytes(workspace, sessionRoot, path)
    signal.throwIfAborted()
    temporary = await mkdtemp(join(tmpdir(), 'dsh-gis-preview-'))
    const copy = join(temporary, `snapshot.${kind}`)
    await writeFile(copy, file.bytes, { mode: 0o600 })
    const value = decodeRender(await engine.run(['-I', '-c', RENDER, copy, kind], { signal, timeoutMs: 10000 }))
    const preview: GisPreview = {
      name: basename(file.path), path: file.path,
      sha256: createHash('sha256').update(file.bytes).digest('hex'),
      format: value.format, image: value.image, layers: value.layers,
      source: { sessionId: '', callId: null, qc: null, recordedHash: null, verified: false },
    }
    if (value.format === 'GeoTIFF') {
      preview.bandCount = value.bandCount
      preview.crs = value.crs
      preview.resolution = value.resolution
      preview.noData = value.noData
      preview.range = value.range
      preview.scienceStatus = value.scienceStatus
      preview.display = value.display
      preview.maskType = value.maskType
    }
    if (value.bbox !== undefined) preview.bbox = value.bbox
    if (value.dimensions !== undefined) preview.dimensions = value.dimensions
    if (value.renderedFeatures !== undefined) preview.renderedFeatures = value.renderedFeatures
    if (value.vertices !== undefined) preview.vertices = value.vertices
    if (value.format === 'GPKG' && 'map' in value && value.map) preview.map = value.map
    return { ok: true, value: preview }
  } catch (error) {
    const code = signal.aborted ? 'CANCELLED' : error instanceof PreviewError ? error.code : typeof error === 'object' && error && 'code' in error ? String(error.code) : 'READ_FAILED'
    return { ok: false, code: ({ ENOENT: 'NOT_FOUND', EACCES: 'PERMISSION', EPERM: 'PERMISSION' } as Record<string, string>)[code] ?? code }
  } finally { if (temporary) await rm(temporary, { recursive: true, force: true }) }
}

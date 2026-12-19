"""Remap explicit categorical labels and preserve their native grid."""
from hashlib import sha256
import json
import math
from pathlib import Path
import os
import resource
import sys

PROFILE = json.loads(Path('/app/backend-profile.json').read_text())
LIMITS = PROFILE['limits']


class Refusal(Exception):
    pass


def require(condition, code):
    if not condition:
        raise Refusal(code)


def backend():
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = LIMITS['addressSpaceBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    for kind, value in (
        (resource.RLIMIT_AS, as_limit),
        (resource.RLIMIT_CPU, LIMITS['cpuSeconds']),
        (resource.RLIMIT_FSIZE, LIMITS['maxRasterOutputBytes']),
        (resource.RLIMIT_CORE, 0),
    ):
        resource.setrlimit(kind, (value, value))
    require(sys.version_info[:2] == (3, 14), 'BACKEND_UNAVAILABLE')
    sys.path.append('/usr/lib64/python3.14/site-packages')
    from osgeo import gdal, osr
    import numpy as np
    gdal.UseExceptions()
    osr.UseExceptions()
    cache_bytes = LIMITS['gdalCacheBytes']
    if 'GDAL_CACHEMAX' in os.environ:
        cache_bytes = min(cache_bytes, int(os.environ['GDAL_CACHEMAX']) << 20)
    gdal.SetCacheMax(cache_bytes)
    version = gdal.VersionInfo('RELEASE_NAME')
    proj = '.'.join(map(str, (osr.GetPROJVersionMajor(), osr.GetPROJVersionMinor(), osr.GetPROJVersionMicro())))
    db = Path('/usr/share/proj/proj.db')
    require(version == PROFILE['gdal'] and proj == PROFILE['proj'] and np.__version__ == PROFILE['numpy']
            and sha256(db.read_bytes()).hexdigest() == PROFILE['projDatabaseSha256'], 'BACKEND_UNAVAILABLE')
    require(gdal.GetDriverByName('GTiff') is not None,
            'BACKEND_UNAVAILABLE')
    return gdal, osr, np



def open_grid(gdal, osr, path):
    with path.open('rb') as file:
        require(file.read(4) in (b'II*\x00', b'MM\x00*'), 'INVALID_RASTER')
    try:
        dataset = gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=['GTiff'])
    except RuntimeError as exc:
        raise Refusal('INVALID_RASTER') from exc
    require(dataset.GetFileList() == [str(path)] and not dataset.GetSubDatasets(), 'INVALID_RASTER')
    width, height = dataset.RasterXSize, dataset.RasterYSize
    require(0 < width <= LIMITS['maxDimension'] and 0 < height <= LIMITS['maxDimension']
            and width * height <= LIMITS['maxPixels'], 'BUDGET_EXCEEDED')
    transform = dataset.GetGeoTransform(can_return_null=True)
    crs = dataset.GetSpatialRef()
    registration = dataset.GetMetadataItem('AREA_OR_POINT')
    require(transform is not None and all(map(math.isfinite, transform))
            and transform[1] > 0 and transform[5] < 0 and transform[2] == transform[4] == 0
            and registration in ('Area', 'Point') and dataset.GetGCPCount() == 0
            and not dataset.GetMetadata('RPC') and not dataset.GetMetadata('GEOLOCATION')
            and crs is not None and not crs.IsCompound() and crs.GetAxesCount() == 2, 'UNSUPPORTED_GRID')
    if crs.IsGeographic() and math.isclose(crs.GetAngularUnits(),math.pi/180,rel_tol=1e-12):
        units = 'degree'
    elif crs.IsProjected() and crs.GetLinearUnits() == 1:
        units = 'metre'
    else:
        raise Refusal('UNSUPPORTED_GRID')
    crs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    wkt = crs.ExportToWkt(['FORMAT=WKT2_2019'])
    require(0 < len(wkt) <= 2048, 'UNSUPPORTED_GRID')
    return dataset, crs, dict(dimensions=[width,height], geotransform=transform, pixelRegistration=registration, crsWkt=wkt, coordinateUnit=units)


ROW_BLOCK = 128
NODATA = 0
UNKNOWN = 255
OUTPUT = '/output/reference-mask.tif'


def categorical_band(gdal, raster, declaration):
    require(raster.RasterCount == 1, 'BAND_INVALID')
    band = raster.GetRasterBand(1)
    dtype = gdal.GetDataTypeName(band.DataType)
    ranges = {'Byte':(0,255),'UInt16':(0,65535),'Int16':(-32768,32767)}
    require(dtype in ranges and band.GetScale() in (None,1.0) and band.GetOffset() in (None,0.0)
            and band.GetColorInterpretation() != gdal.GCI_AlphaBand
            and band.GetMaskFlags() in (0,gdal.GMF_ALL_VALID,gdal.GMF_NODATA,gdal.GMF_PER_DATASET), 'BAND_INVALID')
    nodata = band.GetNoDataValue()
    require(nodata == declaration['sourceNoData'], 'NODATA_MISMATCH')
    low,high = ranges[dtype]
    declared_values = [entry['sourceValue'] for entry in declaration['classMap']] + declaration['unknownValues']
    if nodata is not None:
        declared_values.append(nodata)
    require(all(low<=value<=high for value in declared_values), 'CLASS_MAP_INVALID')
    return band, dtype, low, high


def lookup_table(np, declaration, low, high):
    lookup = np.full(high-low+1,-1,dtype=np.int16)
    for entry in declaration['classMap']:
        lookup[entry['sourceValue']-low] = entry['classCode']
    for value in declaration['unknownValues']:
        lookup[value-low] = UNKNOWN
    return lookup


def translate_rows(gdal, np, band, lookup, low, nodata, row, size, width):
    source = band.ReadAsArray(0,row,width,size).astype(np.int32)
    source_nodata = source==nodata if nodata is not None else np.zeros(source.shape,dtype=bool)
    if band.GetMaskFlags() in (0,gdal.GMF_PER_DATASET):
        masked = (band.GetMaskBand().ReadAsArray(0,row,width,size)==0) & ~source_nodata
    else:
        masked = np.zeros(source.shape,dtype=bool)
    eligible = ~(source_nodata|masked)
    mapped = lookup[source[eligible]-low]
    require(np.all(mapped>=0),'CLASS_VALUE_UNDECLARED')
    result = np.full(source.shape,NODATA,dtype=np.uint8)
    result[eligible] = mapped
    return result,int(np.count_nonzero(source_nodata)),int(np.count_nonzero(masked))


def prepare(gdal, osr, np, declaration):
    source,crs,grid = open_grid(gdal,osr,Path('/input/classes.tif'))
    band,dtype,low,high = categorical_band(gdal,source,declaration)
    width,height = grid['dimensions']
    lookup = lookup_table(np,declaration,low,high)
    nodata = declaration['sourceNoData']
    histogram = np.zeros(256,dtype=np.int64)
    source_nodata = source_masked = 0
    options = ['TILED=YES','COMPRESS=DEFLATE','NUM_THREADS=1','BIGTIFF=NO','PHOTOMETRIC=MINISBLACK']
    with gdal.GetDriverByName('GTiff').Create(OUTPUT,width,height,1,gdal.GDT_Byte,options=options) as out:
        out.SetGeoTransform(grid['geotransform'])
        out.SetSpatialRef(crs)
        out.SetMetadataItem('AREA_OR_POINT',grid['pixelRegistration'])
        label = out.GetRasterBand(1)
        label.SetDescription('reference_class_code')
        label.SetNoDataValue(NODATA)
        for row in range(0,height,ROW_BLOCK):
            values,missing,masked = translate_rows(gdal,np,band,lookup,low,nodata,row,min(ROW_BLOCK,height-row),width)
            source_nodata += missing
            source_masked += masked
            histogram += np.bincount(values.ravel(),minlength=256)
            label.WriteArray(values,0,row)
    verified,vcrs,vgrid = open_grid(gdal,osr,Path(OUTPUT))
    require(vcrs.IsSame(crs) and verified.RasterCount == 1 and
            all(vgrid[key]==grid[key] for key in ('dimensions','geotransform','pixelRegistration')), 'OUTPUT_QC_FAILED')
    label = verified.GetRasterBand(1)
    require(label.DataType==gdal.GDT_Byte and label.GetNoDataValue()==NODATA
            and label.GetDescription()=='reference_class_code', 'OUTPUT_QC_FAILED')
    for row in range(0,height,ROW_BLOCK):
        size = min(ROW_BLOCK,height-row)
        expected,_,_ = translate_rows(gdal,np,band,lookup,low,nodata,row,size,width)
        require(np.array_equal(label.ReadAsArray(0,row,width,size),expected), 'OUTPUT_QC_FAILED')
    counts = dict(mapped=int(histogram[1:255].sum()),unknown=int(histogram[UNKNOWN]),
                  sourceNoData=source_nodata,sourceMasked=source_masked)
    require(histogram[NODATA]==source_nodata+source_masked and sum(counts.values())==width*height,'OUTPUT_QC_FAILED')
    classes = [dict(code=entry['code'],pixels=int(histogram[entry['code']])) for entry in declaration['classes']]
    return dict(status='ok',**grid,pixelCount=width*height,sourceDatatype=dtype,counts=counts,classCounts=classes)


def agreement_band(gdal,dataset):
    require(dataset.RasterCount==1,'BAND_INVALID')
    band=dataset.GetRasterBand(1)
    require(band.DataType==gdal.GDT_Byte and band.GetNoDataValue()==0
            and band.GetScale() in (None,1.0) and band.GetOffset() in (None,0.0)
            and band.GetColorInterpretation()!=gdal.GCI_AlphaBand
            and band.GetMaskFlags() in (0,gdal.GMF_ALL_VALID,gdal.GMF_NODATA,gdal.GMF_PER_DATASET),'BAND_INVALID')
    return band


def region_pixels(gdal,np,band,window,lookup):
    raw=band.ReadAsArray(*window)
    nodata=raw==NODATA
    if band.GetMaskFlags() in (0,gdal.GMF_PER_DATASET):
        nodata |= band.GetMaskBand().ReadAsArray(*window)==0
    unknown=(raw==UNKNOWN) & ~nodata
    indices=lookup[raw]
    require(np.all(nodata|unknown|(indices>=0)),'CLASS_VALUE_UNDECLARED')
    return indices,nodata,unknown


def compare_regions(gdal,osr,np,request):
    reference,rcrs,grid=open_grid(gdal,osr,Path('/input/reference.tif'))
    candidate,ccrs,other=open_grid(gdal,osr,Path('/input/candidate.tif'))
    require(rcrs.IsSame(ccrs) and all(grid[key]==other[key] for key in
            ('dimensions','geotransform','pixelRegistration','coordinateUnit')),'GRID_MISMATCH')
    bands=(agreement_band(gdal,reference),agreement_band(gdal,candidate))
    lookup=np.full(256,-1,dtype=np.int16)
    codes=request['codes']
    for index,code in enumerate(codes):
        lookup[code]=index
    width,height=grid['dimensions']
    size=len(codes)
    summaries=[]
    for region in request['regions']:
        left,top,w,h=(region[key] for key in ('column','row','width','height'))
        require(0<=left<width and 0<=top<height and left+w<=width and top+h<=height,'REGION_OUTSIDE')
        missing=unassigned=0
        flat=np.zeros(size*size,dtype=np.int64)
        for row in range(top,top+h,ROW_BLOCK):
            window=(left,row,w,min(ROW_BLOCK,top+h-row))
            (base,b_missing,b_unknown),(comp,c_missing,c_unknown)=[
                region_pixels(gdal,np,band,window,lookup) for band in bands]
            nodata=b_missing|c_missing
            unknown=(b_unknown|c_unknown) & ~nodata
            eligible=~(nodata|unknown)
            flat += np.bincount(base[eligible]*size+comp[eligible],minlength=size*size)
            missing += int(np.count_nonzero(nodata))
            unassigned += int(np.count_nonzero(unknown))
        require(int(flat.sum())+missing+unassigned==w*h,'OUTPUT_QC_FAILED')
        summaries.append(dict(id=region['id'],excludedNoData=missing,excludedUnknown=unassigned,
                              matrix=flat.reshape(size,size).tolist()))
    result=dict(grid=grid,regions=summaries)
    Path('/output/matrices.json').write_text(json.dumps(result,allow_nan=False,separators=(',',':')))
    return dict(status='agreement')



def main():
    try:
        gdal,osr,np = backend()
        if sys.argv[1:] == ['--probe']:
            result = dict(status='ready', build='GDAL 3.11.5 / PROJ 9.6.2 / NumPy 2.3.5')
        elif sys.argv[1:] == ['--agreement']:
            result = compare_regions(gdal,osr,np,json.loads(Path('/input/comparison.json').read_text()))
        else:
            result = prepare(gdal,osr,np,json.loads(Path('/input/labels.json').read_text()))
    except Refusal as exc:
        result = dict(status='error',code=str(exc))
    except Exception:
        result = dict(status='error',code='BACKEND_FAILED')
    print(json.dumps(result,allow_nan=False,separators=(',',':')))


if __name__ == '__main__':
    main()

"""Compute mask-aware NDVI differences and threshold classes."""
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
            and math.isfinite(transform[0] + width * transform[1])
            and math.isfinite(transform[3] + height * transform[5])
            and transform[1] > 0 and transform[5] < 0 and transform[2] == transform[4] == 0
            and registration in ('Area', 'Point') and dataset.GetGCPCount() == 0
            and not dataset.GetMetadata('RPC') and not dataset.GetMetadata('GEOLOCATION')
            and crs is not None and crs.IsProjected() and not crs.IsCompound()
            and crs.GetAxesCount() == 2 and crs.GetLinearUnits() == 1, 'UNSUPPORTED_GRID')
    crs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    wkt = crs.ExportToWkt(['FORMAT=WKT2_2019'])
    require(0 < len(wkt) <= 2048, 'UNSUPPORTED_GRID')
    return dataset, crs, dict(dimensions=[width,height], geotransform=transform, pixelRegistration=registration, crsWkt=wkt)


STRIPE_HEIGHT = 128
OUTPUTS = [('delta.tif','ndvi_delta',float('nan')),('change-class.tif','candidate_change',0)]


def pair_inputs(gdal,osr):
    reference,crs,grid=open_grid(gdal,osr,Path('/input/before.tif'))
    after,after_crs,after_grid=open_grid(gdal,osr,Path('/input/after.tif'))
    mask,mask_crs,mask_grid=open_grid(gdal,osr,Path('/input/mask.tif'))
    for other,projection in ((after_grid,after_crs),(mask_grid,mask_crs)):
        require(crs.IsSame(projection) and all(grid[key]==other[key] for key in
                ('dimensions','geotransform','pixelRegistration')),'GRID_MISMATCH')
    require(all(dataset.RasterCount==1 for dataset in (reference,after,mask)),'BAND_INVALID')
    for dataset in (reference,after):
        band=dataset.GetRasterBand(1)
        require(band.DataType==gdal.GDT_Float32 and band.GetUnitType()=='1'
                and not math.isinf(band.GetNoDataValue() or 0)
                and band.GetScale() in (None,1) and band.GetOffset() in (None,0)
                and band.GetMaskFlags() in (0,gdal.GMF_ALL_VALID,gdal.GMF_PER_DATASET,gdal.GMF_NODATA),'BAND_INVALID')
    qa=mask.GetRasterBand(1)
    nodata=qa.GetNoDataValue()
    require(qa.DataType==gdal.GDT_Byte and nodata in (None,255)
            and qa.GetMaskFlags()==(gdal.GMF_ALL_VALID if nodata is None else gdal.GMF_NODATA)
            and qa.GetScale() in (None,1) and qa.GetOffset() in (None,0)
            and qa.GetColorInterpretation() not in (gdal.GCI_AlphaBand,gdal.GCI_PaletteIndex),'MASK_SCHEMA_INVALID')
    return (reference,after,mask),crs,grid


def ndvi_rows(gdal,np,band,window):
    pixels=band.ReadAsArray(*window).astype(np.float64)
    valid=np.isfinite(pixels)
    nodata=band.GetNoDataValue()
    if nodata is not None and math.isfinite(nodata):
        valid &= pixels!=nodata
    if band.GetMaskFlags() in (0,gdal.GMF_PER_DATASET):
        valid &= band.GetMaskBand().ReadAsArray(*window)!=0
    return pixels,valid


def difference_rows(gdal,np,bands,window,negative,positive):
    before,valid_before=ndvi_rows(gdal,np,bands[0],window)
    after,valid_after=ndvi_rows(gdal,np,bands[1],window)
    qa=bands[2].ReadAsArray(*window)
    require(np.all((qa==0)|(qa==1)|(qa==255)),'MASK_VALUE_INVALID')
    included=qa==1
    usable=included&valid_before&valid_after
    x,y=before[usable],after[usable]
    require(np.all((abs(x)<=1)&(abs(y)<=1)),'NDVI_VALUE_INVALID')
    difference=(y-x).astype(np.float32)
    # Compare the stored Float32 value with the declared binary64 thresholds.
    canonical=difference.astype(np.float64)
    values=np.full(before.shape,np.nan,dtype=np.float32)
    values[usable]=difference
    categories=np.zeros(before.shape,dtype=np.uint8)
    categories[qa==255]=255
    categories[usable]=np.where(canonical<negative,1,np.where(canonical>=positive,3,2))
    counts=dict(negative=int(np.count_nonzero(categories==1)),between=int(np.count_nonzero(categories==2)),
                positive=int(np.count_nonzero(categories==3)),valid=difference.size,
                maskExcluded=int(np.count_nonzero(qa==0)),maskUnknown=int(np.count_nonzero(qa==255)),
                invalidInput=int(np.count_nonzero(included&~usable)))
    extrema=(float(difference.min()),float(difference.max())) if difference.size else (None,None)
    return values,categories,counts,extrema


def compute(gdal,osr,np,request):
    from contextlib import ExitStack
    sources,crs,grid=pair_inputs(gdal,osr)
    bands=[source.GetRasterBand(1) for source in sources]
    width,height=grid['dimensions']
    negative,positive=request['negative_threshold'],request['positive_threshold']
    options=['TILED=YES','COMPRESS=DEFLATE','NUM_THREADS=1','BIGTIFF=NO']
    ranges=[(row,min(STRIPE_HEIGHT,height-row)) for row in range(0,height,STRIPE_HEIGHT)]
    counts={}
    minimum=maximum=None
    with ExitStack() as stack:
        output_bands=[]
        for (filename,description,marker),dtype in zip(OUTPUTS,(gdal.GDT_Float32,gdal.GDT_Byte),strict=True):
            ds=stack.enter_context(gdal.GetDriverByName('GTiff').Create('/output/'+filename,width,height,1,dtype,options=options))
            ds.SetGeoTransform(grid['geotransform'])
            ds.SetSpatialRef(crs)
            ds.SetMetadataItem('AREA_OR_POINT',grid['pixelRegistration'])
            band=ds.GetRasterBand(1)
            band.SetDescription(description)
            band.SetNoDataValue(marker)
            if dtype==gdal.GDT_Float32:
                band.SetUnitType('1')
            output_bands.append(band)
        for row,size in ranges:
            delta,categories,tally,(low,high)=difference_rows(gdal,np,bands,(0,row,width,size),negative,positive)
            for key,value in tally.items():
                counts[key]=counts.get(key,0)+value
            if low is not None:
                minimum=low if minimum is None else min(minimum,low)
                maximum=high if maximum is None else max(maximum,high)
            output_bands[0].WriteArray(delta,0,row)
            output_bands[1].WriteArray(categories,0,row)
    require(counts['valid']>0,'NO_VALID_PIXELS')
    verified=[]
    for (filename,description,marker),dtype in zip(OUTPUTS,(gdal.GDT_Float32,gdal.GDT_Byte),strict=True):
        ds,projection,actual_grid=open_grid(gdal,osr,Path('/output/'+filename))
        require(ds.RasterCount==1 and crs.IsSame(projection) and all(actual_grid[key]==grid[key] for key in
                ('dimensions','geotransform','pixelRegistration')),'OUTPUT_QC_FAILED')
        band=ds.GetRasterBand(1)
        actual_marker=band.GetNoDataValue()
        require(band.DataType==dtype and band.GetDescription()==description and actual_marker is not None
                and (math.isnan(actual_marker) and band.GetUnitType()=='1' if math.isnan(marker) else actual_marker==marker),
                'OUTPUT_QC_FAILED')
        verified.append((ds,band))
    observed_valid = 0
    observed_min = observed_max = None
    for row,size in ranges:
        values,categories,*_=difference_rows(gdal,np,bands,(0,row,width,size),negative,positive)
        stored = verified[0][1].ReadAsArray(0,row,width,size)
        stored_classes = verified[1][1].ReadAsArray(0,row,width,size)
        require(np.array_equal(stored,values,equal_nan=True)
                and np.array_equal(stored_classes,categories),'OUTPUT_QC_FAILED')
        finite = np.isfinite(stored)
        observed_valid += int(finite.sum())
        require(np.array_equal(finite, (stored_classes >= 1) & (stored_classes <= 3)), 'OUTPUT_QC_FAILED')
        if finite.any():
            lo, hi = float(stored[finite].min()), float(stored[finite].max())
            observed_min = lo if observed_min is None else min(observed_min, lo)
            observed_max = hi if observed_max is None else max(observed_max, hi)
    require((observed_valid, observed_min, observed_max) == (counts['valid'], minimum, maximum), 'OUTPUT_QC_FAILED')
    counts['valid'] = observed_valid
    return dict(status='ok',**grid,pixelCount=width*height,counts=counts,minimum=observed_min,maximum=observed_max)


def main():
    try:
        gdal,osr,np=backend()
        if sys.argv[1:]==['--probe']:
            result=dict(status='ready',build='GDAL 3.11.5 / PROJ 9.6.2 / NumPy 2.3.5')
        else:
            result=compute(gdal,osr,np,json.loads(Path('/input/request.json').read_text()))
    except Refusal as exc:
        result=dict(status='error',code=str(exc))
    except Exception:
        result=dict(status='error',code='BACKEND_FAILED')
    print(json.dumps(result,allow_nan=False,separators=(',',':')))


if __name__=='__main__':
    main()

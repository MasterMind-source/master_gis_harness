"""Compute McFeeters NDWI on a verified physical reflectance grid."""
from hashlib import sha256
import json
import math
from pathlib import Path
import os
import resource
import sys

PROFILE = json.loads(Path('/input/backend-profile.json').read_text())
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


DENOMINATOR_MINIMUM = 1e-6
ROW_BLOCK = 128


def source_band(gdal, source, index, role):
    require(1 <= index <= source.RasterCount <= 32, 'BAND_INVALID')
    band = source.GetRasterBand(index)
    mask_flags = band.GetMaskFlags()
    require(band.DataType == gdal.GDT_Float32 and band.GetUnitType() == '1'
            and not math.isinf(band.GetNoDataValue() or 0)
            and band.GetScale() in (None,1.0) and band.GetOffset() in (None,0.0), 'UNIT_INVALID')
    require(mask_flags in (0,gdal.GMF_ALL_VALID,gdal.GMF_NODATA,gdal.GMF_PER_DATASET)
            and band.GetColorInterpretation() not in (gdal.GCI_AlphaBand,gdal.GCI_PaletteIndex)
            and band.GetDescription() == role, 'BAND_INVALID')
    return band


def stripe(gdal, np, band, width, row, height):
    values = band.ReadAsArray(0,row,width,height).astype(np.float64)
    marker = band.GetNoDataValue()
    nodata = np.zeros(values.shape,dtype=bool)
    if marker is not None:
        nodata = np.isnan(values) if math.isnan(marker) else values == marker
    nonfinite = ~np.isfinite(values) & ~nodata
    eligible = ~(nodata | nonfinite)
    masked = np.zeros(values.shape,dtype=bool)
    if band.GetMaskFlags() in (0,gdal.GMF_PER_DATASET):
        masked = (band.GetMaskBand().ReadAsArray(0,row,width,height) == 0) & eligible
    valid = eligible & ~masked
    out_of_nominal = valid & ((values < 0) | (values > 1))
    counts = dict(noData=np.count_nonzero(nodata), nonfinite=np.count_nonzero(nonfinite),
                  masked=np.count_nonzero(masked), valid=np.count_nonzero(valid),
                  outsideNominal=np.count_nonzero(out_of_nominal))
    return values,valid,counts


def index_rows(gdal, np, visible, nir, ndvi, width, row, height):
    v,visible_valid,visible_counts = stripe(gdal,np,visible,width,row,height)
    n,nir_valid,nir_counts = stripe(gdal,np,nir,width,row,height)
    paired = visible_valid & nir_valid
    # Only evaluate finite, unmasked pairs, including any valid signed reflectance.
    denominators = v[paired] + n[paired]
    absolute = np.abs(denominators)
    usable = absolute >= DENOMINATOR_MINIMUM if ndvi else absolute > DENOMINATOR_MINIMUM
    difference = n[paired] - v[paired] if ndvi else v[paired] - n[paired]
    selected = difference[usable] / denominators[usable]
    paired_output = np.full(denominators.shape,np.nan,dtype=np.float32)
    paired_output[usable] = selected.astype(np.float32)
    finite = paired_output[usable]
    require(np.isfinite(finite).all(), 'OUTPUT_QC_FAILED')
    values = np.full(v.shape,np.nan,dtype=np.float32)
    values[paired] = paired_output
    counts = dict(invalidInput=values.size-denominators.size, nearZeroDenominator=denominators.size-finite.size,
                  valid=finite.size, outsideNominal=np.count_nonzero((finite < -1) | (finite > 1)))
    extremes = (float(finite.min()),float(finite.max())) if finite.size else (None,None)
    return values,counts,(visible_counts,nir_counts),extremes


def add_counts(total,counts):
    for key,value in counts.items():
        total[key] = total.get(key,0) + int(value)


def compute(gdal, osr, np, request):
    source,crs,grid = open_grid(gdal,osr,Path('/input/reflectance.tif'))
    width,height = grid['dimensions']
    require(request.get('index') in ('ndvi', 'NDWI_MCFEETERS'), 'BAND_INVALID')
    ndvi = request['index'] == 'ndvi'
    band_map = request['bandMap']
    visible_role = 'red' if ndvi else 'green'
    require(set(band_map) == {visible_role, 'nir'}
            and all(type(index) is int for index in band_map.values())
            and band_map[visible_role] != band_map['nir'], 'BAND_INVALID')
    index_name = 'ndvi' if ndvi else 'NDWI_MCFEETERS'
    output = '/output/ndvi.tif' if ndvi else '/output/ndwi.tif'
    visible,nir = [source_band(gdal,source,request['bandMap'][role],role) for role in (visible_role,'nir')]
    output_counts,visible_counts,nir_counts = {},{},{}
    minimum = maximum = None
    options = ['TILED=YES','COMPRESS=DEFLATE','PREDICTOR=3','NUM_THREADS=1','BIGTIFF=NO']
    with gdal.GetDriverByName('GTiff').Create(output,width,height,1,gdal.GDT_Float32,options=options) as out:
        out.SetGeoTransform(grid['geotransform'])
        out.SetSpatialRef(crs)
        out.SetMetadataItem('AREA_OR_POINT',grid['pixelRegistration'])
        band = out.GetRasterBand(1)
        band.SetDescription(index_name)
        band.SetUnitType('1')
        band.SetNoDataValue(float('nan'))
        for row in range(0,height,ROW_BLOCK):
            values,counts,input_counts,(low,high) = index_rows(gdal,np,visible,nir,ndvi,width,row,min(ROW_BLOCK,height-row))
            add_counts(output_counts,counts)
            for total,new_counts in zip((visible_counts,nir_counts),input_counts,strict=True):
                add_counts(total,new_counts)
            if low is not None:
                minimum = low if minimum is None else min(minimum,low)
                maximum = high if maximum is None else max(maximum,high)
            band.WriteArray(values,0,row)
    verified,vcrs,vgrid = open_grid(gdal,osr,Path(output))
    require(vcrs.IsSame(crs) and verified.RasterCount == 1 and
            all(vgrid[key]==grid[key] for key in ('dimensions','geotransform','pixelRegistration')), 'OUTPUT_QC_FAILED')
    band = verified.GetRasterBand(1)
    marker = band.GetNoDataValue()
    require(band.DataType==gdal.GDT_Float32 and marker is not None and math.isnan(marker)
            and band.GetDescription()==index_name and band.GetUnitType()=='1', 'OUTPUT_QC_FAILED')
    readback_valid = readback_outside = 0
    for row in range(0,height,ROW_BLOCK):
        size = min(ROW_BLOCK,height-row)
        expect,*_ = index_rows(gdal,np,visible,nir,ndvi,width,row,size)
        stored = band.ReadAsArray(0,row,width,size)
        require(np.array_equal(stored,expect,equal_nan=True), 'OUTPUT_QC_FAILED')
        finite = stored[np.isfinite(stored)]
        readback_valid += finite.size
        readback_outside += int(np.count_nonzero(np.abs(finite) > 1))
    require((readback_valid, readback_outside) == (output_counts['valid'], output_counts['outsideNominal']),
            'OUTPUT_QC_FAILED')
    output_counts.update(valid=readback_valid, outsideNominal=readback_outside)
    return dict(status='ok', **grid, pixelCount=width*height, counts=output_counts,
                inputCounts={visible_role: visible_counts, 'nir': nir_counts}, minimum=minimum, maximum=maximum)


def main():
    try:
        gdal, osr, np = backend()
        if sys.argv[1:] == ['--probe']:
            result = dict(status='ready', build='GDAL 3.11.5 / PROJ 9.6.2 / NumPy 2.3.5')
        else:
            result = compute(gdal,osr,np,json.loads(Path('/input/request.json').read_text()))
    except Refusal as exc:
        result = dict(status='error',code=str(exc))
    except Exception:
        result = dict(status='error',code='BACKEND_FAILED')
    print(json.dumps(result,allow_nan=False,separators=(',',':')))


if __name__ == '__main__':
    main()

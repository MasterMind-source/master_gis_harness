"""Compute and reread directional texture on quality-filtered physical NDVI."""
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


TEXTURE_FILE = Path('/output/contrast.tif')
GRID_KEYS = ('dimensions', 'geotransform', 'pixelRegistration')
EDGES = (-.75, -.5, -.25, 0, .25, .5, .75)
STRIPE_HEIGHT = 64


def same_grid(crs, grid, other_crs, other):
    return crs.IsSame(other_crs) and all(grid[key] == other[key] for key in GRID_KEYS)


def source_bands(gdal, osr, retained):
    ndvi, crs, grid = open_grid(gdal, osr, Path('/input/ndvi.tif'))
    quality, qa_crs, qa_grid = open_grid(gdal, osr, Path('/input/quality.tif'))
    retained.enter_context(ndvi)
    retained.enter_context(quality)
    require(same_grid(crs, grid, qa_crs, qa_grid), 'GRID_MISMATCH')
    require(ndvi.RasterCount == 1, 'BAND_INVALID')
    require(quality.RasterCount == 1, 'MASK_SCHEMA_INVALID')
    index, qa = ndvi.GetRasterBand(1), quality.GetRasterBand(1)
    require(index.DataType == gdal.GDT_Float32 and index.GetUnitType() == '1'
            and not math.isinf(index.GetNoDataValue() or 0)
            and index.GetScale() in (None, 1) and index.GetOffset() in (None, 0)
            and index.GetMaskFlags() in (0, gdal.GMF_ALL_VALID, gdal.GMF_PER_DATASET, gdal.GMF_NODATA)
            and index.GetColorInterpretation() in (gdal.GCI_Undefined,gdal.GCI_GrayIndex),
            'BAND_INVALID')
    marker = qa.GetNoDataValue()
    require(qa.DataType == gdal.GDT_Byte and marker in (None, 255)
            and qa.GetMaskFlags() == (gdal.GMF_ALL_VALID if marker is None else gdal.GMF_NODATA)
            and qa.GetScale() in (None, 1) and qa.GetOffset() in (None, 0)
            and qa.GetColorInterpretation() not in (gdal.GCI_AlphaBand, gdal.GCI_PaletteIndex),
            'MASK_SCHEMA_INVALID')
    return index, qa, crs, grid


def read_stripe(gdal, np, ndvi, quality, window):
    values = ndvi.ReadAsArray(*window)
    qa = quality.ReadAsArray(*window)
    require(np.all((qa == 0) | (qa == 1) | (qa == 255)), 'MASK_VALUE_INVALID')
    valid = np.isfinite(values)
    marker = ndvi.GetNoDataValue()
    if marker is not None and math.isfinite(marker):
        valid &= values != marker
    if ndvi.GetMaskFlags() in (0, gdal.GMF_PER_DATASET):
        valid &= ndvi.GetMaskBand().ReadAsArray(*window) != 0
    eligible = (qa == 1) & valid
    require(np.all(abs(values[eligible]) <= 1), 'NDVI_VALUE_INVALID')
    return values, qa, eligible


def calculate(gdal, np, ndvi, quality, grid, row, size, direction):
    width,height = grid['dimensions']
    top, bottom = max(0,row-1), min(height,row+size+1)
    values, qa, eligible = read_stripe(gdal, np, ndvi, quality, (0,top,width,bottom-top))
    core = slice(row-top, row-top+size)
    tally = dict(eligible=int(np.count_nonzero(eligible[core])),
                 qualityExcluded=int(np.count_nonzero(qa[core] == 0)),
                 qualityUnknown=int(np.count_nonzero(qa[core] == 255)),
                 invalidNDVI=int(np.count_nonzero((qa[core] == 1) & ~eligible[core])))
    first,last = max(1,row), min(height-1,row+size)
    result = np.full((size,width),np.nan,dtype=np.float32)
    if first >= last:
        return result,tally

    # Direct comparisons retain the sign of representable values just below zero.
    codes = np.searchsorted(EDGES,values,side='right').astype(np.int16)
    inner_height,inner_width = last-first,width-2
    origin = first-top-1

    def view(values, i, j):
        return values[origin+i:origin+i+inner_height,j:j+inner_width]

    use = np.ones((inner_height,inner_width),dtype=bool)
    for i in range(3):
        for j in range(3):
            use &= view(eligible,i,j)

    dr,dc = (0,1) if direction == 'east' else (1,0)
    square_sum = np.zeros((inner_height,inner_width),dtype=np.int16)
    # Summing squared differences over pairs is equivalent to weighting the
    # corresponding normalized GLCM cells by squared bin separation.
    for i in range(3-dr):
        for j in range(3-dc):
            delta = view(codes,i,j)-view(codes,i+dr,j+dc)
            square_sum += delta*delta
    center = result[first-row:last-row,1:-1]
    center[use] = square_sum[use]/6
    return result,tally


def compute(gdal, osr, np, request):
    from contextlib import ExitStack

    direction = request['direction']
    metadata = dict(GIS_METHOD='GLCM_CONTRAST', GIS_DIRECTION=direction, GIS_WINDOW='3x3',
                    GIS_QUANTIZATION='8 fixed bins in [-1,1]', GIS_NEIGHBORHOOD='REQUIRE_ALL_9',
                    GIS_SCIENCE_STATUS='EXPLORATORY_ONLY')
    with ExitStack() as retained:
        ndvi, qa, crs, grid = source_bands(gdal, osr, retained)
        width,height = grid['dimensions']
        require(width >= 3 and height >= 3,'NO_VALID_PIXELS')
        ranges = [(row,min(STRIPE_HEIGHT,height-row)) for row in range(0,height,STRIPE_HEIGHT)]
        source_counts = dict(eligible=0, qualityExcluded=0, qualityUnknown=0, invalidNDVI=0)
        options = ['TILED=YES','COMPRESS=DEFLATE','NUM_THREADS=1','BIGTIFF=NO']
        with gdal.GetDriverByName('GTiff').Create(str(TEXTURE_FILE),width,height,1,gdal.GDT_Float32,options) as output:
            output.SetGeoTransform(grid['geotransform'])
            output.SetSpatialRef(crs)
            output.SetMetadataItem('AREA_OR_POINT',grid['pixelRegistration'])
            for key,value in metadata.items():
                output.SetMetadataItem(key,value)
            band = output.GetRasterBand(1)
            band.SetDescription('glcm_contrast')
            band.SetUnitType('1')
            band.SetNoDataValue(float('nan'))
            for row,size in ranges:
                result,tally = calculate(gdal,np,ndvi,qa,grid,row,size,direction)
                for key,value in tally.items():
                    source_counts[key] += value
                band.WriteArray(result,0,row)
        raster,other_crs,other_grid = open_grid(gdal,osr,TEXTURE_FILE)
        retained.enter_context(raster)
        require(raster.RasterCount == 1 and same_grid(crs,grid,other_crs,other_grid)
                and all(raster.GetMetadataItem(key) == value for key,value in metadata.items()),'OUTPUT_QC_FAILED')
        band = raster.GetRasterBand(1)
        marker = band.GetNoDataValue()
        require(band.DataType == gdal.GDT_Float32 and band.GetDescription() == 'glcm_contrast'
                and band.GetUnitType() == '1' and marker is not None and math.isnan(marker),'OUTPUT_QC_FAILED')
        valid = nonzero = 0
        minimum = maximum = None
        for row,size in ranges:
            expected,_ = calculate(gdal,np,ndvi,qa,grid,row,size,direction)
            stored = band.ReadAsArray(0,row,width,size)
            require(np.array_equal(stored,expected,equal_nan=True),'OUTPUT_QC_FAILED')
            selected = stored[np.isfinite(stored)]
            valid += selected.size
            nonzero += int(np.count_nonzero(selected))
            if selected.size:
                lo, hi = float(selected.min()), float(selected.max())
                minimum = lo if minimum is None else min(minimum, lo)
                maximum = hi if maximum is None else max(maximum, hi)
        require(valid > 0,'NO_VALID_PIXELS')
        pixels = width*height
        border = 2*width+2*height-4
        return dict(status='ok',**grid,pixelCount=pixels,sourceCounts=source_counts,
                    counts=dict(valid=valid,border=border,missingNeighborhood=pixels-border-valid),
                    nonzeroPixels=nonzero,contrastRange=[minimum,maximum])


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

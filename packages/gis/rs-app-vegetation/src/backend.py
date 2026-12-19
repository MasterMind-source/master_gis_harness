"""Create and reread a quality-filtered NDVI threshold mask."""

from runpy import run_path
from hashlib import sha256
import json
import math
from pathlib import Path
import os
import resource
import sys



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
            and crs is not None and crs.IsProjected() and not crs.IsCompound()
            and crs.GetAxesCount() == 2 and crs.GetLinearUnits() == 1, 'UNSUPPORTED_GRID')
    crs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    wkt = crs.ExportToWkt(['FORMAT=WKT2_2019'])
    require(0 < len(wkt) <= 2048, 'UNSUPPORTED_GRID')
    return dataset, crs, dict(dimensions=[width,height], geotransform=transform, pixelRegistration=registration, crsWkt=wkt)


MASK_FILE = Path('/output/forest-mask.tif')
GRID_KEYS = ('dimensions', 'geotransform', 'pixelRegistration')


def same_grid(crs, grid, other_crs, other):
    return crs.IsSame(other_crs) and all(grid[key] == other[key] for key in GRID_KEYS)


def bands(gdal, osr, retained):
    ndvi, crs, grid = open_grid(gdal, osr, Path('/input/ndvi.tif'))
    quality, qa_crs, qa_grid = open_grid(gdal, osr, Path('/input/quality.tif'))
    retained.enter_context(ndvi)
    retained.enter_context(quality)
    require(same_grid(crs, grid, qa_crs, qa_grid), 'GRID_MISMATCH')
    require(ndvi.RasterCount == 1, 'BAND_INVALID')
    require(quality.RasterCount == 1, 'MASK_SCHEMA_INVALID')
    index, qa = ndvi.GetRasterBand(1), quality.GetRasterBand(1)
    require(index.DataType == gdal.GDT_Float32 and index.GetUnitType() == '1'
            and index.GetScale() in (None, 1) and index.GetOffset() in (None, 0)
            and index.GetMaskFlags() in (0, gdal.GMF_ALL_VALID, gdal.GMF_PER_DATASET, gdal.GMF_NODATA),
            'BAND_INVALID')
    marker = qa.GetNoDataValue()
    require(qa.DataType == gdal.GDT_Byte and marker in (None, 255)
            and qa.GetMaskFlags() == (gdal.GMF_ALL_VALID if marker is None else gdal.GMF_NODATA)
            and qa.GetScale() in (None, 1) and qa.GetOffset() in (None, 0)
            and qa.GetColorInterpretation() not in (gdal.GCI_AlphaBand, gdal.GCI_PaletteIndex),
            'MASK_SCHEMA_INVALID')
    return index, qa, crs, grid


def proxy_rows(gdal, np, index, qa, window, threshold):
    values = index.ReadAsArray(*window).astype(np.float64)
    quality = qa.ReadAsArray(*window)
    require(np.all((quality == 0) | (quality == 1) | (quality == 255)), 'MASK_VALUE_INVALID')
    valid = np.isfinite(values)
    marker = index.GetNoDataValue()
    if marker is not None and math.isfinite(marker):
        valid &= values != marker
    if index.GetMaskFlags() in (0, gdal.GMF_PER_DATASET):
        valid &= index.GetMaskBand().ReadAsArray(*window) != 0
    included = quality == 1
    evaluated = included & valid
    observed = values[evaluated]
    require(np.all(abs(observed) <= 1), 'NDVI_VALUE_INVALID')
    matched = observed >= threshold
    result = np.full(values.shape, 255, dtype=np.uint8)
    result[evaluated] = matched
    hits = int(np.count_nonzero(matched))
    counts = dict(matched=hits, belowThreshold=observed.size - hits,
                  qualityExcluded=int(np.count_nonzero(quality == 0)),
                  qualityUnknown=int(np.count_nonzero(quality == 255)),
                  invalidNDVI=int(np.count_nonzero(included & ~valid)))
    bounds = (float(observed.min()), float(observed.max())) if observed.size else None
    return result, counts, bounds


def compute(gdal, osr, np, request):
    from contextlib import ExitStack

    threshold = request['threshold']
    metadata = dict(GIS_SEMANTIC='VEGETATION_PROXY', GIS_COMPARISON='NDVI >= threshold',
                    GIS_SCIENCE_STATUS='EXPLORATORY_ONLY', GIS_THRESHOLD=str(threshold))
    with ExitStack() as retained:
        index, qa, crs, grid = bands(gdal, osr, retained)
        width, height = grid['dimensions']
        windows = [(0, row, width, min(128, height - row)) for row in range(0, height, 128)]
        counts = dict(matched=0, belowThreshold=0, qualityExcluded=0, qualityUnknown=0, invalidNDVI=0)
        minimum = maximum = None
        options = ['TILED=YES', 'COMPRESS=DEFLATE', 'NUM_THREADS=1', 'BIGTIFF=NO']
        with gdal.GetDriverByName('GTiff').Create(str(MASK_FILE), width, height, 1, gdal.GDT_Byte, options) as ds:
            ds.SetGeoTransform(grid['geotransform'])
            ds.SetSpatialRef(crs)
            ds.SetMetadataItem('AREA_OR_POINT',grid['pixelRegistration'])
            for key, value in metadata.items():
                ds.SetMetadataItem(key, value)
            band = ds.GetRasterBand(1)
            band.SetDescription('vegetation_proxy')
            band.SetNoDataValue(255)
            for window in windows:
                result, tally, bounds = proxy_rows(gdal, np, index, qa, window, threshold)
                for key, count in tally.items():
                    counts[key] += count
                if bounds is not None:
                    low, high = bounds
                    minimum = low if minimum is None else min(minimum, low)
                    maximum = high if maximum is None else max(maximum, high)
                band.WriteArray(result,0,window[1])
        require(minimum is not None and maximum is not None, 'NO_VALID_PIXELS')
        out, out_crs, out_grid = open_grid(gdal, osr, MASK_FILE)
        retained.enter_context(out)
        require(out.RasterCount == 1 and same_grid(crs, grid, out_crs, out_grid)
                and all(out.GetMetadataItem(key) == value for key, value in metadata.items()), 'OUTPUT_QC_FAILED')
        band = out.GetRasterBand(1)
        require(band.DataType == gdal.GDT_Byte and band.GetNoDataValue() == 255
                and band.GetDescription() == 'vegetation_proxy', 'OUTPUT_QC_FAILED')
        for window in windows:
            expected, _, _ = proxy_rows(gdal, np, index, qa, window, threshold)
            require(np.array_equal(band.ReadAsArray(*window), expected), 'OUTPUT_QC_FAILED')
        return dict(status='ok', **grid, pixelCount=width * height, counts=counts, ndviRange=[minimum, maximum])


def main():
    try:
        gdal,osr,np=backend()
        if sys.argv[1:]==['--probe']:
            result=dict(status='ready',build='GDAL 3.11.5 / PROJ 9.6.2 / NumPy 2.3.5')
        else:
            request = json.loads(Path('/input/request.json').read_text())
            require(PROFILE.get('minThreshold', -1) <= request['threshold'] <= PROFILE.get('maxThreshold', 1),
                    'INVALID_PROFILE')
            result=compute(gdal,osr,np,request)
    except Refusal as exc:
        result=dict(status='error',code=str(exc))
    except Exception:
        result=dict(status='error',code='BACKEND_FAILED')
    print(json.dumps(result,allow_nan=False,separators=(',',':')))


if __name__=='__main__':
    profile_worker = run_path(str(Path(__file__).with_name("profile_worker.py")))
    try:
        PROFILE = profile_worker["select_profile"]()
    except profile_worker["ProfileRefusal"] as error:
        print(json.dumps(dict(status="error", code=str(error))))
        sys.exit(0)
    LIMITS = PROFILE['limits']

    main()

"""Write native-grid Byte masks for numeric validity and declared quality."""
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


TYPES = ('Byte', 'UInt16', 'Int16', 'UInt32', 'Int32', 'Float32', 'Float64')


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


def qa_counts(np, values):
    return dict(included=int(np.count_nonzero(values == 1)), excluded=int(np.count_nonzero(values == 0)),
                unknown=int(np.count_nonzero(values == 255)))


def quality_states(gdal, osr, np, crs, grid, has_quality):
    width, height = grid['dimensions']
    if not has_quality:
        return np.full((height,width),255,dtype=np.uint8)
    source, qa_crs, qa_grid = open_grid(gdal, osr, Path('/input/quality.tif'))
    require(crs.IsSame(qa_crs), 'CRS_MISMATCH')
    require(all(grid[key] == qa_grid[key] for key in ('dimensions','geotransform','pixelRegistration')), 'GRID_MISMATCH')
    require(source.RasterCount == 1, 'QA_SCHEMA_INVALID')
    band = source.GetRasterBand(1)
    nodata = band.GetNoDataValue()
    require(band.DataType == gdal.GDT_Byte and nodata in (None,255)
            and band.GetMaskFlags() == (gdal.GMF_ALL_VALID if nodata is None else gdal.GMF_NODATA)
            and band.GetColorInterpretation() not in (gdal.GCI_AlphaBand,gdal.GCI_PaletteIndex)
            and band.GetScale() in (None,1.0) and band.GetOffset() in (None,0.0), 'QA_SCHEMA_INVALID')
    values = band.ReadAsArray()
    require(np.all((values == 0) | (values == 1) | (values == 255)), 'QA_VALUE_INVALID')
    return values


def numeric_validity(gdal, np, source, index, states):
    band = source.GetRasterBand(index)
    flags = band.GetMaskFlags()
    datatype = gdal.GetDataTypeName(band.DataType)
    require(datatype in TYPES and flags in (0,gdal.GMF_ALL_VALID,gdal.GMF_NODATA,gdal.GMF_PER_DATASET)
            and band.GetColorInterpretation() not in (gdal.GCI_AlphaBand,gdal.GCI_PaletteIndex), 'BAND_INVALID')
    values = band.ReadAsArray()
    marker = band.GetNoDataValue()
    nodata = np.zeros(values.shape,dtype=bool)
    if marker is not None:
        nodata = np.isnan(values) if math.isnan(marker) else values == marker
    nonfinite = ~np.isfinite(values) & ~nodata
    usable = ~(nodata | nonfinite)
    masked = np.zeros(values.shape,dtype=bool)
    if flags in (0, gdal.GMF_PER_DATASET):
        masked = (band.GetMaskBand().ReadAsArray() == 0) & usable
    valid = usable & ~masked
    counts = dict(band=index, datatype=datatype, noDataValue=str(marker) if marker is not None else None,
                  maskFlags=int(flags), valid=int(np.count_nonzero(valid)), noData=int(np.count_nonzero(nodata)),
                  nonfinite=int(np.count_nonzero(nonfinite)), masked=int(np.count_nonzero(masked)),
                  qaAmongNumericValid=qa_counts(np,states[valid]))
    return valid.astype(np.uint8), counts


def write_mask(gdal, osr, np, name, bands, labels, crs, grid, nodata=None):
    path = '/output/' + name
    width, height = grid['dimensions']
    options = ['TILED=YES','COMPRESS=DEFLATE','NUM_THREADS=1','BIGTIFF=NO','PHOTOMETRIC=MINISBLACK']
    with gdal.GetDriverByName('GTiff').Create(path,width,height,len(bands),gdal.GDT_Byte,options=options) as out:
        out.SetGeoTransform(grid['geotransform'])
        out.SetSpatialRef(crs)
        out.SetMetadataItem('AREA_OR_POINT',grid['pixelRegistration'])
        for slot, (values,label) in enumerate(zip(bands,labels,strict=True),1):
            band = out.GetRasterBand(slot)
            band.SetDescription(label)
            if nodata is not None:
                band.SetNoDataValue(nodata)
            band.WriteArray(values)
    verified, verified_crs, verified_grid = open_grid(gdal,osr,Path(path))
    require(verified_crs.IsSame(crs) and verified.RasterCount == len(bands)
            and all(verified_grid[key] == grid[key] for key in ('dimensions','geotransform','pixelRegistration')),
            'OUTPUT_QC_FAILED')
    for slot, (values,label) in enumerate(zip(bands,labels,strict=True),1):
        band = verified.GetRasterBand(slot)
        require(band.DataType == gdal.GDT_Byte and band.GetNoDataValue() == nodata and band.GetDescription() == label
                and np.array_equal(band.ReadAsArray(),values), 'OUTPUT_QC_FAILED')


def masks(gdal, osr, np, request):
    source, crs, grid = open_grid(gdal, osr, Path('/input/numeric.tif'))
    indices = request['bands']
    require(1 <= source.RasterCount <= 32 and all(1 <= band <= source.RasterCount for band in indices), 'BAND_INVALID')
    pixels = math.prod(grid['dimensions'])
    require(pixels * len(indices) <= LIMITS['maxBandPixels'], 'BUDGET_EXCEEDED')
    states = quality_states(gdal, osr, np, crs, grid, request['hasQuality'])
    results = [numeric_validity(gdal,np,source,index,states) for index in indices]
    write_mask(gdal,osr,np,'numeric-valid.tif',[values for values,_ in results],
               [f'source_band_{index}_numeric_valid' for index in indices],crs,grid)
    write_mask(gdal,osr,np,'quality-state.tif',[states],['quality_state'],crs,grid,255)
    return dict(status='ok',**grid,qualityCounts=qa_counts(np,states),
                bandCounts=[counts for _,counts in results],pixelCount=pixels)


def main():
    try:
        gdal, osr, np = backend()
        if sys.argv[1:] == ['--probe']:
            result = dict(status='ready', build='GDAL 3.11.5 / PROJ 9.6.2 / NumPy 2.3.5')
        else:
            result = masks(gdal,osr,np,json.loads(Path('/input/request.json').read_text()))
    except Refusal as exc:
        result = dict(status='error',code=str(exc))
    except Exception:
        result = dict(status='error',code='BACKEND_FAILED')
    print(json.dumps(result,allow_nan=False,separators=(',',':')))


if __name__ == '__main__':
    main()

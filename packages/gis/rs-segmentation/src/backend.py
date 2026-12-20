"""Label and reread connected regions on quality-filtered physical NDVI."""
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
    mem = gdal.GetDriverByName('MEM')
    require(mem is not None and mem.GetMetadataItem('DCAP_VECTOR') == 'YES'
            and callable(gdal.Polygonize) and callable(gdal.RasterizeLayer), 'BACKEND_UNAVAILABLE')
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


GRID_KEYS = ('dimensions', 'geotransform', 'pixelRegistration')
INDEX_GRID = (0, 1, 0, 0, 0, -1)
OBJECT_HEADER = 'object_id,quantization_bin,pixel_count,first_row,first_column'
ADJACENCY_HEADER = 'object_id_a,object_id_b,shared_edge_count'


def same_grid(crs, grid, other_crs, other):
    return crs.IsSame(other_crs) and all(grid[key] == other[key] for key in GRID_KEYS)


def read_source(gdal, osr, np, retained):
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
            and index.GetColorInterpretation() in (gdal.GCI_Undefined, gdal.GCI_GrayIndex),
            'BAND_INVALID')
    marker = qa.GetNoDataValue()
    require(qa.DataType == gdal.GDT_Byte and marker in (None, 255)
            and qa.GetMaskFlags() == (gdal.GMF_ALL_VALID if marker is None else gdal.GMF_NODATA)
            and qa.GetScale() in (None, 1) and qa.GetOffset() in (None, 0)
            and qa.GetColorInterpretation() not in (gdal.GCI_AlphaBand, gdal.GCI_PaletteIndex),
            'MASK_SCHEMA_INVALID')
    values, codes = index.ReadAsArray(), qa.ReadAsArray()
    require(np.all((codes == 0) | (codes == 1) | (codes == 255)), 'MASK_VALUE_INVALID')
    valid = np.isfinite(values)
    marker = index.GetNoDataValue()
    if marker is not None and math.isfinite(marker):
        valid &= values != marker
    if index.GetMaskFlags() in (0, gdal.GMF_PER_DATASET):
        valid &= index.GetMaskBand().ReadAsArray() != 0
    eligible = (codes == 1) & valid
    require(np.all(abs(values[eligible]) <= 1), 'NDVI_VALUE_INVALID')
    counts = dict(eligible=int(np.count_nonzero(eligible)), qualityExcluded=int(np.count_nonzero(codes == 0)),
                  qualityUnknown=int(np.count_nonzero(codes == 255)), invalidNDVI=int(np.count_nonzero((codes == 1) & ~valid)))
    require(counts['eligible'] > 0, 'NO_VALID_PIXELS')
    return values, eligible, counts, crs, grid


def provisional_ids(gdal, ogr, np, bins, eligible, retained):
    height, width = bins.shape
    driver = gdal.GetDriverByName('MEM')
    index = retained.enter_context(driver.Create('', width, height, 2, gdal.GDT_Byte))
    index.SetGeoTransform(INDEX_GRID)
    index.GetRasterBand(1).WriteArray(bins)
    index.GetRasterBand(2).WriteArray(eligible.astype(np.uint8))
    polygons = retained.enter_context(driver.Create('', 0, 0, 0, gdal.GDT_Unknown))
    layer = polygons.CreateLayer('regions', geom_type=ogr.wkbPolygon)
    layer.CreateField(ogr.FieldDefn('bin_id', ogr.OFTInteger))
    layer.CreateField(ogr.FieldDefn('object_id', ogr.OFTInteger))
    # GDAL's default polygon connectivity uses shared cell edges. Index-space
    # geometry keeps the round trip independent of projected coordinate precision.
    require(gdal.Polygonize(index.GetRasterBand(1), index.GetRasterBand(2), layer, 0) == 0, 'BACKEND_FAILED')
    count = layer.GetFeatureCount()
    require(0 < count <= LIMITS['maxObjects'], 'BUDGET_EXCEEDED')
    source_bins = np.zeros(count+1, dtype=np.uint8)
    for object_id, feature in enumerate(layer, 1):
        source_bins[object_id] = feature.GetFieldAsInteger(0)
        feature.SetField(1, object_id)
        layer.SetFeature(feature)
    temporary = retained.enter_context(driver.Create('', width, height, 1, gdal.GDT_UInt32))
    temporary.SetGeoTransform(INDEX_GRID)
    layer.ResetReading()
    require(gdal.RasterizeLayer(temporary, [1], layer, options=['ATTRIBUTE=object_id']) == 0, 'BACKEND_FAILED')
    ids = temporary.ReadAsArray()
    require(np.array_equal(ids != 0, eligible) and np.array_equal(source_bins[ids][eligible], bins[eligible]), 'OUTPUT_QC_FAILED')
    return ids, count


def canonicalize(np, ids, count):
    unique, first = np.unique(ids, return_index=True)
    objects, starts = unique > 0, first[unique > 0]
    order = np.argsort(starts)
    require(starts.size == count, 'OUTPUT_QC_FAILED')
    mapping = np.zeros(count+1, dtype=np.uint32)
    mapping[unique[objects][order]] = np.arange(1,count+1,dtype=np.uint32)
    return mapping[ids], starts[order]


def shared_edges(np, ids):
    packed = []
    for first, second in ((ids[:, :-1], ids[:, 1:]), (ids[:-1, :], ids[1:, :])):
        adjacent = (first != 0) & (second != 0) & (first != second)
        a,b = first[adjacent],second[adjacent]
        packed.append((np.minimum(a,b).astype(np.uint64) << 32) | np.maximum(a,b))
    pairs, counts = np.unique(np.concatenate(packed), return_counts=True)
    return zip((pairs >> 32).tolist(), (pairs & 0xFFFF_FFFF).tolist(), counts.tolist(), strict=True)


def table(path, header, rows):
    payload = header + '\n' + ''.join(','.join(map(str,row))+'\n' for row in rows)
    output = Path('/output') / path
    require(len(payload) <= LIMITS['maxCsvBytes'], 'BUDGET_EXCEEDED')
    output.write_text(payload,encoding='ascii')
    with output.open(encoding='ascii', newline='') as stream:
        require(stream.readline() == header + '\n', 'OUTPUT_QC_FAILED')
        return [tuple(map(int, line.rstrip('\n').split(','))) for line in stream]


def compute(gdal, osr, np, request):
    from contextlib import ExitStack
    from osgeo import ogr

    ogr.UseExceptions()
    levels = request['levels']
    edges = [2*i/levels-1 for i in range(1,levels)]
    metadata = dict(GIS_METHOD='QUANTIZED_NDVI_CONNECTED_REGIONS', GIS_CONNECTIVITY='4',
                    GIS_QUANTIZATION_LEVELS=str(levels), GIS_ID_ORDER='FIRST_CELL_ROW_MAJOR',
                    GIS_SCIENCE_STATUS='EXPLORATORY_ONLY')
    with ExitStack() as retained:
        values, eligible, source_counts, crs, grid = read_source(gdal,osr,np,retained)
        width,height = grid['dimensions']
        bins = np.searchsorted(edges, values, side='right').astype(np.uint8)
        ids,count = provisional_ids(gdal,ogr,np,bins,eligible,retained)
        labels,starts = canonicalize(np,ids,count)
        sizes = np.bincount(labels.ravel(), minlength=count+1)[1:]
        require(int(sizes.sum()) == source_counts['eligible'] and int(sizes.min()) > 0, 'OUTPUT_QC_FAILED')
        rows = ((number,int(bins.flat[cell]),int(size),int(cell)//width,int(cell)%width)
                for number,(cell,size) in enumerate(zip(starts,sizes,strict=True),1))
        graph = list(shared_edges(np,labels))
        object_records = table('objects.csv',OBJECT_HEADER,rows)
        adjacency_records = table('adjacency.csv',ADJACENCY_HEADER,graph)
        path = Path('/output/segments.tif')
        options = ['TILED=YES','COMPRESS=DEFLATE','NUM_THREADS=1','BIGTIFF=NO']
        with gdal.GetDriverByName('GTiff').Create(str(path),width,height,1,gdal.GDT_UInt32,options) as raster:
            raster.SetGeoTransform(grid['geotransform'])
            raster.SetSpatialRef(crs)
            raster.SetMetadataItem('AREA_OR_POINT',grid['pixelRegistration'])
            for key,value in metadata.items():
                raster.SetMetadataItem(key,value)
            band = raster.GetRasterBand(1)
            band.SetDescription('region_id')
            band.SetNoDataValue(0)
            band.WriteArray(labels)
        out, out_crs, out_grid = open_grid(gdal,osr,path)
        retained.enter_context(out)
        require(out.RasterCount == 1 and same_grid(crs,grid,out_crs,out_grid)
                and all(out.GetMetadataItem(key) == value for key,value in metadata.items()), 'OUTPUT_QC_FAILED')
        band = out.GetRasterBand(1)
        stored = band.ReadAsArray()
        require(band.DataType == gdal.GDT_UInt32 and band.GetDescription() == 'region_id'
                and band.GetNoDataValue() == 0 and np.array_equal(stored,labels), 'OUTPUT_QC_FAILED')
        observed_sizes = np.bincount(stored.ravel(), minlength=count+1)[1:]
        expected_records = [(number, int(bins.flat[cell]), int(size), int(cell) // width, int(cell) % width)
                            for number, (cell, size) in enumerate(zip(starts, observed_sizes, strict=True), 1)]
        require(object_records == expected_records and adjacency_records == list(shared_edges(np, stored)),
                'OUTPUT_QC_FAILED')
        source_counts['eligible'] = int(observed_sizes.sum())
        return dict(status='ok', **grid, pixelCount=width*height, sourceCounts=source_counts,
                    objectCount=len(observed_sizes), largestObjectPixels=int(observed_sizes.max()),
                    adjacencyCount=len(adjacency_records), sharedEdgeCount=sum(row[2] for row in adjacency_records))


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

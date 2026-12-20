"""Produce a fixed-grid RGB mosaic with an explicit binary coverage band."""
from hashlib import file_digest, sha256
import json
import math
from pathlib import Path
import os
import resource
import sys

PROFILE = json.loads(Path(__file__).with_name('backend-profile.json').read_text())
LIMITS = PROFILE['limits']
INPUT = Path('/input')
OUTPUT = Path('/output/mosaic.tif')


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
    require(gdal.GetDriverByName('GTiff') is not None and gdal.GetDriverByName('MEM') is not None,
            'BACKEND_UNAVAILABLE')
    return gdal, osr, np


def destination_grid(osr, config):
    width, height = config['width'], config['height']
    west, north = config['origin']
    spacing = config['pixelSize']
    require(0 < width <= LIMITS['maxDimension'] and 0 < height <= LIMITS['maxDimension']
            and width * height <= LIMITS['maxOutputPixels'], 'BUDGET_EXCEEDED')
    target = osr.SpatialReference()
    try:
        target.ImportFromEPSG(config['epsg'])
    except Exception as exc:
        raise Refusal('CRS_UNSUPPORTED') from exc
    target.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    require(target.IsProjected() and not target.IsCompound() and target.GetAxesCount() == 2
            and target.GetLinearUnits() == 1, 'CRS_UNSUPPORTED')
    south, east = north - spacing * height, west + spacing * width
    require(math.isfinite(spacing) and spacing > 0 and all(map(math.isfinite, (west, south, east, north)))
            and east > west and north > south, 'INVALID_RASTER')
    return target, (west, south, east, north), (west, spacing, 0, north, 0, -spacing)


def open_tile(gdal, osr, np, target, path):
    with path.open('rb') as file:
        require(file.read(4) in (b'II*\x00', b'MM\x00*'), 'INVALID_RASTER')
    try:
        tile = gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=['GTiff'])
    except RuntimeError as exc:
        raise Refusal('INVALID_RASTER') from exc
    require(tile.GetFileList() == [str(path)] and not tile.GetSubDatasets(), 'INVALID_RASTER')
    width, height = tile.RasterXSize, tile.RasterYSize
    require(0 < width <= LIMITS['maxDimension'] and 0 < height <= LIMITS['maxDimension']
            and width * height <= LIMITS['maxSourcePixels'], 'BUDGET_EXCEEDED')
    transform = tile.GetGeoTransform(can_return_null=True)
    require(transform is not None and all(math.isfinite(value) for value in transform)
            and transform[1] > 0 and transform[5] < 0 and transform[2] == transform[4] == 0
            and tile.GetGCPCount() == 0 and not tile.GetMetadata('RPC') and not tile.GetMetadata('GEOLOCATION'),
            'INVALID_RASTER')
    crs = tile.GetSpatialRef()
    require(crs is not None, 'CRS_UNSUPPORTED')
    crs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    require(crs.IsSame(target), 'CRS_MISMATCH')
    require(tile.RasterCount in (3, 4), 'INVALID_RASTER')
    modes = (gdal.GCI_RedBand, gdal.GCI_GreenBand, gdal.GCI_BlueBand, gdal.GCI_AlphaBand)
    alpha = tile.RasterCount == 4
    for index in range(1, tile.RasterCount + 1):
        band = tile.GetRasterBand(index)
        expected_mask = gdal.GMF_PER_DATASET | gdal.GMF_ALPHA if alpha and index <= 3 else gdal.GMF_ALL_VALID
        require(band.DataType == gdal.GDT_Byte and band.GetColorInterpretation() == modes[index-1]
                and band.GetNoDataValue() is None and band.GetMaskFlags() == expected_mask
                and band.GetScale() in (None, 1.0) and band.GetOffset() in (None, 0.0),
                'UNSUPPORTED_VALIDITY')
    if alpha:
        coverage = tile.GetRasterBand(4).ReadAsArray()
        require(np.all((coverage == 0) | (coverage == 255)), 'UNSUPPORTED_VALIDITY')
    info = dict(dimensions=[width, height], geotransform=list(transform), alpha=alpha)
    return tile, info


def write_mosaic(gdal, np, target, transform, array):
    color_modes = (gdal.GCI_RedBand, gdal.GCI_GreenBand, gdal.GCI_BlueBand, gdal.GCI_AlphaBand)
    _, height, width = array.shape
    driver = gdal.GetDriverByName('GTiff')
    options = ['TILED=YES', 'COMPRESS=DEFLATE', 'PREDICTOR=2', 'PHOTOMETRIC=RGB',
               'ALPHA=NON-PREMULTIPLIED', 'NUM_THREADS=1', 'BIGTIFF=NO']
    with driver.Create(str(OUTPUT), width, height, 4, gdal.GDT_Byte, options=options) as output:
        output.SetGeoTransform(transform)
        output.SetSpatialRef(target)
        for index, mode in enumerate(color_modes, 1):
            band = output.GetRasterBand(index)
            band.SetColorInterpretation(mode)
            band.WriteArray(array[index-1])
        del band
    with gdal.OpenEx(str(OUTPUT), gdal.OF_RASTER, allowed_drivers=['GTiff']) as check:
        crs = check.GetSpatialRef()
        require(crs is not None, 'OUTPUT_QC_FAILED')
        crs.SetAxisMappingStrategy(target.GetAxisMappingStrategy())
        require(check.GetFileList() == [str(OUTPUT)] and crs.IsSame(target)
                and tuple(check.GetGeoTransform()) == transform and check.RasterCount == 4
                and (check.RasterXSize, check.RasterYSize) == (width, height), 'OUTPUT_QC_FAILED')
        for index, mode in enumerate(color_modes, 1):
            band = check.GetRasterBand(index)
            require(band.DataType == gdal.GDT_Byte and band.GetColorInterpretation() == mode
                    and band.GetNoDataValue() is None, 'OUTPUT_QC_FAILED')
        del band
        reopened = check.ReadAsArray()
        require(np.array_equal(reopened, array), 'OUTPUT_QC_FAILED')
        return reopened[3] == 255


def coverage_metrics(np, valid):
    """Measure the valid footprint from the reopened TIFF's alpha band."""
    valid_pixels = int(np.count_nonzero(valid))
    require(valid_pixels > 0, 'NO_COVERAGE')
    covered_rows = np.flatnonzero(valid.any(axis=1))
    covered_columns = np.flatnonzero(valid.any(axis=0))
    first_row, last_row = int(covered_rows[0]), int(covered_rows[-1])
    first_column, last_column = int(covered_columns[0]), int(covered_columns[-1])
    window_width, window_height = last_column - first_column + 1, last_row - first_row + 1
    window_pixels = window_width * window_height
    return dict(valid_pixels=valid_pixels, uncovered_pixels=valid.size - valid_pixels,
                coverage_window=dict(column_offset=first_column, row_offset=first_row,
                                     width=window_width, height=window_height),
                uncovered_inside_window_pixels=window_pixels - valid_pixels,
                uncovered_outside_window_pixels=valid.size - window_pixels)


def mosaic(gdal, osr, np):
    request = json.loads((INPUT / 'request.json').read_text())
    grid, count = request['grid'], request['count']
    require(2 <= count <= LIMITS['maxRasters'], 'INVALID_RASTER')
    target, bounds, transform = destination_grid(osr, grid)
    width, height = grid['width'], grid['height']
    pixels = np.zeros((4, height, width), dtype=np.uint8)
    visits = np.zeros((height, width), dtype=np.uint8)
    owner = np.zeros_like(visits)
    source_pixels = 0
    tiles = []
    for index in range(1, count + 1):
        path = INPUT / 'images' / f'tile-{index}.tif'
        tile, metadata = open_tile(gdal, osr, np, target, path)
        source_pixels += tile.RasterXSize * tile.RasterYSize
        require(source_pixels <= LIMITS['maxTotalSourcePixels'], 'BUDGET_EXCEEDED')
        with gdal.Warp('', tile, format='MEM', dstSRS=target.ExportToWkt(), outputBounds=bounds,
                       width=width, height=height, outputType=gdal.GDT_Byte, resampleAlg='near',
                       srcAlpha=metadata['alpha'], dstAlpha=True, errorThreshold=0, multithread=False,
                       warpMemoryLimit=LIMITS['warpMemoryMB'], warpOptions=['NUM_THREADS=1', 'INIT_DEST=0']) as stage:
            require(stage.RasterCount == 4, 'OUTPUT_QC_FAILED')
            warped = stage.ReadAsArray()
        tile = None
        require(warped.shape == pixels.shape and np.all((warped[3] == 0) | (warped[3] == 255)),
                'OUTPUT_QC_FAILED')
        valid = warped[3] == 255
        contributed = int(np.count_nonzero(valid))
        require(contributed > 0, 'NO_COVERAGE')
        visits[valid] += 1
        owner[valid] = index
        pixels[:, valid] = warped[:, valid]
        tiles.append(dict(**metadata, source_order=index, valid_pixels=contributed))
    valid = write_mosaic(gdal, np, target, transform, pixels)
    require(np.array_equal(valid, visits > 0), 'OUTPUT_QC_FAILED')
    winners = np.bincount(owner.ravel(), minlength=count + 1)
    for index, metadata in enumerate(tiles, 1):
        metadata['winner_pixels'] = int(winners[index])
    with OUTPUT.open('rb') as file:
        raster_hash = file_digest(file, 'sha256').hexdigest()
    return dict(status='ok', dimensions=[width, height], bounds=bounds, geotransform=transform,
                **coverage_metrics(np, valid), raster_sha256=raster_hash,
                overlap_pixels=int(np.count_nonzero(visits >= 2)), tiles=tiles)


if __name__ == '__main__':
    try:
        modules = backend()
        if sys.argv[1:] == ['--probe']:
            result = dict(status='ready', build=f"GDAL {PROFILE['gdal']} / PROJ {PROFILE['proj']} / NumPy {PROFILE['numpy']}")
        else:
            result = mosaic(*modules)
    except Refusal as error:
        result = dict(status='error', code=str(error))
    except ImportError:
        result = dict(status='error', code='BACKEND_UNAVAILABLE')
    except (MemoryError, OSError):
        result = dict(status='error', code='BACKEND_FAILED')
    except Exception:
        result = dict(status='error', code='BACKEND_FAILED')
    print(json.dumps(result, allow_nan=False))

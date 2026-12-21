"""Produce single-band slope and aspect GeoTIFFs with GDAL DEMProcessing."""

from contextlib import ExitStack
import json
import math
import os
from pathlib import Path
import re
import resource
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from files import Refusal, Snapshot, exists, hash_stream, identity, parent, publish, require, workspace
from runtime import deny_network

TOOL = 'terrain.derive'
NODATA = -9999.0
DEM_READ_HINT = 'Check the input DEM GeoTIFF for truncation or corruption and replace it with a complete copy.'


def tiff_path(value, output=False):
    require(isinstance(value, str) and 0 < len(value) <= 1024
            and all(ord(c) >= 32 and c not in '\\:|\x7f' for c in value),
            'PATH', 'Use a workspace-relative GeoTIFF path')
    parts = value.split('/')
    require(all(part not in ('', '.', '..') and len(os.fsencode(part)) <= 255 for part in parts)
            and value.lower().endswith(('.tif', '.tiff')), 'PATH', 'Use a relative .tif or .tiff path without traversal')
    if output:
        require(all(re.fullmatch(r'[A-Za-z0-9_-][A-Za-z0-9_.-]*', part) for part in parts),
                'PATH', 'Use an ASCII GeoTIFF output path')
    return value


def local_tiff(path):
    from osgeo import gdal

    dataset = gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=['GTiff'], sibling_files=[])
    require(dataset is not None and dataset.GetDriver().ShortName == 'GTiff' and dataset.GetFileList() == [str(path)],
            'DRIVER', 'Expected one self-contained local GeoTIFF')
    return dataset


def input_tiff(path):
    try:
        return local_tiff(path)
    except RuntimeError as error:
        raise Refusal('INVALID_DEM', DEM_READ_HINT) from error


def read_dem_window(band, mask, window, data_type):
    try:
        elevation = band.ReadAsArray(*window, buf_type=data_type)
        valid = None if mask is None else mask.ReadAsArray(*window)
    except RuntimeError as error:
        raise Refusal('INVALID_DEM', DEM_READ_HINT) from error
    require(elevation is not None and (mask is None or valid is not None), 'INVALID_DEM', DEM_READ_HINT)
    return elevation, valid


def projected_grid(dataset, max_cells):
    from osgeo import osr

    width, height = dataset.RasterXSize, dataset.RasterYSize
    require(dataset.RasterCount == 1 and width >= 3 and height >= 3,
            'GRID', 'A single band with at least three rows and columns is required')
    require(width * height <= max_cells, 'RESOURCE_LIMIT', 'DEM exceeds maxCells')
    transform = dataset.GetGeoTransform(can_return_null=True)
    require(transform is not None and all(map(math.isfinite, transform))
            and transform[1] > 0 and transform[5] == -transform[1] and transform[2] == transform[4] == 0,
            'GRID', 'Use a north-up grid with square pixels')
    east = transform[0] + width * transform[1]
    south = transform[3] + height * transform[5]
    require(math.isfinite(east) and math.isfinite(south) and east > transform[0] and south < transform[3],
            'GRID', 'DEM bounds are outside the finite projected grid')
    srs = dataset.GetSpatialRef()
    require(srs is not None and srs.IsProjected() and not srs.IsCompound() and srs.GetAxesCount() == 2
            and srs.GetLinearUnits() == 1, 'CRS', 'Use a two-dimensional projected metre CRS')
    authority = srs.GetAuthorityName(None)
    code = srs.GetAuthorityCode(None) if authority == 'EPSG' else None
    if authority is None:
        matches = {candidate.GetAuthorityCode(None) for candidate, confidence in srs.FindMatches()
                   if confidence == 100 and candidate.GetAuthorityName(None) == 'EPSG'}
        if len(matches) == 1:
            code = matches.pop()
    require(code and re.fullmatch(r'[1-9][0-9]{0,6}', code), 'CRS',
            'Use a projected metre CRS with a declared or uniquely matching EPSG code')
    canonical = osr.SpatialReference()
    require(canonical.ImportFromEPSG(int(code)) == 0, 'CRS', 'Could not resolve the declared EPSG code')
    canonical.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    srs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    require(srs.IsSame(canonical), 'CRS', 'DEM CRS differs from its EPSG definition')
    return width, height, transform, canonical, f'EPSG:{code}'


def windows(width, height):
    for y in range(0, height, 256):
        for x in range(0, width, 256):
            yield x, y, min(256, width - x), min(256, height - y)


def normalized_dem(dataset, width, height, transform, srs, path):
    from osgeo import gdal
    import numpy as np

    band = dataset.GetRasterBand(1)
    require(gdal.GetDataTypeName(band.DataType) in (
                'Byte', 'Int8', 'UInt16', 'Int16', 'UInt32', 'Int32', 'Float32', 'Float64'),
            'RASTER', 'Expected a supported scalar elevation band')
    require(band.GetScale() in (None, 1) and band.GetOffset() in (None, 0),
            'UNITS', 'Use elevations stored as metre values without a band scale or offset')
    require(band.GetUnitType().strip().lower() in ('', 'm', 'meter', 'meters', 'metre', 'metres'),
            'UNITS', 'DEM band unit conflicts with the declared metre elevations')
    declared = band.GetNoDataValue()
    mask = None if band.GetMaskFlags() == gdal.GMF_ALL_VALID else band.GetMaskBand()
    with gdal.GetDriverByName('GTiff').Create(str(path), width, height, 1, gdal.GDT_Float64,
                                               options=['TILED=YES', 'COMPRESS=DEFLATE']) as staged:
        staged.SetGeoTransform(transform)
        staged.SetSpatialRef(srs)
        target = staged.GetRasterBand(1)
        target.SetUnitType('metre')
        target.SetNoDataValue(float('nan'))
        for window in windows(width, height):
            elevation, mask_values = read_dem_window(band, mask, window, gdal.GDT_Float64)
            valid = np.ones(elevation.shape, dtype=bool) if mask_values is None else mask_values != 0
            if declared is not None:
                valid &= ~np.isnan(elevation) if math.isnan(declared) else elevation != declared
            require(np.isfinite(elevation[valid]).all(), 'GRID', 'Valid DEM elevations must be finite')
            elevation[~valid] = np.nan
            target.WriteArray(elevation, *window[:2])
    return local_tiff(path)


def derive(path, source, operation):
    from osgeo import gdal

    settings = {'scale': 1.0, 'slopeFormat': 'degree'} if operation == 'slope' else {
        'trigonometric': False, 'zeroForFlat': False,
    }
    with gdal.DEMProcessing(str(path), source, operation, format='GTiff', alg='Horn', computeEdges=False,
                            creationOptions=['TILED=YES', 'COMPRESS=DEFLATE'], **settings) as output:
        output.GetRasterBand(1).SetUnitType('degree')
        output.FlushCache()


def verify_output(path, width, height, transform, srs, prepared, operation):
    from osgeo import gdal
    import numpy as np

    def weighted(edge):
        # GDAL's float32 Horn stencil adds each middle sample twice.
        return edge[:, 0] + edge[:, 1] + edge[:, 1] + edge[:, 2]

    with local_tiff(path) as dataset:
        actual_crs = dataset.GetSpatialRef()
        require((dataset.RasterXSize, dataset.RasterYSize, dataset.RasterCount) == (width, height, 1)
                and dataset.GetGeoTransform() == transform and actual_crs is not None and actual_crs.IsSame(srs),
                'QC', 'Output dimensions, CRS or grid changed')
        band = dataset.GetRasterBand(1)
        require(band.DataType == gdal.GDT_Float32 and band.GetNoDataValue() == NODATA and band.GetUnitType() == 'degree',
                'QC', 'Unexpected datatype, angular unit or NoData sentinel')
        source = prepared.GetRasterBand(1)
        valid_cells = 0
        minimum, maximum = None, None
        for x, y, w, h in windows(width, height):
            values = band.ReadAsArray(x, y, w, h)
            actual = values != NODATA
            require(np.isfinite(values).all() and np.array_equal(actual, band.GetMaskBand().ReadAsArray(x, y, w, h) != 0),
                    'QC', 'Output validity mask or finite values failed readback')
            left, top = max(0, x - 1), max(0, y - 1)
            right, bottom = min(width, x + w + 1), min(height, y + h + 1)
            halo = np.full((h + 2, w + 2), np.nan)
            halo[top-y+1:bottom-y+1, left-x+1:right-x+1] = source.ReadAsArray(left, top, right - left, bottom - top)
            neighborhoods = np.lib.stride_tricks.sliding_window_view(halo, (3, 3))
            complete = np.isfinite(neighborhoods).all(axis=(-2, -1))
            with np.errstate(over='ignore', invalid='ignore'):
                samples = neighborhoods[complete].astype(np.float32)
                dz_east = (weighted(samples[:, :, 2]) - weighted(samples[:, :, 0])).astype(np.float64)
                dz_south = (weighted(samples[:, 2, :]) - weighted(samples[:, 0, :])).astype(np.float64)
            require(np.isfinite(dz_east).all() and np.isfinite(dz_south).all(), 'QC', 'Horn gradient overflowed')
            if operation == 'slope':
                expected = np.degrees(np.arctan2(np.hypot(dz_east, dz_south) / 8, transform[1]))
                expected_mask = complete
                range_end = 90
            else:
                nonflat = (dz_east != 0) | (dz_south != 0)
                expected = np.degrees(np.arctan2(-dz_east[nonflat], dz_south[nonflat])) % 360
                expected_mask = complete.copy()
                expected_mask[complete] = nonflat
                range_end = 360
            require(np.array_equal(actual, expected_mask), 'QC', 'Horn neighborhood validity differs from readback')
            measured = values[actual]
            error = np.abs(measured.astype('float64') - expected)
            if operation == 'aspect':
                error = np.minimum(error, 360 - error)
            require(np.all((measured >= 0) & (measured <= range_end)) and np.all(error <= 3e-5),
                    'QC', 'Readback angles differ from the Horn control')
            valid_cells += measured.size
            if measured.size:
                low, high = float(measured.min()), float(measured.max())
                minimum = low if minimum is None else min(minimum, low)
                maximum = high if maximum is None else max(maximum, high)
    return {'edgePolicy': 'strict_3x3_nodata', 'nodata': NODATA,
            'validCells': valid_cells, 'nodataCells': width * height - valid_cells,
            'minimumDegrees': minimum, 'maximumDegrees': maximum}


def execute(job, temp, version):
    args, limits = job['args'], job['limits']
    require(job['tool'] == TOOL and isinstance(args, dict)
            and {'dem', 'operation', 'output', 'vertical_unit_to_metre'} <= set(args)
            and set(args) <= {'dem', 'operation', 'output', 'vertical_unit_to_metre', 'horizontal_crs', 'vertical_datum'},
            'INPUT', 'Unexpected terrain parameters')
    operation = args['operation']
    require(operation in ('slope', 'aspect') and type(args['vertical_unit_to_metre']) in (int,float)
            and args['vertical_unit_to_metre'] == 1, 'INPUT', 'Choose slope or aspect and declare metre elevations')
    datum = args.get('vertical_datum')
    require('vertical_datum' not in args or (isinstance(datum, str) and 0 < len(datum) <= 240 and datum == datum.strip()
            and datum.lower() not in ('unknown', 'unspecified', 'none', 'n/a')),
            'VERTICAL_DATUM_UNRESOLVED', 'Declare a named vertical datum')
    dem_path = tiff_path(args['dem'])
    output = tiff_path(args['output'], output=True)
    with ExitStack() as stack:
        root = workspace(job['root'], job['trustedRoots'], stack)
        directory, leaf = parent(root, output, stack)
        require(not exists(directory, leaf), 'OUTPUT_EXISTS', 'Choose a new GeoTIFF name')
        source = Snapshot(root, dem_path, temp / 'dem.tif', limits['maxFileBytes'])
        with input_tiff(source.destination) as input_dem:
            width, height, transform, srs, epsg = projected_grid(input_dem, limits['maxCells'])
            require(args.get('horizontal_crs', epsg) == epsg, 'CRS', 'DEM CRS differs from the declared horizontal CRS')
            embedded_datum = input_dem.GetMetadataItem('VERTICAL_DATUM')
            require(datum is None or embedded_datum is None or datum == embedded_datum,
                    'VERTICAL_DATUM_UNRESOLVED', 'DEM vertical datum differs from the declared reference')
            prepared = normalized_dem(input_dem, width, height, transform, srs, temp / 'normalized.tif')
        path = temp / 'terrain.tif'
        with prepared:
            derive(path, prepared, operation)
            domain = verify_output(path, width, height, transform, srs, prepared, operation)
        require(0 < path.stat().st_size <= limits['maxOutputBytes'], 'OUTPUT_LIMIT', 'GeoTIFF exceeds maxOutputBytes')
        with path.open('rb') as file:
            sha, size = hash_stream(file, limits['maxOutputBytes'])

        def verify_destination(expected=None):
            with ExitStack() as check:
                actual_root = workspace(job['root'], job['trustedRoots'], check)
                actual, name = parent(actual_root, output, check)
                require(os.path.samestat(os.fstat(directory), os.fstat(actual)),
                        'OUTPUT_CHANGED', 'Publication directory moved')
                source.verify(actual_root)
                if expected is not None:
                    require(identity(os.stat(name, dir_fd=actual, follow_symlinks=False)) == expected,
                            'OUTPUT_CHANGED', 'Published path changed')

        verify_destination()
        verify_destination(publish(directory, leaf, path, size, sha))
        return {'success': True, 'tool': TOOL, **job['context'], 'plugin': 'gis-terrain-derivatives', 'pluginVersion': '1.1.0',
                'operation': operation, 'backend': {'name': 'GDAL', 'gdalVersion': version, 'algorithm': 'Horn'},
                'source': source.receipt, 'output': {'path': output, 'sha256': sha, 'sizeBytes': size, 'mediaType': 'image/tiff'},
                'grid': {'width': width, 'height': height, 'crs': epsg, 'geotransform': list(transform), 'pixelSizeMetre': transform[1]},
                'units': {'verticalUnitToMetre': 1, 'verticalDatum': datum or embedded_datum, 'slope': 'degree' if operation == 'slope' else None,
                          'aspect': 'clockwise_from_grid_north_downslope' if operation == 'aspect' else None},
                'domain': domain, 'qc': {'status': 'PASSED', 'readbackPassed': True, 'gridUnchanged': True, 'rangeChecked': True},
                'execution': {'state': 'completed'}}


def run(job):
    limits = job['limits']
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = limits['memoryBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
    resource.setrlimit(resource.RLIMIT_FSIZE, (max(limits['maxOutputBytes'], limits['maxFileBytes']),) * 2)
    try:
        deny_network()
        from osgeo import gdal, osr
        import numpy
    except (ImportError, OSError, RuntimeError) as error:
        raise Refusal('BACKEND_UNAVAILABLE', 'Configure system GDAL, NumPy and libseccomp') from error
    version = gdal.VersionInfo('RELEASE_NAME')
    require(version == job['gdalVersion'], 'BACKEND_VERSION', 'Configured GDAL version differs from the installed version')
    gdal.UseExceptions()
    osr.UseExceptions()
    for key, value in {'GDAL_DISABLE_READDIR_ON_OPEN': 'EMPTY_DIR', 'GDAL_PAM_ENABLED': 'NO', 'GDAL_NUM_THREADS': '1',
                       'GEOREF_SOURCES': 'INTERNAL', 'GTIFF_SRS_SOURCE': 'GEOKEYS', 'PROJ_NETWORK': 'OFF'}.items():
        gdal.SetConfigOption(key,value)
    gdal.SetCacheMax(min(16, int(os.getenv('GDAL_CACHEMAX', '16'))) << 20)
    return execute(job, Path.cwd(), version)


def main():
    try:
        require(len(sys.argv) == 3 and sys.argv[1] == '--job', 'CONTRACT', 'Expected a private host job file')
        with open(sys.argv[2], 'rb') as file:
            data = file.read(65537)
        require(len(data) <= 65536, 'CONTRACT', 'Host job exceeded its byte limit')
        result = run(json.loads(data))
    except Refusal as error:
        result = {'success': False, 'code': error.code, 'message': str(error)}
    except (MemoryError, OverflowError):
        result = {'success': False, 'code': 'RESOURCE_LIMIT', 'message': 'Worker resource limit exceeded'}
    except FileNotFoundError:
        result = {'success': False, 'code': 'NOT_FOUND', 'message': 'An input or its directory is missing'}
    except PermissionError:
        result = {'success': False, 'code': 'PERMISSION', 'message': 'Read access or exclusive publication was denied'}
    except (RuntimeError, ValueError, OSError):
        result = {'success': False, 'code': 'BACKEND_FAILED', 'message': 'GDAL failed to produce the requested GeoTIFF'}
    print(json.dumps(result, ensure_ascii=True, allow_nan=False, separators=(',', ':')))


if __name__ == '__main__':
    main()

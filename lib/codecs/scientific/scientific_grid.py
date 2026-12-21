"""GeoTIFF I/O using the GDAL shared library already loaded by the pinned Pyogrio wheel."""
from contextlib import contextmanager
import ctypes as c
from pathlib import Path

from affine import Affine
import numpy as np
from pyogrio import _ogr
from pyproj import CRS

from scientific_source import require, supported


GDAL = c.CDLL(_ogr.__file__)
P, S, I, D = c.c_void_p, c.c_char_p, c.c_int, c.c_double
STRINGS, DOUBLES = c.POINTER(S), c.POINTER(D)
TYPES = {'uint8': 1, 'uint16': 2, 'int16': 3, 'uint32': 4, 'int32': 5, 'float32': 6, 'float64': 7,
         'uint64': 12, 'int64': 13, 'int8': 14}
DTYPES = {code: np.dtype(name) for name, code in TYPES.items()}


def bind(name, result, *args):
    function = getattr(GDAL, name)
    function.argtypes, function.restype = args, result
    return function


create = bind('GDALCreate', P, P, S, I, I, I, I, STRINGS)
open_ex = bind('GDALOpenEx', P, S, c.c_uint, STRINGS, STRINGS, STRINGS)
close = bind('GDALClose', I, P)
driver = bind('GDALGetDriverByName', P, S)
set_options = bind('CPLSetConfigOption', None, S, S)
set_cache = bind('GDALSetCacheMax64', None, c.c_int64)
set_transform = bind('GDALSetGeoTransform', I, P, DOUBLES)
set_projection = bind('GDALSetProjection', I, P, S)
get_transform = bind('GDALGetGeoTransform', I, P, DOUBLES)
get_projection = bind('GDALGetProjectionRef', S, P)
get_count = bind('GDALGetRasterCount', I, P)
get_width = bind('GDALGetRasterXSize', I, P)
get_height = bind('GDALGetRasterYSize', I, P)
get_band = bind('GDALGetRasterBand', P, P, I)
get_type = bind('GDALGetRasterDataType', I, P)
get_block = bind('GDALGetBlockSize', None, P, c.POINTER(I), c.POINTER(I))
get_nodata = bind('GDALGetRasterNoDataValue', D, P, c.POINTER(I))
set_nodata = bind('GDALSetRasterNoDataValue', I, P, D)
set_nodata_i64 = bind('GDALSetRasterNoDataValueAsInt64', I, P, c.c_int64)
set_nodata_u64 = bind('GDALSetRasterNoDataValueAsUInt64', I, P, c.c_uint64)
raster_io = bind('GDALRasterIO', I, P, I, I, I, I, I, P, I, I, I, I, I)
warp = bind('GDALReprojectImage', I, P, S, P, S, I, D, D, P, P, P)


def configure():
    set_options(b'GDAL_PAM_ENABLED', b'NO')
    set_options(b'GDAL_DRIVER_PATH', b'disable')
    set_options(b'PROJ_NETWORK', b'OFF')
    set_cache(32 * 2**20)


def checked(status, message):
    require(status == 0, message, 'OUTPUT_QC_FAILED')


@contextmanager
def create_grid(path, driver_name, width, height, count, dtype, transform, crs, nodata, options=()):
    """Own a temporary MEM dataset or an output GTiff until its handle is closed."""
    supported(dtype.name in TYPES, 'GeoTIFF data type is unsupported')
    opts = (S * (len(options) + 1))(*options, None)
    handle = create(driver(driver_name), bytes(path), width, height, count, TYPES[dtype.name], opts)
    require(handle, 'Cannot create grid', 'OUTPUT_QC_FAILED')
    try:
        checked(set_transform(handle, (D * 6)(*transform.to_gdal())), 'Cannot write grid transform')
        checked(set_projection(handle, crs.to_wkt().encode()), 'Cannot write grid CRS')
        if nodata is not None:
            setter = set_nodata_i64 if dtype.name == 'int64' else set_nodata_u64 if dtype.name == 'uint64' else set_nodata
            for i in range(1, count + 1):
                checked(setter(get_band(handle, i), nodata), 'Cannot write grid NoData')
        yield handle
    finally:
        checked(close(handle), 'Cannot close written grid')


@contextmanager
def read_grid(path):
    """Open only a trusted, self-contained GTiff for verification."""
    handle = open_ex(bytes(path), 2, (S * 2)(b'GTiff', None), None, None)
    require(handle, 'Cannot reopen GeoTIFF', 'OUTPUT_QC_FAILED')
    try:
        yield handle
    finally:
        checked(close(handle), 'Cannot close readback grid')


def write_band(handle, index, data):
    """Write a native-endian 2D array to the matching grid band."""
    buffer = np.ascontiguousarray(data)
    height, width = buffer.shape
    checked(raster_io(get_band(handle, index), 1, 0, 0, width, height, buffer.ctypes.data,
                      width, height, TYPES[buffer.dtype.name], 0, 0), 'Cannot write raster samples')


def read_band(handle, index, x, y, width, height):
    """Read a bounded window of one band in its stored data type."""
    band = get_band(handle, index)
    dtype_code = get_type(band)
    buffer = np.empty((height, width), dtype=DTYPES[dtype_code])
    checked(raster_io(band, 0, x, y, width, height, buffer.ctypes.data, width, height, dtype_code, 0, 0),
            'Cannot read raster samples')
    return buffer


def reproject(data, fill, selected, transform, width, height):
    """Reproject a single band using nearest-neighbor and bounded GDAL warp memory."""
    rows, columns = data.shape
    with create_grid(b'', b'MEM', columns, rows, 1, data.dtype, selected.transform, selected.source_crs, fill) as src:
        write_band(src, 1, data)
        with create_grid(b'', b'MEM', width, height, 1, data.dtype, transform, selected.crs, fill) as dst:
            write_band(dst, 1, np.full((height, width), fill, dtype=data.dtype))
            checked(warp(src, None, dst, None, 0, 32 * 2**20, 0., None, None, None), 'Cannot align grid')
            return read_band(dst, 1, 0, 0, width, height)


def metadata(handle):
    """Return raster dimensions, transform, CRS, storage types, blocks and NoData from GDAL."""
    values = (D * 6)()
    checked(get_transform(handle, values), 'Cannot read grid transform')
    bands = []
    for i in range(1, get_count(handle) + 1):
        band = get_band(handle, i)
        width, height, has_nodata = I(), I(), I()
        nodata = get_nodata(band, c.byref(has_nodata))
        get_block(band, c.byref(width), c.byref(height))
        bands.append((DTYPES[get_type(band)], (width.value, height.value), nodata if has_nodata.value else None))
    return (get_width(handle), get_height(handle)), Affine.from_gdal(*values), CRS.from_wkt(get_projection(handle).decode()), bands


def verify(path: Path, width, height, dtype, transform, crs, nodata, checks):
    """Verify tiled GeoTIFF grid, band metadata and corner/center samples after close."""
    with read_grid(path) as src:
        shape, actual_transform, actual_crs, bands = metadata(src)
        require(shape == (width, height) and len(bands) == len(checks) and actual_transform.almost_equals(transform)
                and actual_crs.equals(crs, ignore_axis_order=True), 'GeoTIFF readback grid differs', 'OUTPUT_QC_FAILED')
        for index, (band_meta, expected) in enumerate(zip(bands, checks), 1):
            actual_dtype, tile, fill = band_meta
            require(actual_dtype == dtype and tile == (256, 256)
                    and (fill == nodata or fill is not None and nodata is not None and np.isnan(fill) and np.isnan(nodata)),
                    'GeoTIFF readback band metadata differ', 'OUTPUT_QC_FAILED')
            samples = [read_band(src, index, x, y, 1, 1).item()
                       for x, y in ((0, 0), (width // 2, height // 2), (width - 1, height - 1))]
            require(np.array_equal(np.asarray(samples, dtype=dtype), np.asarray(expected, dtype=dtype), equal_nan=True),
                    'GeoTIFF readback sample differs', 'OUTPUT_QC_FAILED')

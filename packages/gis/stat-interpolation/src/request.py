"""Validate the fixed IDW request again at the worker process boundary."""

from math import isclose
import os
import re

from files import require

NODATA = -1.7976931348623157e308
# Numerical bounds preserve representable centres, distances, weights and squared residuals.
COORD_LIMIT = 1e9
MIN_DISTANCE = 1e-4
VALUE_LIMIT = 1e100


def bounded(value, minimum, maximum, integer=False):
    return type(value) in ((int,) if integer else (int, float)) and minimum <= value <= maximum


def fields(data, keys):
    require(type(data) is dict and set(data) == set(keys.split()), 'PARAMETER', 'Unexpected or missing request fields')


def label(text, limit):
    return isinstance(text, str) and 0 < len(text) <= limit and text == text.strip() and text.isprintable()


def relative(path):
    return label(path, 1024) and all(c not in path for c in '\\:|') and all(
        component not in ('', '.', '..') and len(os.fsencode(component)) <= 255 for component in path.split('/'))


def validate(request, limits):
    fields(request, 'input outputDir layer valueField crs valueUnit observationSupport extent cellSize method '
                    'duplicatePolicy missingPolicy missingSentinels extrapolation idw validation')
    require(relative(request['input']) and request['input'].lower().endswith(('.gpkg', '.parquet', '.geoparquet'))
            and relative(request['outputDir'])
            and all(re.fullmatch(r'[A-Za-z0-9_-][A-Za-z0-9_.-]*', part) for part in request['outputDir'].split('/')),
            'PATH', 'Use a Session-relative GeoPackage or GeoParquet and a new ASCII output directory below an existing parent')
    require(all(label(request[key], 128) for key in ('layer', 'valueField')), 'PARAMETER', 'Specify the exact layer and field names')
    require(isinstance(request['crs'], str) and re.fullmatch(r'EPSG:[1-9][0-9]{0,5}', request['crs']) and request['crs'] not in {'EPSG:4326','EPSG:4269','EPSG:3857'},
            'INPUT_CRS', 'Specify a projected EPSG CRS')
    require(label(request['valueUnit'], 32) and request['valueUnit'].isascii()
            and request['valueUnit'].casefold() not in {'unknown', 'unspecified', 'n/a', '?', '-'},
            'UNITS', 'Declare a value unit (use 1 for a dimensionless observation)')
    require(label(request['observationSupport'], 256), 'PARAMETER', 'Describe shared observation timing and spatial support')
    require(request['method'] == 'idw' and request['duplicatePolicy'] == 'reject'
            and request['missingPolicy'] in ('reject', 'exclude') and request['extrapolation'] == 'inside_hull_only',
            'PARAMETER', 'Use IDW, exact duplicate rejection and convex hull masking')
    sentinels = request['missingSentinels']
    require(type(sentinels) is list and len(sentinels) <= 32
            and all(bounded(v, -VALUE_LIMIT, VALUE_LIMIT) for v in sentinels) and len(set(sentinels)) == len(sentinels),
            'PARAMETER', 'Declare up to 32 distinct finite missing sentinels')
    extent, cell = request['extent'], request['cellSize']
    require(type(extent) is list and len(extent) == 4 and all(bounded(x, -COORD_LIMIT, COORD_LIMIT) for x in extent)
            and extent[0] < extent[2] and extent[1] < extent[3] and bounded(cell, MIN_DISTANCE, COORD_LIMIT),
            'PARAMETER', 'Use ordered finite extent bounds and a positive cell size in CRS units')
    dimensions = [(extent[i + 2] - extent[i]) / cell for i in range(2)]
    width, height = map(round, dimensions)
    require(all(isclose(n, round(n), abs_tol=1e-8, rel_tol=0) for n in dimensions),
            'PARAMETER', 'Extent spans must divide into whole cells')
    require(0 < width <= 8192 and 0 < height <= 8192 and width * height <= limits['maxCells'],
            'GRID_BUDGET', 'Requested grid exceeds the cell or axis budget')
    idw = request['idw']
    fields(idw, 'power neighbors maxPoints radius')
    require(bounded(idw['power'], .1, 10) and bounded(idw['radius'], MIN_DISTANCE, COORD_LIMIT)
            and bounded(idw['maxPoints'], 1, 512, integer=True)
            and bounded(idw['neighbors'], 1, idw['maxPoints'], integer=True),
            'PARAMETER', 'Use power 0.1–10, a bounded radius and 1 <= neighbors <= maxPoints <= 512')
    cv = request['validation']
    fields(cv, 'scheme folds blockSize seed')
    require(cv['scheme'] == 'spatial_block' and bounded(cv['folds'], 3, 20, integer=True)
            and bounded(cv['blockSize'], MIN_DISTANCE, COORD_LIMIT) and bounded(cv['seed'], 0, 2**32 - 1, integer=True),
            'VALIDATION_SPLIT', 'Use 3–20 spatial folds, a positive block size and an unsigned 32-bit seed')
    return width, height


def algorithm(idw):
    return (f"invdistnn:power={idw['power']}:smoothing=0:radius={idw['radius']}:"
            f"max_points={idw['maxPoints']}:min_points={idw['neighbors']}:nodata={NODATA}")

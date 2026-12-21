"""Adapt GDAL Grid's invdistnn algorithm to rasters and exact held-out locations."""

from collections import defaultdict
from contextlib import closing
from hashlib import sha256
from math import floor, fsum, isclose, sqrt
import json
import sqlite3

import numpy as np
from osgeo import gdal, ogr, osr

from files import require, Refusal
from request import algorithm, bounded, COORD_LIMIT, NODATA, VALUE_LIMIT


BACKEND = 'gdal_grid:invdistnn'


def read_samples(snapshot, request, limits):
    parquet = snapshot.suffix == '.parquet'
    if not parquet:
        # Refuse views, virtual tables and non-GeoPackage SQLite databases before OGR reads the layer.
        with open(snapshot, 'rb') as stream:
            header = stream.read(72)
        require(header.startswith(b'SQLite format 3\0') and header[68:72] in (b'GPKG', b'GP10', b'GP11'),
                'GEOMETRY', 'Input must be a self-contained GeoPackage')
        with closing(sqlite3.connect(snapshot.as_uri() + '?mode=ro&immutable=1', uri=True)) as connection:
            connection.execute('PRAGMA trusted_schema=OFF')
            plain = connection.execute("SELECT type FROM pragma_table_list WHERE schema='main' AND name=?",
                                       (request['layer'],)).fetchone()
            require(plain == ('table',), 'GEOMETRY', 'Select a stored point layer, not a view or virtual table')
            columns = {row[0] for row in connection.execute("SELECT name FROM pragma_table_xinfo(?, 'main') WHERE hidden=0",
                                                           (request['layer'],))}
            require(request['valueField'] in columns, 'VALUE_FIELD', 'Value field not found')
            layer_name = '"' + request['layer'].replace('"', '""') + '"'
            value_name = '"' + request['valueField'].replace('"', '""') + '"'
            storage = connection.execute(f"SELECT typeof({value_name}) FROM {layer_name} LIMIT ?",
                                         (limits['maxSamples'] + 1,)).fetchall()
            require(len(storage) <= limits['maxSamples'], 'SAMPLE_COUNT', 'Input exceeds the feature budget')
            require(all(kind in ('null', 'integer', 'real') for (kind,) in storage),
                    'VALUE_FIELD', 'Stored observations must be numeric or null')
    driver = 'Parquet' if parquet else 'GPKG'
    require(gdal.GetDriverByName(driver), 'BACKEND_UNAVAILABLE', f'GDAL {driver} driver is required')
    dataset = gdal.OpenEx(str(snapshot), gdal.OF_VECTOR | gdal.OF_READONLY, allowed_drivers=[driver])
    require(dataset is not None, 'GEOMETRY', f'Cannot open {driver}')
    layer = dataset.GetLayer(0) if parquet else dataset.GetLayerByName(request['layer'])
    require(layer is not None and layer.GetName() == request['layer'] and layer.GetGeomType() == ogr.wkbPoint,
            'GEOMETRY', 'Select a named 2-D Point layer')
    if parquet:
        require(layer.GetMetadataItem('geo', '_PARQUET_METADATA_'),
                'GEOMETRY', 'Input requires GeoParquet geometry metadata')
    crs = layer.GetSpatialRef()
    expected = osr.SpatialReference()
    try:
        expected.ImportFromEPSG(int(request['crs'].split(':')[1]))
    except RuntimeError as error:
        raise Refusal('INPUT_CRS', 'Requested EPSG code is unavailable') from error
    require(crs is not None and crs.IsProjected() and expected.IsProjected()
            and not crs.IsCompound() and crs.GetAxesCount() == 2,
            'INPUT_CRS', 'Input and request must identify a two-axis projected CRS')
    crs = crs.Clone()
    for srs in (crs, expected):
        srs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    require(crs.IsSame(expected), 'INPUT_CRS', 'Input CRS does not match the requested CRS')
    linear = crs.GetLinearUnits()
    unit = {1.0: 'metre', 0.3048: 'international foot', 1200 / 3937: 'US survey foot'}.get(linear)
    require(unit is not None, 'UNITS', 'Only metre and foot horizontal axes are supported')
    definition = layer.GetLayerDefn()
    idx = definition.GetFieldIndex(request['valueField'])
    require(idx >= 0, 'VALUE_FIELD', 'Value field not found')
    field = definition.GetFieldDefn(idx)
    require(field.GetName() == request['valueField'] and field.GetType() in (ogr.OFTReal, ogr.OFTInteger, ogr.OFTInteger64)
            and field.GetSubType() != ogr.OFSTBoolean, 'VALUE_FIELD', 'Value field must be a numeric observation attribute')
    counts = dict(input=0, valid=0, distinct=0, duplicates=0, missing=0, excluded=0)
    rows = []
    seen = set()
    for feature in layer:
        counts['input'] += 1
        require(counts['input'] <= limits['maxSamples'], 'SAMPLE_COUNT', 'Input exceeds the feature budget')
        geometry = feature.GetGeometryRef()
        require(geometry is not None and geometry.GetGeometryType() == ogr.wkbPoint and not geometry.IsEmpty(),
                'GEOMETRY', 'All observations must have nonempty 2-D point geometry')
        x, y = geometry.GetX(), geometry.GetY()
        require(all(bounded(v, -COORD_LIMIT, COORD_LIMIT) for v in (x, y)), 'GEOMETRY', 'XY coordinates exceed finite limits')
        # Duplicate rejection applies even to rows whose measurements would be excluded.
        require((x, y) not in seen, 'DUPLICATES', 'Repeated exact XY coordinate; resolve duplicates upstream')
        seen.add((x, y))
        value = feature.GetField(idx)
        if value is None or not np.isfinite(value) or value in request['missingSentinels']:
            counts['missing'] += 1
            require(request['missingPolicy'] == 'exclude', 'VALUE_FIELD', 'Missing, nonfinite or sentinel observation')
            counts['excluded'] += 1
            continue
        require(bounded(value, -VALUE_LIMIT, VALUE_LIMIT) and (type(value) != int or abs(value) <= 2**53 - 1),
                'VALUE_FIELD', 'Observation is outside the safe Float64 range')
        rows.append((x, y, float(value)))
    counts['valid'] = counts['distinct'] = len(rows)
    return sorted(rows), counts, crs, {'authority': request['crs'], 'linear_unit': unit,
                                      'metres_per_unit': linear, 'axis_order': 'traditional GIS XY', 'wkt': crs.ExportToWkt()}


def hull(rows, code):
    points = ogr.Geometry(ogr.wkbMultiPoint)
    for x, y, _ in rows:
        point = ogr.Geometry(ogr.wkbPoint)
        point.AddPoint_2D(x, y)
        points.AddGeometry(point)
    polygon = points.ConvexHull()
    require(polygon is not None and polygon.GetGeometryType() == ogr.wkbPolygon and polygon.GetArea() > 0,
            code, 'At least three non-collinear training locations are required')
    ring = polygon.GetGeometryRef(0)
    return np.asarray(ring.GetPoints())[:, :2]


def membership(x, y, ring):
    # Convex polygon half-planes, including the boundary. Translate before multiplying.
    shifted = ring - ring[0]
    direction = np.sign(np.sum(shifted[:-1, 0] * shifted[1:, 1] - shifted[1:, 0] * shifted[:-1, 1]))
    inside = np.ones(np.broadcast_shapes(np.shape(x), np.shape(y)), dtype=bool)
    for (ax, ay), (bx, by) in zip(ring[:-1], ring[1:]):
        inside &= direction * ((bx - ax) * (y - ay) - (by - ay) * (x - ax)) >= 0
    return inside


def memory_layer(rows):
    dataset = gdal.GetDriverByName('MEM').Create('', 0, 0, 0)
    layer = dataset.CreateLayer('observations', geom_type=ogr.wkbPoint25D)
    for x, y, value in rows:
        feature = ogr.Feature(layer.GetLayerDefn())
        point = ogr.Geometry(ogr.wkbPoint25D)
        point.AddPoint(x, y, value)
        feature.SetGeometry(point)
        layer.CreateFeature(feature)
    return dataset


def grid(dataset, alg, bounds, width, height):
    result = gdal.Grid('', dataset, format='MEM', outputType=gdal.GDT_Float64,
                       outputBounds=bounds, width=width, height=height, algorithm=alg, noData=NODATA)
    require(result is not None and result.RasterCount == 1, 'BACKEND_CONTRACT', 'GDAL Grid did not return a scalar band')
    return result


def metrics(errors, count):
    predicted = len(errors)
    return {'test_count': count, 'predicted_count': predicted, 'unpredicted_count': count - predicted,
            'coverage': predicted / count, 'bias': fsum(errors) / predicted if predicted else None,
            'mae': fsum(map(abs, errors)) / predicted if predicted else None,
            'rmse': sqrt(fsum(e * e for e in errors) / predicted) if predicted else None}


def validate_spatial(rows, request, alg):
    cv = request['validation']
    xmin, ymin = request['extent'][:2]
    blocks = defaultdict(list)
    for row in rows:
        x, y, _ = row
        blocks[floor((x - xmin) / cv['blockSize']), floor((y - ymin) / cv['blockSize'])].append(row)
    require(len(blocks) >= cv['folds'], 'VALIDATION_SPLIT', 'Not enough occupied blocks for the requested folds')
    ordered = sorted(blocks, key=lambda b: (sha256(f"{cv['seed']}:{b[0]}:{b[1]}".encode()).digest(), b))
    groups = [ordered[i::cv['folds']] for i in range(cv['folds'])]
    results, pooled, evaluated = [], [], []
    for fold, group in enumerate(groups):
        held = set(group)
        train = sorted(row for b in ordered if b not in held for row in blocks[b])
        test = sorted(row for b in group for row in blocks[b])
        require(len(train) >= request['idw']['neighbors'], 'VALIDATION_SPLIT', 'Too few training observations for the requested minimum neighbors')
        ring = hull(train, 'VALIDATION_SPLIT')
        dataset = memory_layer(train)
        errors = []
        for x, y, value in test:
            if not membership(x, y, ring):
                continue
            # Sample at the held-out XY, not a production cell centre. Reuse the same engine and algorithm.
            result = grid(dataset, alg, (x - 1, y + 1, x + 1, y - 1), 1, 1)
            transform = result.GetGeoTransform()
            require(abs(transform[0] + transform[1] / 2 - x) <= 2e-7
                    and abs(transform[3] + transform[5] / 2 - y) <= 2e-7,
                    'BACKEND_CONTRACT', 'GDAL validation grid did not centre on the held-out location')
            prediction = float(result.ReadAsArray()[0, 0])
            if prediction != NODATA:
                require(bounded(prediction, -2 * VALUE_LIMIT, 2 * VALUE_LIMIT),
                        'BACKEND_CONTRACT', 'GDAL returned an invalid validation prediction')
                errors.append(prediction - value)
                evaluated.append((fold, x, y))
        pooled.extend(errors)
        results.append({'fold_id': fold, 'train_count': len(train), 'blocks': group, **metrics(errors, len(test))})
    require(pooled, 'VALIDATION_SPLIT', 'Zero held-out predictions under the training hull and radius; change the explicit CV setup or collect more observations')
    def digest(fields):
        return sha256(json.dumps(fields, separators=(',', ':'), allow_nan=False).encode()).hexdigest()

    dataset = digest([request['crs'], request['valueField'], request['observationSupport'], rows])
    split = digest([cv['folds'], float(cv['blockSize']), cv['seed'], float(xmin), float(ymin), evaluated])
    return {'schema_version': 1, **cv, 'origin': [xmin, ymin], 'dataset': dataset, 'split': split,
            'assignment': 'SHA-256 of ASCII seed:column:row, sorted by digest then block XY; round-robin to folds',
            'unit': request['valueUnit'], 'per_fold': results, 'metrics': metrics(pooled, len(rows))}


def validation_receipt(cv):
    """Project the same pooled and per-fold errors without the per-site block assignments."""
    return {**{key: cv[key] for key in ('scheme', 'folds', 'unit', 'metrics')},
            'per_fold': [{key: value for key, value in fold.items() if key != 'blocks'}
                         for fold in cv['per_fold']]}


def verify_idw(x, y, rows, options, actual):
    """Check unambiguous invdistnn cells against independently calculated weights."""
    distances = sorted(((ax-x)**2 + (ay-y)**2, value) for ax, ay, value in rows)
    radius_squared = options['radius']**2
    if any(isclose(distance, radius_squared, rel_tol=1e-13) for distance, _ in distances):
        return
    candidates = [pair for pair in distances if pair[0] < radius_squared]
    cap = options['maxPoints']
    if len(candidates) > cap and isclose(candidates[cap-1][0], candidates[cap][0], rel_tol=1e-13):
        return
    if len(candidates) < options['neighbors']:
        require(actual == NODATA, 'OUTPUT_QC', 'GDAL reported a value below minimum neighbor support')
        return
    nearest = candidates[:cap]
    shortest = nearest[0][0]
    if shortest == 0:
        expected = nearest[0][1]
    elif shortest <= 1e-12:
        return
    else:
        weights = [(shortest/distance)**(options['power']/2) for distance, _ in nearest]
        expected = fsum(weight * value for weight, (_, value) in zip(weights, nearest, strict=True)) / fsum(weights)
    tolerance = 1e-12 * max(abs(value) for _, value in nearest)
    require(actual != NODATA and isclose(actual, expected, rel_tol=1e-12, abs_tol=tolerance),
            'OUTPUT_QC', 'GDAL prediction differs from independently weighted observations')


def write_prediction(path, rows, ring, crs, request, alg, dimensions, limits):
    width, height = dimensions
    xmin, ymin, xmax, ymax = request['extent']
    step = request['cellSize']
    transform = (xmin, step, 0, ymax, 0, -step)
    require(width * height * (len(ring) - 1) <= limits['maxHullChecks'],
            'GRID_BUDGET', 'Grid and convex hull exceed the masking work budget')
    result = grid(memory_layer(rows), alg, (xmin, ymax, xmax, ymin), width, height)
    raw_transform = result.GetGeoTransform()
    require(raw_transform[::3] == transform[::3]
            and abs(raw_transform[1] - step) <= step * 1e-8 and abs(raw_transform[5] + step) <= step * 1e-8
            and raw_transform[2] == raw_transform[4] == 0, 'BACKEND_CONTRACT', 'GDAL returned an unexpected grid')
    output = gdal.GetDriverByName('GTiff').Create(str(path), width, height, 1, gdal.GDT_Float64)
    output.SetGeoTransform(transform)
    output.SetSpatialRef(crs)
    band = output.GetRasterBand(1)
    band.SetNoDataValue(NODATA)
    band.SetUnitType(request['valueUnit'])
    xs = xmin + (np.arange(width) + .5) * step
    valid_count = 0
    for row in range(height):
        values = result.ReadAsArray(0, row, width, 1)
        values[:, ~membership(xs, ymax - (row + .5) * step, ring)] = NODATA
        valid = values != NODATA
        require(np.all(np.isfinite(values)) and np.all(np.abs(values[valid]) <= 2 * VALUE_LIMIT),
                'BACKEND_CONTRACT', 'GDAL returned nonfinite or out-of-range pixels')
        valid_count += int(valid.sum())
        band.WriteArray(values, 0, row)
    band = None
    output.Close()
    require(valid_count > 0, 'OUTPUT_QC', 'No valid cell centres inside the hull and configured neighborhood')
    readback = gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=['GTiff'])
    require(readback is not None and (readback.RasterXSize, readback.RasterYSize, readback.RasterCount) == (width, height, 1)
            and readback.GetGeoTransform() == transform and readback.GetSpatialRef().IsSame(crs),
            'OUTPUT_QC', 'GeoTIFF dimensions, transform or CRS failed readback')
    rb = readback.GetRasterBand(1)
    require(rb.DataType == gdal.GDT_Float64 and rb.GetNoDataValue() == NODATA and rb.GetUnitType() == request['valueUnit']
            and rb.GetMaskFlags() == gdal.GMF_NODATA, 'OUTPUT_QC', 'GeoTIFF band type, unit or NoData mask failed readback')
    cells = width * height
    probes = {divmod(i * (cells - 1) // 31, width) for i in range(32)}
    by_row = defaultdict(list)
    for row, col in sorted(probes):
        by_row[row].append(col)
    verified = 0
    mask = rb.GetMaskBand()
    for row in range(height):
        pixels = rb.ReadAsArray(0, row, width, 1)
        valid = pixels != NODATA
        inside = membership(xs, ymax - (row + .5) * step, ring)
        expected = result.ReadAsArray(0, row, width, 1)
        expected[:, ~inside] = NODATA
        require(np.array_equal(pixels, expected) and np.array_equal(valid, mask.ReadAsArray(0, row, width, 1) != 0),
                'OUTPUT_QC', 'GeoTIFF pixel or mask readback mismatch')
        for col in by_row[row]:
            if inside[col]:
                verify_idw(float(xs[col]), ymax - (row + .5) * step, rows, request['idw'], float(pixels[0, col]))
        verified += int(valid.sum())
    require(verified == valid_count, 'OUTPUT_QC', 'Valid-cell count changed after write')
    return {'extent': request['extent'], 'cell_size': step, 'width': width, 'height': height,
            'transform': transform, 'data_type': 'Float64', 'nodata': NODATA, 'pixel_reference': 'centre'}, {
                'policy': 'inside_hull_only', 'valid_cells': verified, 'nodata_cells': width * height - verified}

"""Priority-Flood depression filling and bounded D8 drainage products."""

from collections import deque
from heapq import heapify, heappop, heappush
import json
from math import hypot, isfinite

import numpy as np
from osgeo import gdal, ogr
from qgis.core import Qgis, QgsCoordinateReferenceSystem


_MAX_CELLS = 262_144
_D8 = ((0, 1, 1), (1, 1, 2), (1, 0, 4), (1, -1, 8),
       (0, -1, 16), (-1, -1, 32), (-1, 0, 64), (-1, 1, 128))
_ELEVATION_NODATA = -1e30


def fill_depressions(elevation, valid):
    """Flood inward from the raster and NoData boundaries, retaining parents on flats."""
    rows, cols = elevation.shape
    neighbours = np.pad(valid, 1)
    interior = np.logical_and.reduce([neighbours[1 + dy:1 + dy + rows, 1 + dx:1 + dx + cols]
                                      for dy, dx, _ in _D8])
    edges = np.flatnonzero(valid & ~interior)
    filled = np.where(valid, elevation, np.nan).ravel()
    visited = (~valid).ravel()
    visited[edges] = True
    parents = np.full(filled.size, -1, dtype=np.int32)
    queue = [(float(filled[cell]), int(cell)) for cell in edges]
    heapify(queue)
    while queue:
        height, cell = heappop(queue)
        y, x = divmod(cell, cols)
        for dy, dx, _ in _D8:
            ny, nx = y + dy, x + dx
            if not (0 <= ny < rows and 0 <= nx < cols):
                continue
            neighbour = ny * cols + nx
            if not visited[neighbour]:
                visited[neighbour] = True
                filled[neighbour] = spill = max(height, float(filled[neighbour]))
                parents[neighbour] = cell
                heappush(queue, (spill, neighbour))
    return filled.reshape(elevation.shape), parents


def route(filled, valid, parents, pixel_width, pixel_height):
    """Use maximum downhill slope and the flood parents for equal-elevation drainage."""
    rows, cols = filled.shape
    padded = np.pad(filled, 1, constant_values=np.nan)
    cells = np.arange(filled.size, dtype=np.int32).reshape(filled.shape)
    best = np.zeros(filled.shape)
    receiver = parents.reshape(filled.shape)
    for dy, dx, _ in _D8:
        neighbours = padded[1 + dy:1 + dy + rows, 1 + dx:1 + dx + cols]
        slope = (filled - neighbours) / hypot(dx * pixel_width, dy * pixel_height)
        steeper = slope > best
        best[steeper] = slope[steeper]
        receiver[steeper] = cells[steeper] + dy * cols + dx
    y, x = np.divmod(cells, cols)
    ny, nx = np.divmod(receiver, cols)
    direction = np.where(valid, 0, 255).astype(np.uint8)
    for dy, dx, code in _D8:
        direction[(receiver >= 0) & (ny - y == dy) & (nx - x == dx)] = code
    return receiver.ravel(), direction


def drain(receiver, valid, require):
    """Count upstream cells and assign each valid cell to its receiving outlet."""
    valid = valid.ravel()
    connected = receiver >= 0
    incoming = np.bincount(receiver[connected], minlength=valid.size)
    pending = deque(np.flatnonzero(valid & (incoming == 0)).tolist())
    accumulation = valid.astype(np.uint32)
    order = []
    while pending:
        cell = pending.popleft()
        order.append(cell)
        downstream = int(receiver[cell])
        if downstream >= 0:
            accumulation[downstream] += accumulation[cell]
            incoming[downstream] -= 1
            if incoming[downstream] == 0:
                pending.append(downstream)
    outlets = np.flatnonzero(valid & ~connected)
    require(len(order) == valid.sum() and accumulation[outlets].sum() == len(order),
            'QC_FAILED', 'D8 routing does not drain each DEM cell exactly once')
    basins = np.zeros(valid.size, dtype=np.uint32)
    basins[outlets] = np.arange(1, len(outlets) + 1, dtype=np.uint32)
    for cell in reversed(order):
        downstream = receiver[cell]
        if downstream >= 0:
            basins[cell] = basins[downstream]
    return accumulation, basins, outlets


def write_raster(path, data, kind, nodata, srs, transform, unit='', vertical_datum=None):
    """Write the DEM grid using an explicit driver and a reserved NoData value."""
    rows, cols = data.shape
    with gdal.GetDriverByName('GTiff').Create(str(path), cols, rows, 1, kind, options=['COMPRESS=DEFLATE']) as dataset:
        dataset.SetGeoTransform(transform)
        dataset.SetSpatialRef(srs)
        if vertical_datum is not None:
            dataset.SetMetadataItem('VERTICAL_DATUM', vertical_datum)
        band = dataset.GetRasterBand(1)
        band.SetNoDataValue(nodata)
        if unit:
            band.SetUnitType(unit)
        band.WriteArray(data)


def centre(cell, cols, transform):
    row, col = divmod(int(cell), cols)
    return gdal.ApplyGeoTransform(transform, col + 0.5, row + 0.5)


def write_network(path, stream, receiver, accumulation, basins, srs, transform, cols, max_features, require):
    """Join stream edges into lines between heads, confluences and outlets."""
    links = stream & (receiver >= 0) & stream[np.maximum(receiver, 0)]
    incoming = np.bincount(receiver[links], minlength=links.size)
    heads = np.flatnonzero(links & (incoming != 1))
    require(len(heads) <= max_features, 'LIMIT_EXCEEDED', 'Raise the stream threshold to reduce the reach count')
    with gdal.GetDriverByName('GPKG').Create(str(path), 0, 0, 0, gdal.GDT_Unknown) as dataset:
        layer = dataset.CreateLayer('streams', srs, ogr.wkbLineString)
        for name in ('basin_id', 'upstream_cells', 'downstream_cells'):
            layer.CreateField(ogr.FieldDefn(name, ogr.OFTInteger))
        for head in heads:
            line = ogr.Geometry(ogr.wkbLineString)
            line.AddPoint_2D(*centre(head, cols, transform))
            cell = int(receiver[head])
            line.AddPoint_2D(*centre(cell, cols, transform))
            while links[cell] and incoming[cell] == 1:
                cell = int(receiver[cell])
                line.AddPoint_2D(*centre(cell, cols, transform))
            feature = ogr.Feature(layer.GetLayerDefn())
            feature.SetGeometry(line)
            feature.SetField('basin_id', int(basins[head]))
            feature.SetField('upstream_cells', int(accumulation[head]))
            feature.SetField('downstream_cells', int(accumulation[cell]))
            require(layer.CreateFeature(feature) == ogr.OGRERR_NONE, 'QC_FAILED', 'Could not write a stream reach')
    return len(heads)


def write_outlets(path, outlets, accumulation, srs, transform, cols, max_features, require):
    """Write one point and contributing-cell count per raster basin."""
    require(len(outlets) <= max_features, 'LIMIT_EXCEEDED', 'Outlet count exceeds the vector feature limit')
    with gdal.GetDriverByName('GPKG').Create(str(path), 0, 0, 0, gdal.GDT_Unknown) as dataset:
        layer = dataset.CreateLayer('outlets', srs, ogr.wkbPoint)
        for name in ('basin_id', 'contributing_cells'):
            layer.CreateField(ogr.FieldDefn(name, ogr.OFTInteger))
        for basin, cell in enumerate(outlets, 1):
            point = ogr.Geometry(ogr.wkbPoint)
            point.AddPoint_2D(*centre(cell, cols, transform))
            feature = ogr.Feature(layer.GetLayerDefn())
            feature.SetGeometry(point)
            feature.SetField('basin_id', basin)
            feature.SetField('contributing_cells', int(accumulation[cell]))
            require(layer.CreateFeature(feature) == ogr.OGRERR_NONE, 'QC_FAILED', 'Could not write a drainage outlet')


def execute(source, srs, version, paths, parameters, max_features, require):
    """Produce only the selected files for a bounded, projected single-band DEM."""
    qgis_crs = QgsCoordinateReferenceSystem.fromWkt(srs.ExportToWkt())
    require(Qgis.QGIS_VERSION == version, 'BACKEND_UNAVAILABLE', 'Hydrology requires the approved PyQGIS version')
    require(qgis_crs.isValid() and qgis_crs.mapUnits() == Qgis.DistanceUnit.Meters,
            'CRS_INVALID', 'Hydrology requires a valid projected CRS in metres')
    rows, cols = source.RasterYSize, source.RasterXSize
    require(rows * cols <= _MAX_CELLS, 'LIMIT_EXCEEDED', 'Hydrology accepts at most 262144 DEM cells')
    transform = source.GetGeoTransform()
    x, dx, _, y, _, dy = transform
    bounds = [x, y + rows * dy, x + cols * dx, y]
    area = dx * -dy
    require(all(map(isfinite, (*bounds, area * rows * cols))) and bounds[0] < bounds[2] and bounds[1] < bounds[3]
            and min(dx, -dy) >= 1e-6 and area > 0, 'CRS_INVALID', 'DEM resolution or bounds are outside the supported range')
    band = source.GetRasterBand(1)
    require(not gdal.DataTypeIsComplex(band.DataType), 'FORMAT_UNSUPPORTED', 'DEM elevations must be real numbers')
    elevations = band.ReadAsArray().astype(np.float64)
    valid = band.GetMaskBand().ReadAsArray() != 0
    scale, offset = band.GetScale(), band.GetOffset()
    require(scale is None or (isfinite(scale) and scale != 0), 'INVALID_DEM', 'DEM elevation scale must be finite and nonzero')
    require(offset is None or isfinite(offset), 'INVALID_DEM', 'DEM elevation offset must be finite')
    with np.errstate(over='ignore', invalid='ignore'):
        elevations[valid] = elevations[valid] * (1 if scale is None else scale) + (0 if offset is None else offset)
    require(valid.any() and np.all(np.abs(elevations[valid]) <= 1e7),
            'INVALID_DEM', 'DEM valid cells must contain finite elevations within the supported range')
    filled, parents = fill_depressions(elevations, valid)
    if 'filled_dem.tif' in paths:
        vertical_datum = source.GetMetadataItem('VERTICAL_DATUM')
        require(vertical_datum is None or (len(vertical_datum) <= 128 and vertical_datum.isprintable()),
                'INVALID_DEM', 'DEM vertical datum must be a short printable label')
        write_raster(paths['filled_dem.tif'], np.where(valid, filled, _ELEVATION_NODATA),
                     gdal.GDT_Float64, _ELEVATION_NODATA, srs, transform, band.GetUnitType(), vertical_datum)
        if len(paths) == 1:
            return
    receiver, directions = route(filled, valid, parents, dx, -dy)
    accumulation, basins, outlets = drain(receiver, valid, require)
    for name, data, kind, nodata in (
        ('flow_dir.tif', directions, gdal.GDT_Byte, 255),
        ('flow_acc.tif', accumulation, gdal.GDT_UInt32, 0),
        ('basins.tif', basins, gdal.GDT_UInt32, 0),
    ):
        if name in paths:
            write_raster(paths[name], data.reshape(rows, cols), kind, nodata, srs, transform)
    if 'outlets.gpkg' in paths:
        write_outlets(paths['outlets.gpkg'], outlets, accumulation, srs, transform, cols, max_features, require)
    if 'streams.gpkg' in paths:
        threshold = int(parameters['STREAM_THRESHOLD'])
        stream = accumulation >= threshold
        count = write_network(paths['streams.gpkg'], stream, receiver, accumulation, basins, srs, transform,
                              cols, max_features, require)
        if 'hydro_summary.json' in paths:
            cells = int(valid.sum())
            summary = dict(valid_cell_count=cells, stream_cell_count=int(stream.sum()), stream_count=count,
                           basin_count=len(outlets), max_accumulation_cells=int(accumulation.max()),
                           stream_threshold_cells=threshold, cell_area_m2=area, drainage_area_m2=area * cells,
                           crs=srs.ExportToWkt(), bounds=bounds)
            paths['hydro_summary.json'].write_text(json.dumps(summary, allow_nan=False) + '\n', encoding='utf-8')

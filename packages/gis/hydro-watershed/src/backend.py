"""Extract a D8 watershed from an authenticated hydro-flow bundle."""

from contextlib import ExitStack
import hashlib
import json
import math
import os
from pathlib import Path
import re
import resource
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from files import Refusal, Snapshot, exists, require, workspace
from publication import publish_bundle
from runtime import deny_network

TOOL = 'hydro.watershed'
PLUGIN = 'gis-hydro-watershed'
CODES = (64, 128, 1, 2, 4, 8, 16, 32)
OFFSETS = ((-1, 0), (-1, 1), (0, 1), (1, 1), (1, 0), (1, -1), (0, -1), (-1, -1))
ENCODING = dict(zip(('N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'), CODES))


def require_finite(value, code, message):
    require(isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value), code, message)


def safe_path(value, suffix):
    require(isinstance(value, str) and 0 < len(value) <= 1024 and value.lower().endswith(suffix), 'PATH', 'Use a workspace-relative path with the expected suffix')
    require(not value.startswith('/') and not value.startswith('//') and '\\' not in value and ':' not in value and '\x00' not in value,
            'PATH', 'Use a workspace-relative path')
    parts = value.split('/')
    require(all(part not in ('', '.', '..') and len(os.fsencode(part)) <= 255 for part in parts), 'PATH', 'Path components are invalid')
    return value


def output_name(value):
    require(isinstance(value, str) and re.fullmatch(r'[A-Za-z][A-Za-z0-9_-]{0,80}', value), 'PATH', 'Use a new ASCII output directory name directly in the workspace')
    return value


def local_tiff(path):
    from osgeo import gdal
    data = gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=['GTiff'], sibling_files=[])
    require(data is not None and data.GetDriver().ShortName == 'GTiff' and data.GetFileList() == [str(path)], 'DRIVER', 'Expected a self-contained local GeoTIFF')
    return data


def read_text_snapshot(root, path, destination, limit):
    return Snapshot(root, path, destination, limit)


def flow_members(version):
    require(version in ('1.0.0', '1.1.0'), 'INPUT_INVALID', 'Unknown flow producer version')
    members = {'direction': 'direction.tif', 'accumulation': 'accumulation.tif', 'boundaryFlags': 'boundary-flags.tif'}
    if version == '1.1.0':
        members.update(filled='filled.tif', conditioned='conditioned.tif')
    return members


def read_manifest(path, max_cells):
    try:
        value = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        raise Refusal('INPUT_INVALID', 'The flow bundle manifest is not valid JSON') from error
    require(isinstance(value, dict), 'INPUT_INVALID', 'The flow bundle manifest must be an object')
    require(value.get('schema_id') == 'hydro-flow-bundle' and type(value.get('schema_version')) is int and value['schema_version'] == 1
            and value.get('producer') == 'gis-hydro-terrainflow', 'INPUT_INVALID', 'Expected hydro-flow-bundle/1 from gis-hydro-terrainflow')
    members = flow_members(value.get('pluginVersion'))
    backend = value.get('backend')
    require(isinstance(backend, dict) and backend.get('name') == 'PySheds' and backend.get('pyshedsVersion') == '0.5'
            and backend.get('numpyVersion') == '2.3.5' and backend.get('executionMode') == 'python'
            and (backend.get('jit') is False or ('jit' not in backend and value['pluginVersion'] == '1.0.0')),
            'BACKEND_VERSION', 'Unsupported flow backend or execution mode')
    require(value.get('outlet_code') == 0 and value.get('boundary_flags_nodata') == 255,
            'UNSUPPORTED_DIRECTION', 'Unexpected terminal or boundary code')
    require(value.get('routing') == 'd8' and value.get('includes_self') is True and value.get('accumulation_unit') == 'cells', 'UNSUPPORTED_DIRECTION', 'The flow bundle does not use the supported D8 accumulation contract')
    require(value.get('direction_encoding') == ENCODING and value.get('direction_nodata') == 255 and value.get('accumulation_nodata') == 0, 'UNSUPPORTED_DIRECTION', 'The flow bundle direction encoding or NoData contract differs')
    grid = value.get('grid')
    require(isinstance(grid, dict) and isinstance(grid.get('crs'), str) and re.fullmatch(r'EPSG:[1-9][0-9]*', grid['crs']), 'GRID_MISMATCH', 'The flow bundle lacks a projected EPSG grid')
    require(isinstance(grid.get('width'), int) and isinstance(grid.get('height'), int) and grid['width'] >= 3 and grid['height'] >= 3, 'GRID_MISMATCH', 'The flow bundle grid dimensions are invalid')
    require(grid['width'] * grid['height'] <= min(max_cells, 262_144), 'RESOURCE_LIMIT', 'Flow grid exceeds maxCells')
    transform = grid.get('geotransform')
    require(isinstance(transform, list) and len(transform) == 6 and all(type(v) in (int, float) and math.isfinite(v) for v in transform), 'GRID_MISMATCH', 'The flow bundle geotransform is invalid')
    require(transform[1] > 0 and transform[5] == -transform[1] and transform[2] == transform[4] == 0, 'GRID_MISMATCH', 'The flow bundle must be north-up with square pixels')
    require(grid.get('horizontalUnit') == 'metre', 'GRID_MISMATCH', 'The flow bundle must use metre horizontal units')
    artifacts = value.get('artifacts')
    require(isinstance(artifacts, dict) and artifacts.keys() == members.keys(), 'INPUT_INVALID', 'The flow bundle artifact list is missing')
    for role, name in members.items():
        entry = artifacts.get(role)
        require(isinstance(entry, dict) and entry.get('path') == name and isinstance(entry.get('sha256'), str)
                and re.fullmatch(r'[a-f0-9]{64}', entry['sha256']) and isinstance(entry.get('sizeBytes'), int) and entry['sizeBytes'] > 0, 'INPUT_INVALID', f'Flow bundle member {role} is invalid')
    return value


def hash_file(path):
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def open_flow(temp, manifest, member_paths, max_cells):
    from osgeo import gdal, osr
    import numpy as np
    direction_path, accumulation_path, flags_path = member_paths[:3]
    direction_data = local_tiff(direction_path)
    accumulation_data = local_tiff(accumulation_path)
    flags_data = local_tiff(flags_path)
    width, height = direction_data.RasterXSize, direction_data.RasterYSize
    require((width, height) == (manifest['grid']['width'], manifest['grid']['height']) and width * height <= max_cells, 'GRID_MISMATCH', 'Flow members do not match the manifest grid')
    for data in (accumulation_data, flags_data):
        require((data.RasterXSize, data.RasterYSize, data.RasterCount) == (width, height, 1), 'GRID_MISMATCH', 'Flow members have different dimensions')
        require(data.GetGeoTransform() == direction_data.GetGeoTransform(), 'GRID_MISMATCH', 'Flow members have different geotransforms')
        require(data.GetSpatialRef() is not None and direction_data.GetSpatialRef() is not None and data.GetSpatialRef().IsSame(direction_data.GetSpatialRef()), 'GRID_MISMATCH', 'Flow members have different CRS')
    require(direction_data.RasterCount == accumulation_data.RasterCount == flags_data.RasterCount == 1, 'GRID_MISMATCH', 'Flow members must have one band')
    require(gdal.GetDataTypeName(direction_data.GetRasterBand(1).DataType) == 'Byte' and gdal.GetDataTypeName(accumulation_data.GetRasterBand(1).DataType) == 'UInt32', 'INPUT_INVALID', 'Flow members use unsupported data types')
    require(gdal.GetDataTypeName(flags_data.GetRasterBand(1).DataType) == 'Byte', 'INPUT_INVALID', 'Boundary flags use an unsupported data type')
    transform = direction_data.GetGeoTransform()
    require(list(transform) == manifest['grid']['geotransform'], 'GRID_MISMATCH', 'Grid differs from the flow manifest')
    for dataset, nodata in ((direction_data, 255), (accumulation_data, 0), (flags_data, 255)):
        require(dataset.GetRasterBand(1).GetNoDataValue() == nodata, 'INPUT_INVALID', 'Unexpected flow NoData')
    srs = direction_data.GetSpatialRef()
    expected = osr.SpatialReference(); expected.ImportFromEPSG(int(manifest['grid']['crs'].split(':')[1])); expected.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    srs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    require(srs.IsSame(expected), 'GRID_MISMATCH', 'Flow member CRS differs from the manifest EPSG')
    require(srs.IsProjected() and srs.GetLinearUnits() == 1 and srs.GetAxesCount() == 2,
            'GRID_MISMATCH', 'Expected a projected metre grid')
    direction = np.asarray(direction_data.GetRasterBand(1).ReadAsArray())
    accumulation = np.asarray(accumulation_data.GetRasterBand(1).ReadAsArray())
    flags = np.asarray(flags_data.GetRasterBand(1).ReadAsArray())
    valid = direction != 255
    require(np.all(np.isin(direction[valid], (0, *CODES))) and np.all(direction[~valid] == 255), 'UNSUPPORTED_DIRECTION', 'Direction raster contains an unsupported code')
    require(np.all(accumulation[~valid] == 0) and np.all(accumulation[valid] >= 1), 'INPUT_INVALID', 'Accumulation raster violates the count contract')
    require(np.all(flags[~valid] == 255) and np.all(np.isin(flags[valid], (0, 1, 2, 3))), 'INPUT_INVALID', 'Boundary flags violate the contract')
    for dataset in (direction_data, accumulation_data, flags_data):
        require(np.array_equal(dataset.GetRasterBand(1).GetMaskBand().ReadAsArray() != 0, valid),
                'INPUT_INVALID', 'Flow masks disagree')
    for path in member_paths[3:]:
        with local_tiff(path) as data:
            require((data.RasterXSize, data.RasterYSize, data.RasterCount) == (width, height, 1)
                    and data.GetGeoTransform() == transform and data.GetSpatialRef() is not None
                    and data.GetSpatialRef().IsSame(srs), 'GRID_MISMATCH', 'Conditioning grid mismatch')
            band = data.GetRasterBand(1)
            require(band.DataType == gdal.GDT_Float64 and np.array_equal(np.isfinite(band.ReadAsArray()), valid),
                    'INPUT_INVALID', 'Conditioning mask mismatch')
    verify_graph(direction, accumulation, flags, valid)
    return direction, accumulation, flags, valid, transform, srs


def verify_graph(direction, accumulation, flags, valid):
    import numpy as np

    height, width = valid.shape
    terminals = direction == 0
    exposed = valid & ~np.lib.stride_tricks.sliding_window_view(np.pad(valid, 1), (3, 3)).all(axis=(-2, -1))
    require(not np.any(terminals & ~exposed) and np.array_equal(flags[valid] & 1, terminals[valid]),
            'INPUT_INVALID', 'Unexpected flow terminal')
    counts = valid.astype('uint64')
    truncated = exposed.copy()
    for code, (dy, dx) in zip(CODES, OFFSETS):
        y, x = np.where(direction == code)
        target_y, target_x = y + dy, x + dx
        inside = (target_y >= 0) & (target_y < height) & (target_x >= 0) & (target_x < width)
        require(np.all(inside), 'INPUT_INVALID', 'A flow direction points outside the grid')
        require(np.all(valid[target_y, target_x]), 'INPUT_INVALID', 'A flow direction enters NoData')
        np.add.at(counts, (target_y, target_x), accumulation[y, x])
        np.logical_or.at(truncated, (target_y, target_x), (flags[y, x] & 2) != 0)
    # Positive self-contributions make the recurrence impossible on any cycle.
    require(np.array_equal(counts, accumulation) and accumulation[terminals].sum() == valid.sum(),
            'INPUT_INVALID', 'D8 accumulation is inconsistent')
    require(np.array_equal(truncated[valid], (flags[valid] & 2) != 0), 'INPUT_INVALID', 'Boundary propagation mismatch')


def snap_outlet(outlet, max_distance, direction, valid, transform, crs):
    import numpy as np
    from osgeo import osr
    require(isinstance(outlet, dict) and set(outlet) == {'x', 'y', 'crs'}, 'OUTLET_INVALID', 'Outlet requires x, y and crs')
    x, y = outlet['x'], outlet['y']
    require_finite(x, 'OUTLET_INVALID', 'Outlet x must be finite')
    require_finite(y, 'OUTLET_INVALID', 'Outlet y must be finite')
    require(isinstance(outlet['crs'], str) and re.fullmatch(r'EPSG:[1-9][0-9]*', outlet['crs']), 'OUTLET_INVALID', 'Outlet CRS must be an EPSG code')
    require_finite(max_distance, 'OUTLET_INVALID', 'snap_max_distance_m must be finite')
    require(max_distance >= 0, 'OUTLET_INVALID', 'snap_max_distance_m must be non-negative')
    requested = osr.SpatialReference(); requested.ImportFromEPSG(int(outlet['crs'].split(':')[1])); requested.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    actual = crs.Clone(); actual.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    require(requested.IsSame(actual), 'GRID_MISMATCH', 'Outlet CRS differs from the flow bundle CRS')
    rows, cols = valid.shape
    x0, px, _, y0, _, py = transform
    left, right = x0, x0 + cols * px
    bottom, top = y0 + rows * py, y0
    require(left <= x <= right and bottom <= y <= top, 'OUTLET_INVALID', 'Outlet coordinate is outside the flow grid')
    col = min(cols - 1, max(0, int(math.floor((x - x0) / px))))
    row = min(rows - 1, max(0, int(math.floor((y0 - y) / px))))
    require(valid[row, col], 'OUTLET_INVALID', 'Outlet coordinate falls in NoData')
    yy, xx = np.where(valid)
    cx = x0 + (xx + 0.5) * px
    cy = y0 + (yy + 0.5) * py
    distances = np.hypot(cx - x, cy - y)
    best = float(distances.min())
    require(best <= max_distance + 1e-12, 'SNAP_NOT_FOUND', 'No valid pixel centre is within snap_max_distance_m')
    candidates = np.flatnonzero(np.isclose(distances, best, rtol=0, atol=1e-12))
    chosen = min(candidates.tolist(), key=lambda idx: (int(yy[idx]), int(xx[idx])))
    r, c = int(yy[chosen]), int(xx[chosen])
    return {'requestedX': float(x), 'requestedY': float(y), 'snappedX': float(cx[chosen]), 'snappedY': float(cy[chosen]), 'row': r, 'column': c, 'distanceM': best, 'maxDistanceM': float(max_distance)}


def catchment(direction, valid, row, col):
    import numpy as np
    rows, cols = valid.shape
    # Traverse incoming neighbours on demand without allocating lists per cell.
    queue = np.empty(direction.size, dtype=np.int32)
    queue[0] = row * cols + col
    head, tail = 0, 1
    basin = np.zeros_like(valid, dtype=bool)
    basin[row, col] = True
    while head < tail:
        y, x = divmod(int(queue[head]), cols)
        head += 1
        for code, (dy, dx) in zip(CODES, OFFSETS):
            sy, sx = y - dy, x - dx
            if 0 <= sy < rows and 0 <= sx < cols and direction[sy, sx] == code and not basin[sy, sx]:
                basin[sy, sx] = True
                queue[tail] = sy * cols + sx
                tail += 1
    require(np.all(basin <= valid), 'QC_FAILED', 'Catchment includes an invalid cell')
    return basin


def centre(transform, row, col):
    return transform[0] + (col + 0.5) * transform[1], transform[3] + (row + 0.5) * transform[5]


def create_geopackage(path, basin, direction, valid, snapped, transform, srs, area_m2, max_features):
    from osgeo import ogr, gdal
    rows, cols = basin.shape
    driver = ogr.GetDriverByName('GPKG')
    require(driver is not None, 'BACKEND_UNAVAILABLE', 'GDAL GeoPackage driver is unavailable')
    data = driver.CreateDataSource(str(path))
    require(data is not None, 'BACKEND_FAILED', 'Could not create the GeoPackage')
    try:
        layer = data.CreateLayer('basin', srs, ogr.wkbMultiPolygon)
        require(layer is not None, 'BACKEND_FAILED', 'Could not create the basin layer')
        for name, field_type in (('basin_id', ogr.OFTInteger), ('cell_count', ogr.OFTInteger64), ('area_m2', ogr.OFTReal)):
            layer.CreateField(ogr.FieldDefn(name, field_type))
        memory = gdal.GetDriverByName('MEM').Create('', cols, rows, 1, gdal.GDT_Byte)
        memory.SetGeoTransform(transform); memory.SetSpatialRef(srs)
        memory.GetRasterBand(1).WriteArray(basin.astype('uint8'))
        mem_vector = ogr.GetDriverByName('MEM').CreateDataSource('basin-polygonize')
        polygon_layer = mem_vector.CreateLayer('parts', srs, ogr.wkbPolygon)
        polygon_layer.CreateField(ogr.FieldDefn('value', ogr.OFTInteger))
        require(gdal.Polygonize(memory.GetRasterBand(1), None, polygon_layer, 0, [], callback=None) == 0, 'QC_FAILED', 'Could not polygonize the basin mask')
        multi = ogr.Geometry(ogr.wkbMultiPolygon)
        for feature in polygon_layer:
            if feature.GetFieldAsInteger('value') == 1:
                multi.AddGeometry(feature.GetGeometryRef().Clone())
        require(not multi.IsEmpty(), 'QC_FAILED', 'The selected outlet produced no basin polygon')
        feature = ogr.Feature(layer.GetLayerDefn()); feature.SetField('basin_id', 1); feature.SetField('cell_count', int(basin.sum())); feature.SetField('area_m2', float(multi.GetArea())); feature.SetGeometry(multi); require(layer.CreateFeature(feature) == 0, 'BACKEND_FAILED', 'Could not write the basin polygon')
        feature = None
        polygon_area = float(multi.GetArea())
        mem_vector = None; memory = None

        outlets = data.CreateLayer('outlet', srs, ogr.wkbPoint)
        require(outlets is not None, 'BACKEND_FAILED', 'Could not create the outlet layer')
        for name, field_type in (('requested_x', ogr.OFTReal), ('requested_y', ogr.OFTReal), ('snapped_x', ogr.OFTReal), ('snapped_y', ogr.OFTReal), ('row', ogr.OFTInteger), ('column', ogr.OFTInteger), ('snap_m', ogr.OFTReal), ('max_snap_m', ogr.OFTReal)):
            outlets.CreateField(ogr.FieldDefn(name, field_type))
        feature = ogr.Feature(outlets.GetLayerDefn())
        for field, key in (('requested_x', 'requestedX'), ('requested_y', 'requestedY'), ('snapped_x', 'snappedX'), ('snapped_y', 'snappedY'), ('row', 'row'), ('column', 'column'), ('snap_m', 'distanceM'), ('max_snap_m', 'maxDistanceM')): feature.SetField(field, snapped[key])
        point = ogr.Geometry(ogr.wkbPoint); point.AddPoint_2D(snapped['snappedX'], snapped['snappedY']); feature.SetGeometry(point); require(outlets.CreateFeature(feature) == 0, 'BACKEND_FAILED', 'Could not write the outlet point'); feature = None

        network = data.CreateLayer('network', srs, ogr.wkbLineString)
        require(network is not None, 'BACKEND_FAILED', 'Could not create the network layer')
        network.CreateField(ogr.FieldDefn('segment_id', ogr.OFTString)); downstream_field = ogr.FieldDefn('downstream_id', ogr.OFTString); downstream_field.SetNullable(True); network.CreateField(downstream_field); network.CreateField(ogr.FieldDefn('direction', ogr.OFTInteger)); network.CreateField(ogr.FieldDefn('row', ogr.OFTInteger)); network.CreateField(ogr.FieldDefn('column', ogr.OFTInteger))
        require(data.StartTransaction() == 0, 'BACKEND_FAILED', 'Could not start network transaction')
        edges = 0
        import numpy as np
        for y, x in zip(*np.where(basin)):
            code = int(direction[y, x])
            if code == 0:
                continue
            dy, dx = OFFSETS[CODES.index(code)]; ty, tx = int(y + dy), int(x + dx)
            if not (0 <= ty < rows and 0 <= tx < cols and basin[ty, tx]):
                continue
            sid, did = f'r{int(y)}c{int(x)}', f'r{ty}c{tx}'
            feature = ogr.Feature(network.GetLayerDefn())
            feature.SetField('segment_id', sid)
            if (ty, tx) != (snapped['row'], snapped['column']):
                feature.SetField('downstream_id', did)
            feature.SetField('direction', code)
            feature.SetField('row', int(y))
            feature.SetField('column', int(x))
            line = ogr.Geometry(ogr.wkbLineString); sx, sy = centre(transform, int(y), int(x)); ex, ey = centre(transform, ty, tx); line.AddPoint_2D(sx, sy); line.AddPoint_2D(ex, ey); feature.SetGeometry(line); require(network.CreateFeature(feature) == 0, 'BACKEND_FAILED', 'Could not write the network edge'); feature = None; edges += 1
            require(edges <= max_features, 'RESOURCE_LIMIT', 'The network feature limit was exceeded')
        require(data.CommitTransaction() == 0, 'BACKEND_FAILED', 'Could not commit network')
        data.FlushCache()
        return polygon_area, edges
    finally:
        data = None


def write_tiff(path, pixels, transform, srs):
    from osgeo import gdal
    import numpy as np
    rows, cols = pixels.shape
    data = gdal.GetDriverByName('GTiff').Create(str(path), cols, rows, 1, gdal.GDT_Byte, options=['TILED=YES', 'COMPRESS=DEFLATE'])
    require(data is not None, 'BACKEND_FAILED', 'Could not create the basin mask')
    data.SetGeoTransform(transform); data.SetSpatialRef(srs)
    band = data.GetRasterBand(1); band.SetNoDataValue(255); band.WriteArray(pixels.astype('uint8')); band.FlushCache(); data.FlushCache(); data = None
    with local_tiff(path) as check:
        require(check.GetGeoTransform() == transform and check.GetSpatialRef().IsSame(srs) and check.GetRasterBand(1).GetNoDataValue() == 255 and np.array_equal(check.GetRasterBand(1).ReadAsArray(), pixels), 'QC_FAILED', 'Basin mask readback changed')


def entry(path, exposed, media_type, remaining):
    size = path.stat().st_size; require(0 < size <= remaining, 'OUTPUT_LIMIT', 'The watershed bundle exceeds maxOutputBytes')
    digest = hash_file(path)
    return {'path': exposed, 'sha256': digest, 'sizeBytes': size, 'mediaType': media_type}


def execute(job, temp, versions):
    import numpy as np
    args, limits = job['args'], job['limits']
    require(job['tool'] == TOOL and isinstance(args, dict) and set(args) == {'flow_bundle', 'outlet', 'snap_max_distance_m', 'output_dir'}, 'INPUT_INVALID', 'Unexpected watershed parameters')
    flow_bundle = safe_path(args['flow_bundle'], 'manifest.json'); output = output_name(args['output_dir'])
    with ExitStack() as stack:
        root = workspace(job['root'], job['trustedRoots'], stack)
        require(not exists(root, output), 'OUTPUT_EXISTS', 'Choose a new output directory')
        manifest_snapshot = Snapshot(root, flow_bundle, temp / 'flow-manifest.json', min(65536, limits['maxFileBytes']))
        manifest = read_manifest(manifest_snapshot.destination, limits['maxCells'])
        bundle_dir = str(Path(flow_bundle).parent)
        member_paths = []
        sources = [manifest_snapshot]
        for role, name in flow_members(manifest['pluginVersion']).items():
            member = f'{bundle_dir}/{name}'
            snap = Snapshot(root, member, temp / name, limits['maxFileBytes'])
            expected = manifest['artifacts'][role]
            require(snap.receipt['sha256'] == expected['sha256'] and snap.receipt['sizeBytes'] == expected['sizeBytes'], 'INPUT_CHANGED', f'Flow bundle {role} hash does not match its manifest')
            sources.append(snap)
            member_paths.append(snap.destination)
        direction, accumulation, flags, valid, transform, srs = open_flow(temp, manifest, member_paths, limits['maxCells'])
        snapped = snap_outlet(args['outlet'], args['snap_max_distance_m'], direction, valid, transform, srs)
        basin = catchment(direction, valid, snapped['row'], snapped['column'])
        pixel_area = abs(float(transform[1] * transform[5])); basin_cells = int(basin.sum()); area_m2 = basin_cells * pixel_area
        require(basin_cells == accumulation[snapped['row'], snapped['column']], 'QC_FAILED', 'Outlet count differs from basin')
        mask = np.where(valid, basin.astype('uint8'), 255).astype('uint8')
        write_tiff(temp / 'basin-mask.tif', mask, transform, srs)
        polygon_area, network_edges = create_geopackage(temp / 'watershed.gpkg', basin, direction, valid, snapped, transform, srs, area_m2, limits['maxCells'])
        require(network_edges == basin_cells - 1, 'QC_FAILED', 'Incomplete basin network')
        require(math.isfinite(polygon_area) and abs(polygon_area - area_m2) <= max(1e-6, area_m2 * 1e-6), 'QC_FAILED', 'Basin polygon area disagrees with the raster cell area')
        boundary_truncated = bool(np.any((flags[basin] & 2) != 0))
        qc = {'status': 'PASSED', 'readbackPassed': True, 'gridUnchanged': True, 'directionEncodingChecked': True, 'basinCells': basin_cells, 'boundaryTruncated': boundary_truncated, 'networkEdges': network_edges}
        qc_path = temp / 'qc.json'; qc_path.write_text(json.dumps(qc, ensure_ascii=True, allow_nan=False, indent=2) + '\n', encoding='utf-8')
        readback = json.loads(qc_path.read_text(encoding='utf-8'))
        require(readback == qc, 'QC_FAILED', 'Basin quality report changed during readback')
        qc = readback
        source_record = {'schema_id': 'hydro-watershed-provenance', 'schema_version': 1, 'producer': PLUGIN, 'pluginVersion': '1.1.0', 'sourceBundle': manifest_snapshot.receipt, 'sourceManifest': manifest, 'outlet': snapped, 'grid': manifest['grid'], 'networkThresholdCells': 1, 'warnings': ['BOUNDARY_TRUNCATED'] if boundary_truncated else [], 'method': 'D8_REVERSE_TRAVERSAL', 'backend': versions}
        source_path = temp / 'provenance.json'; source_path.write_text(json.dumps(source_record, ensure_ascii=True, allow_nan=False, indent=2) + '\n', encoding='utf-8')
        artifacts = {}
        remaining = limits['maxOutputBytes']
        for role, name, media in (('basinMask', 'basin-mask.tif', 'image/tiff'), ('geopackage', 'watershed.gpkg', 'application/geopackage+sqlite3'), ('qc', 'qc.json', 'application/json'), ('provenance', 'provenance.json', 'application/json')):
            artifacts[role] = entry(temp / name, f'{output}/{name}', media, remaining); remaining -= artifacts[role]['sizeBytes']
        publication = {'schema_id': 'hydro-watershed-bundle', 'schema_version': 1, 'producer': PLUGIN, 'pluginVersion': '1.1.0', 'source': manifest_snapshot.receipt, 'artifacts': {role: {key: value for key, value in item.items() if key != 'path'} | {'path': Path(item['path']).name} for role, item in artifacts.items()}, 'grid': manifest['grid'], 'outlet': snapped, 'area': {'basinCells': basin_cells, 'pixelAreaM2': pixel_area, 'areaM2': area_m2, 'polygonAreaM2': polygon_area}, 'networkThresholdCells': 1, 'qc': qc}
        manifest_path = temp / 'manifest.json'; manifest_path.write_text(json.dumps(publication, ensure_ascii=True, allow_nan=False, indent=2) + '\n', encoding='utf-8')
        manifest_entry = entry(manifest_path, f'{output}/manifest.json', 'application/json', remaining)
        publish_bundle(job, root, output, temp, sources, [artifacts['basinMask'], artifacts['geopackage'], artifacts['qc'], artifacts['provenance'], manifest_entry])
        return {'success': True, 'tool': TOOL, **job['context'], 'plugin': PLUGIN, 'pluginVersion': '1.1.0', 'source': manifest_snapshot.receipt, 'output': manifest_entry, 'artifacts': artifacts, 'snappedOutlet': snapped, 'area': publication['area'], 'qc': qc, 'execution': {'state': 'completed'}}


def run(job):
    limits = job['limits']
    try:
        deny_network(); from osgeo import gdal, osr, ogr; import numpy as np
    except (ImportError, RuntimeError, OSError) as error:
        raise Refusal('BACKEND_UNAVAILABLE', 'Configure Linux Python with GDAL, NumPy and libseccomp') from error
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = limits['memoryBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
    resource.setrlimit(resource.RLIMIT_FSIZE, (max(limits['maxOutputBytes'], limits['maxFileBytes']),) * 2)
    gdal_version = gdal.VersionInfo('RELEASE_NAME')
    require(job['pyshedsVersion'] == '0.5' and np.__version__ == '2.3.5' and gdal_version == job['gdalVersion'], 'BACKEND_VERSION', 'Installed NumPy or GDAL version differs from deployment')
    gdal.UseExceptions(); osr.UseExceptions()
    for key, value in {'GDAL_DISABLE_READDIR_ON_OPEN': 'EMPTY_DIR', 'GDAL_PAM_ENABLED': 'NO', 'GDAL_NUM_THREADS': '1', 'GEOREF_SOURCES': 'INTERNAL', 'GTIFF_SRS_SOURCE': 'GEOKEYS', 'PROJ_NETWORK': 'OFF'}.items(): gdal.SetConfigOption(key, value)
    gdal.SetCacheMax(min(16, int(os.getenv('GDAL_CACHEMAX', '16'))) << 20)
    return execute(job, Path.cwd(), {'name': 'GDAL/D8 bundle contract', 'pyshedsVersion': job['pyshedsVersion'], 'gdalVersion': gdal_version, 'numpyVersion': np.__version__, 'executionMode': 'python'})


def main():
    try:
        require(len(sys.argv) == 3 and sys.argv[1] == '--job', 'CONTRACT', 'Expected a private host job')
        with open(sys.argv[2], 'rb') as file: data = file.read(65537)
        require(len(data) <= 65536, 'CONTRACT', 'Host job exceeded its byte limit')
        result = run(json.loads(data))
    except Refusal as error: result = {'success': False, 'code': error.code, 'message': str(error)}
    except (MemoryError, OverflowError): result = {'success': False, 'code': 'RESOURCE_LIMIT', 'message': 'Watershed worker resource limit exceeded'}
    except FileNotFoundError: result = {'success': False, 'code': 'NOT_FOUND', 'message': 'An input or an authorized directory is missing'}
    except (RuntimeError, ValueError, OSError): result = {'success': False, 'code': 'BACKEND_FAILED', 'message': 'GDAL failed to produce a complete watershed bundle'}
    print(json.dumps(result, ensure_ascii=True, allow_nan=False, separators=(',', ':')))


if __name__ == '__main__': main()

"""Managed GDAL terrain surface measurements with strict local-file contracts."""
from contextlib import ExitStack
import hashlib, json, math, os, resource, sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from files import Refusal, Snapshot, exists, no_sidecars, parent, publish, require, workspace
from runtime import deny_network

TOOL = 'terrain.surface_model'; PLUGIN = 'gis-terrain-surface-model'; VERSION = '1.0.0'; NODATA = -9999.0
OPS = {'interpolate', 'volume_to_plane', 'profile', 'compare_surfaces'}


def finite(value, name, minimum=None):
    require(type(value) in (int, float) and math.isfinite(value), 'INPUT', f'{name} must be finite')
    if minimum is not None: require(value > minimum if name in ('resolution_m','interval_m') else value >= minimum, 'INPUT', f'{name} is out of range')
    return float(value)


def relpath(value, suffixes, output=False):
    require(isinstance(value, str) and 0 < len(value) <= 1024 and all(ord(c) >= 32 and c not in '\\:|\x7f' for c in value), 'PATH', 'Use a workspace-relative local path')
    parts = value.split('/')
    require(all(p not in ('', '.', '..') and len(os.fsencode(p)) <= 255 for p in parts), 'PATH', 'Path traversal and empty components are not allowed')
    require(value.lower().endswith(tuple(suffixes)), 'PATH', 'Unexpected file extension')
    if output: require(all(__import__('re').fullmatch(r'[A-Za-z0-9_-][A-Za-z0-9_.-]*', p) for p in parts), 'PATH', 'Output path must be ASCII and managed')
    return value


def tiff(path):
    from osgeo import gdal
    ds = gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=['GTiff'], sibling_files=[])
    require(ds is not None and ds.GetDriver().ShortName == 'GTiff' and ds.GetFileList() == [str(path)], 'DRIVER', 'Expected one self-contained local GeoTIFF')
    return ds


def grid(ds, max_cells):
    from osgeo import osr
    width, height = ds.RasterXSize, ds.RasterYSize
    require(ds.RasterCount == 1 and width >= 3 and height >= 3, 'GRID', 'A single band with at least three rows and columns is required')
    require(width * height <= max_cells, 'RESOURCE_LIMIT', 'Raster exceeds maxCells')
    gt = ds.GetGeoTransform(can_return_null=True)
    require(gt is not None and all(math.isfinite(v) for v in gt) and gt[1] > 0 and gt[5] == -gt[1] and gt[2] == 0 and gt[4] == 0, 'GRID', 'Use a north-up square-pixel grid')
    srs = ds.GetSpatialRef(); code = srs.GetAuthorityCode(None) if srs is not None else None
    require(srs is not None and srs.IsProjected() and not srs.IsCompound() and srs.GetAxesCount() == 2 and abs(srs.GetLinearUnits() - 1) < 1e-12 and srs.GetAuthorityName(None) == 'EPSG' and code, 'CRS', 'Use a projected metre CRS with an EPSG code')
    canonical = osr.SpatialReference(); require(canonical.ImportFromEPSG(int(code)) == 0, 'CRS', 'Could not resolve EPSG')
    canonical.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER); srs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    require(srs.IsSame(canonical), 'CRS', 'Raster CRS differs from its EPSG definition')
    band = ds.GetRasterBand(1); unit = (band.GetUnitType() or '').strip().lower()
    require(band.GetScale() in (None, 1) and band.GetOffset() in (None, 0) and unit in ('', 'm', 'meter', 'meters', 'metre', 'metres'), 'UNITS', 'Raster elevation units must be metres')
    return width, height, tuple(float(v) for v in gt), srs, f'EPSG:{code}'


def read_values(ds):
    from osgeo import gdal
    import numpy as np
    band = ds.GetRasterBand(1); values = band.ReadAsArray(buf_type=gdal.GDT_Float64); valid = np.isfinite(values)
    nd = band.GetNoDataValue()
    if nd is not None and math.isfinite(nd): valid &= values != nd
    if band.GetMaskFlags() != gdal.GMF_ALL_VALID: valid &= band.GetMaskBand().ReadAsArray() != 0
    require(bool(valid.any()), 'NODATA_DOMAIN_EMPTY', 'Raster has no valid cells')
    return values, valid


def point_to_pixel(gt, x, y): return (x - gt[0]) / gt[1], (y - gt[3]) / gt[5]


def sample_nearest(values, valid, gt, x, y):
    col, row = point_to_pixel(gt, x, y); ix, iy = int(math.floor(col)), int(math.floor(row))
    if ix < 0 or iy < 0 or iy >= values.shape[0] or ix >= values.shape[1] or not valid[iy, ix]: return None
    return float(values[iy, ix])


def parse_geojson(path, kind):
    try: data = json.loads(Path(path).read_text(encoding='utf-8') )
    except Exception as e: raise Refusal('INPUT_UNREADABLE', f'Could not read GeoJSON: {type(e).__name__}')
    features = data.get('features') if isinstance(data, dict) and data.get('type') == 'FeatureCollection' else None
    require(isinstance(features, list) and features, 'INPUT', 'GeoJSON FeatureCollection is required')
    if kind == 'line':
        lines = []
        for f in features:
            g = f.get('geometry', {})
            require(g.get('type') == 'LineString' and isinstance(g.get('coordinates'), list) and len(g['coordinates']) >= 2, 'INPUT', 'profile_line requires LineString features')
            lines.append([(finite(c[0], 'x'), finite(c[1], 'y')) for c in g['coordinates']])
        require(len(lines) == 1, 'INPUT', 'profile_line requires exactly one LineString')
        return lines[0]
    points = []
    for f in features:
        g = f.get('geometry', {}); require(g.get('type') == 'Point' and len(g.get('coordinates', [])) >= 2, 'INPUT', 'observations requires Point features')
        points.append((finite(g['coordinates'][0], 'x'), finite(g['coordinates'][1], 'y'), f.get('properties', {})))
    return points


def same_grid(a, b):
    return a[0:2] == b[0:2] and a[2] == b[2] and a[3].IsSame(b[3]) and a[4] == b[4]


def json_bytes(value): return (json.dumps(value, ensure_ascii=True, sort_keys=True, separators=(',', ':')) + '\n').encode('utf-8')


def write_tiff(path, values, valid, gt, srs):
    from osgeo import gdal
    import numpy as np
    driver = gdal.GetDriverByName('GTiff'); ds = driver.Create(str(path), values.shape[1], values.shape[0], 1, gdal.GDT_Float32, ['TILED=YES', 'COMPRESS=DEFLATE', 'BIGTIFF=IF_SAFER'])
    require(ds is not None, 'BACKEND_FAILED', 'Could not create GeoTIFF')
    ds.SetGeoTransform(gt); ds.SetSpatialRef(srs); band = ds.GetRasterBand(1); band.SetNoDataValue(NODATA)
    out = np.where(valid, values, NODATA).astype('float32'); band.WriteArray(out); band.FlushCache(); ds.FlushCache(); ds = None
    require(path.is_file(), 'BACKEND_FAILED', 'GeoTIFF was not created')


def source_receipt(snap): return snap.receipt


def execute(job, private, version):
    from osgeo import gdal
    import numpy as np
    args, limits = job['args'], job['limits']; require(job.get('tool') == TOOL, 'CONTRACT', 'Unexpected terrain tool')
    require(isinstance(args, dict), 'CONTRACT', 'Invalid arguments')
    op = args.get('operation'); require(op in OPS, 'INPUT', 'Unsupported operation')
    allowed = {
        'compare_surfaces': {'operation','surface_a','surface_b','output','nodata_policy','backend'},
        'profile': {'operation','dem','profile_line','output','interval_m','backend'},
        'volume_to_plane': {'operation','dem','output','baseline_z_m','area_unit','backend'},
        'interpolate': {'operation','observations','elevation_field','output','algorithm','resolution_m','bounds_m','backend'},
    }
    require(set(args).issubset(allowed[op]), 'INPUT', 'Fields not applicable to this operation are not allowed')
    output_suffix = ('.tif', '.tiff') if op in ('compare_surfaces', 'interpolate') else ('.json',)
    with ExitStack() as stack:
        root = workspace(job['root'], job['trustedRoots'], stack)
        output_rel = relpath(args.get('output'), output_suffix, True); out_dir, out_leaf = parent(root, output_rel, stack); require(not exists(out_dir, out_leaf), 'OUTPUT_EXISTS', 'Choose a new output name')
        snapshots = []; grid_info = None; result = None; backend_name = 'GDAL'
        if op == 'compare_surfaces':
            a_rel, b_rel = relpath(args.get('surface_a'), ('.tif', '.tiff')), relpath(args.get('surface_b'), ('.tif', '.tiff'))
            a_snap, b_snap = Snapshot(root, a_rel, private / 'surface-a.tif', limits['maxFileBytes']), Snapshot(root, b_rel, private / 'surface-b.tif', limits['maxFileBytes']); snapshots = [a_snap, b_snap]
            a, b = tiff(a_snap.destination), tiff(b_snap.destination); ga, gb = grid(a, limits['maxCells']), grid(b, limits['maxCells']); require(same_grid(ga, gb), 'GRID_MISMATCH', 'Surfaces must have identical CRS, transform and dimensions')
            av, am = read_values(a); bv, bm = read_values(b); policy = args.get('nodata_policy', 'common_valid_only'); valid = am & bm
            if policy == 'reject_any_nodata': require(bool(am.all() and bm.all()), 'NODATA_DOMAIN_EMPTY', 'nodata_policy rejects any NoData cell')
            require(policy in ('common_valid_only', 'reject_any_nodata'), 'INPUT', 'Unknown nodata_policy')
            diff = bv - av; private_out = private / 'difference.tif'; write_tiff(private_out, diff, valid, ga[2], ga[3]); values = diff[valid]; require(values.size > 0, 'NODATA_DOMAIN_EMPTY', 'No common valid cells')
            result = {'validCells': int(values.size), 'nodataCells': int((~valid).sum()), 'minDifferenceM': float(values.min()), 'maxDifferenceM': float(values.max()), 'meanDifferenceM': float(values.mean()), 'sign': 'surface_b_minus_surface_a'}
            grid_info = {'width': ga[0], 'height': ga[1], 'crs': ga[4], 'geotransform': list(ga[2]), 'pixelSizeMetre': ga[2][1], 'verticalUnit': 'metre'}; media = 'image/tiff'; output_data = private_out.read_bytes(); source_main = a_snap
            a = b = None
        elif op in ('profile', 'volume_to_plane', 'interpolate'):
            dem_rel = relpath(args.get('dem'), ('.tif', '.tiff')) if op != 'interpolate' else None
            if op == 'interpolate':
                algorithm = args.get('algorithm'); require(algorithm in ('gdal_linear', 'gdal_nearest', 'gdal_invdist'), 'BACKEND_UNAVAILABLE', 'Only explicit GDAL interpolation backends are enabled')
                obs_rel = relpath(args.get('observations'), ('.geojson', '.json')); obs_snap = Snapshot(root, obs_rel, private / 'observations.geojson', limits['maxFileBytes']); snapshots = [obs_snap]
                points = parse_geojson(obs_snap.destination, 'points'); field = args.get('elevation_field'); require(isinstance(field, str) and field, 'INPUT', 'elevation_field is required for interpolate')
                require(all(isinstance(p[2].get(field), (int, float)) and math.isfinite(p[2][field]) for p in points), 'INPUT', 'Elevation field must contain finite numbers')
                bounds = args.get('bounds_m'); require(isinstance(bounds, list) and len(bounds) == 4 and all(math.isfinite(float(v)) for v in bounds) and bounds[0] < bounds[2] and bounds[1] < bounds[3], 'INPUT', 'bounds_m must be finite and increasing')
                resolution = finite(args.get('resolution_m'), 'resolution_m', 0); width = int(math.ceil((bounds[2]-bounds[0])/resolution)); height = int(math.ceil((bounds[3]-bounds[1])/resolution)); require(width >= 3 and height >= 3 and width * height <= limits['maxCells'], 'RESOURCE_LIMIT', 'Interpolation grid exceeds budget')
                # Explicitly refuse until a pinned GDAL grid build is configured; never silently substitute an algorithm.
                raise Refusal('BACKEND_UNAVAILABLE', 'The pinned GDAL grid backend is not configured for this deployment')
            dem_snap = Snapshot(root, dem_rel, private / 'dem.tif', limits['maxFileBytes']); snapshots = [dem_snap]; ds = tiff(dem_snap.destination); raw_grid = grid(ds, limits['maxCells']); grid_info = {'width': raw_grid[0], 'height': raw_grid[1], 'crs': raw_grid[4], 'geotransform': list(raw_grid[2]), 'pixelSizeMetre': raw_grid[2][1], 'verticalUnit': 'metre'}; vals, valid = read_values(ds); source_main = dem_snap
            if op == 'volume_to_plane':
                baseline = finite(args.get('baseline_z_m'), 'baseline_z_m'); require(args.get('area_unit') == 'square_metre', 'INPUT', 'area_unit must be square_metre'); require(set(k for k in args if k not in {'operation','dem','output','baseline_z_m','area_unit','backend'}) <= set(), 'INPUT', 'Irrelevant fields are not allowed')
                delta = vals - baseline; area = raw_grid[2][1] ** 2; fill = np.where(valid & (delta > 0), delta, 0.0); cut = np.where(valid & (delta < 0), -delta, 0.0); result = {'baselineZM': baseline, 'areaUnit': 'square_metre', 'cellAreaM2': area, 'validCells': int(valid.sum()), 'nodataCells': int((~valid).sum()), 'fillVolumeM3': float(fill.sum() * area), 'cutVolumeM3': float(cut.sum() * area), 'netVolumeM3': float((fill.sum() - cut.sum()) * area)}; media = 'application/json'; output_data = json_bytes(result)
            else:
                line_rel = relpath(args.get('profile_line'), ('.geojson', '.json')); line_snap = Snapshot(root, line_rel, private / 'profile.geojson', limits['maxFileBytes']); snapshots.append(line_snap); line = parse_geojson(line_snap.destination, 'line'); interval = finite(args.get('interval_m'), 'interval_m', 0); samples = []; distance = 0.0
                for (x0, y0), (x1, y1) in zip(line, line[1:]):
                    length = math.hypot(x1-x0, y1-y0); require(length > 0, 'INPUT', 'profile_line contains a zero-length segment'); n = max(1, int(math.ceil(length / interval)))
                    for i in range(n):
                        if samples and i == 0: continue
                        f = min(1.0, i / n); x, y = x0 + f*(x1-x0), y0 + f*(y1-y0); z = sample_nearest(vals, valid, raw_grid[2], x, y); samples.append({'distanceM': distance + f*length, 'x': x, 'y': y, 'elevationM': z})
                    distance += length
                z = sample_nearest(vals, valid, raw_grid[2], line[-1][0], line[-1][1]); samples.append({'distanceM': distance, 'x': line[-1][0], 'y': line[-1][1], 'elevationM': z}); result = {'intervalM': interval, 'lengthM': distance, 'samples': samples, 'validSamples': sum(s['elevationM'] is not None for s in samples), 'nodataSamples': sum(s['elevationM'] is None for s in samples), 'sampling': 'nearest-cell-centre'}; media = 'application/json'; output_data = json_bytes(result)
            ds = None
        for snap in snapshots: snap.verify(root)
        sha = hashlib.sha256(output_data).hexdigest(); require(0 < len(output_data) <= limits['maxOutputBytes'], 'OUTPUT_LIMIT', 'Output exceeds maxOutputBytes'); require(publish(out_dir, out_leaf, output_data, sha), 'OUTPUT_CHANGED', 'Publication identity could not be verified')
        source_main = snapshots[0]; source = source_receipt(source_main)
        return {'success': True, 'tool': TOOL, **job['context'], 'plugin': PLUGIN, 'pluginVersion': VERSION, 'scientific_validation': 'UNVERIFIED', 'warnings': ['Numerical results are engineering outputs; scientific accuracy and field truth are not validated.'], 'operation': op, 'backend': {'name': 'GDAL', 'gdalVersion': version, 'algorithm': {'compare_surfaces': 'NumPyDifference', 'profile': 'NearestCellSampling', 'volume_to_plane': 'CellAreaIntegration', 'interpolate': 'GDALGridExplicitOnly'}[op]}, 'source': source, 'sources': [s.receipt for s in snapshots], 'output': {'path': output_rel, 'sha256': sha, 'sizeBytes': len(output_data), 'mediaType': media}, **({'grid': grid_info} if grid_info else {}), 'result': result, 'qc': {'status': 'PASSED', 'readbackPassed': True, 'validDomainChecked': True}, 'execution': {'state': 'completed'}}


def run(job, private):
    deny_network(); from osgeo import gdal, osr
    import numpy  # noqa: F401
    limits = job['limits']
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = limits['memoryBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
    resource.setrlimit(resource.RLIMIT_FSIZE, (max(limits['maxOutputBytes'], limits['maxFileBytes']),) * 2)
    version = gdal.VersionInfo('RELEASE_NAME'); require(version == job['gdalVersion'], 'BACKEND_VERSION', 'Configured GDAL version differs from installed version')
    for key, value in {'GDAL_CONFIG_FILE': '/dev/null', 'GDAL_DRIVER_PATH': 'disable', 'GDAL_PYTHON_DRIVER_PATH': 'disable', 'GDAL_PAM_ENABLED': 'NO', 'PROJ_NETWORK': 'OFF', 'GDAL_NUM_THREADS': '1'}.items(): gdal.SetConfigOption(key, value)
    gdal.SetCacheMax(min(16, int(os.getenv('GDAL_CACHEMAX', '16'))) << 20); return execute(job, private, version)


def main():
    try:
        require(len(sys.argv) == 3 and sys.argv[1] == '--job', 'CONTRACT', 'Expected a private host job file'); p = Path(sys.argv[2]); require(p.is_absolute() and p.stat().st_size <= 65536, 'CONTRACT', 'Invalid private job'); result = run(json.loads(p.read_bytes()), p.parent)
    except Refusal as error: result = {'success': False, 'code': error.code, 'message': str(error)}
    except ImportError as error: result = {'success': False, 'code': 'BACKEND_UNAVAILABLE', 'message': f'GDAL and NumPy Python bindings are required: {error}'}
    except FileNotFoundError: result = {'success': False, 'code': 'NOT_FOUND', 'message': 'An input or its directory is missing'}
    except PermissionError: result = {'success': False, 'code': 'PERMISSION', 'message': 'Read access or publication was denied'}
    except (RuntimeError, ValueError, OSError) as error: result = {'success': False, 'code': 'BACKEND_FAILED', 'message': f'GDAL terrain processing failed: {type(error).__name__}'}
    print(json.dumps(result, ensure_ascii=True, allow_nan=False, separators=(',', ':')))

if __name__ == '__main__': main()

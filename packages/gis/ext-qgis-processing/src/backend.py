"""Run a digest-bound QGIS recipe and verify the private output before publication."""
import sys

# Only the explicitly audited file may be loaded from the payload.
if '/extension' in sys.path:
    sys.path.remove('/extension')

import hashlib
import importlib.util
import json
from math import ceil, isfinite
import os
from pathlib import Path
import re
import resource
import shutil
import stat
import tempfile
import subprocess


class Refusal(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def require(condition, code, message):
    if not condition:
        raise Refusal(code, message)


def parts(value, suffixes=None):
    require(isinstance(value, str) and 0 < len(value.encode()) <= 1024, 'PATH_DENIED', 'Use a bounded Session-relative path')
    names = value.split('/')
    require(all(len(n.encode()) <= 255 and n not in {'.', '..'} and re.fullmatch(r'[\w .-]+', n)
                and n.strip() == n and not n.endswith('.')
                and not re.match(r'(?i)^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)', n) for n in names), 'PATH_DENIED', 'Unsafe path components')
    if suffixes is not None:
        require(Path(names[-1]).suffix.lower() in suffixes, 'FORMAT_UNSUPPORTED', 'Unsupported file extension')
    return names


def digest(data):
    return hashlib.sha256(data).hexdigest()


def approved_executable(job):
    executable = Path(job['executable'])
    require(executable.is_absolute() and executable.resolve(strict=True) == executable and executable.is_file(),
            'BACKEND_UNAVAILABLE', 'The configured executable is unavailable or is a link')
    with executable.open('rb') as file:
        actual = hashlib.file_digest(file, 'sha256').hexdigest()
    require(actual == job['executableSha256'], 'BACKEND_UNAVAILABLE', 'Approved executable digest did not match')
    return str(executable)


def command(argv, data=None):
    # Only the adapter supplies argv and environment, never the tool caller.
    env = {'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8', 'LC_ALL': 'C.UTF-8', 'HOME': str(Path.cwd()), 'TMPDIR': str(Path.cwd()),
           'XDG_CACHE_HOME': str(Path.cwd()/'cache'), 'XDG_CONFIG_HOME': str(Path.cwd()/'config'),
           'XDG_DATA_HOME': str(Path.cwd()/'data'), 'QT_QPA_PLATFORM': 'offscreen',
           'GDAL_PAM_ENABLED': 'NO', 'PROJ_NETWORK': 'OFF', 'OPENBLAS_NUM_THREADS': '1',
           'OGR_SQLITE_LOAD_EXTENSIONS': '',
           'OMP_NUM_THREADS': os.environ.get('OMP_NUM_THREADS', '1'),
           'GDAL_NUM_THREADS': os.environ.get('GDAL_NUM_THREADS', '1'),
           'GDAL_CACHEMAX': os.environ.get('GDAL_CACHEMAX', '64'), 'PYTHONDONTWRITEBYTECODE': '1'}
    limit = 16 * 2**20
    resource.setrlimit(resource.RLIMIT_FSIZE, (limit, limit))
    with tempfile.TemporaryFile() as stdout:
        result = subprocess.run(argv, input=data, stdin=subprocess.DEVNULL if data is None else None,
                                stdout=stdout, stderr=subprocess.DEVNULL, env=env, check=False)
        stdout.seek(0)
        payload = stdout.read(1_048_577)
    require(result.returncode == 0 and 0 < len(payload) <= 1_048_576, 'BACKEND_ERROR', 'Approved backend failed or exceeded its response budget')
    return payload


def check_parameters(executable, version, algorithm_id, spec):
    cli = [executable, '--json']
    if algorithm_id.startswith('native:'):
        cli.extend(['--skip-loading-plugins', '--no-python'])
    help_json = json.loads(command([*cli, 'help', algorithm_id]))
    engine_params = {key: value['raw_definition']['parameter_type']
                     for key, value in help_json['parameters'].items()}
    require(help_json['qgis_version'] == version and help_json['algorithm_details']['id'] == algorithm_id,
            'BACKEND_UNAVAILABLE', 'The approved QGIS version or algorithm is unavailable')
    raster = spec['output'] == 'tif'
    expected = {'OUTPUT': spec.get('outputParameterType', 'rasterDestination' if raster else 'sink'),
                **spec.get('derivedParameterTypes', {}), **spec['parameterTypes']}
    input_key = spec.get('inputParameter', 'INPUT')
    if input_key is not None:
        expected[input_key] = 'raster' if spec['input'] == 'tif' else 'source'
    if 'overlay' in spec:
        expected[spec['overlay']] = 'source'
    require(all(engine_params.get(key) == param_type for key, param_type in expected.items())
            and help_json['outputs'].get('OUTPUT', {}).get('type') == ('outputRaster' if raster else 'outputVector')
            and all(help_json['parameters'][key]['default_value'] == rule.get('engineDefault', rule.get('default'))
                    for key, rule in spec['parameters'].items()),
            'SCHEMA_DRIFT', 'The installed QGIS parameter definitions differ')
    if algorithm_id == 'native:centroids':
        require(engine_params == expected,
                'SCHEMA_DRIFT', 'QGIS centroids parameter contract changed')
    return cli, digest(json.dumps(engine_params, sort_keys=True, separators=(',', ':')).encode())


def reference(dataset, metres=False):
    srs = dataset.GetSpatialRef()
    require(srs is not None and (not metres or
            (srs.IsProjected() and abs(srs.GetLinearUnits() - 1.0) < 1e-10)),
            'CRS_INVALID', 'A declared CRS with projected metre units where required is needed')
    return srs


def points_finite(geometry):
    if geometry.GetGeometryCount():
        return all(points_finite(geometry.GetGeometryRef(i)) for i in range(geometry.GetGeometryCount()))
    return all(isfinite(value) for i in range(geometry.GetPointCount()) for value in geometry.GetPoint(i)[:2])


def fields(layer):
    definition = layer.GetLayerDefn()
    return tuple(definition.GetFieldDefn(i).GetName() for i in range(definition.GetFieldCount()))


def inspect_source(dataset, layer_name):
    from osgeo import ogr
    layer = dataset.GetLayerByName(layer_name)
    require(layer is not None, 'LAYER_NOT_FOUND', 'The specified GeoPackage layer was not found')
    srs = reference(layer, metres=True)
    attrs = fields(layer)
    coords = []
    for feature in layer:
        require(len(coords) < _MAX_FEATURES, 'LIMIT_EXCEEDED', 'The layer exceeds the 10000 feature limit')
        geom = feature.GetGeometryRef()
        require(geom and not geom.IsEmpty() and not geom.Is3D() and not geom.IsMeasured()
                and geom.GetGeometryType() in (ogr.wkbPolygon, ogr.wkbMultiPolygon) and points_finite(geom) and geom.IsValid(),
                'GEOMETRY_INVALID', 'Use valid non-empty two-dimensional Polygon or MultiPolygon features')
        control = geom.Centroid()
        require(control is not None and points_finite(control), 'QC_FAILED', 'Could not derive a centroid control')
        coords.append((control.GetX(), control.GetY(), tuple(repr(feature.GetField(name)) for name in attrs)))
    require(coords, 'GEOMETRY_INVALID', 'The source layer is empty')
    return srs, attrs, coords


def readback(dataset, source_srs, attrs, expected):
    from math import isclose
    from osgeo import ogr
    require(dataset.GetLayerCount() == 1, 'QC_FAILED', 'Expected a single output point layer')
    layer = dataset.GetLayer(0)
    require(reference(layer, metres=True).IsSame(source_srs), 'QC_FAILED', 'Output CRS changed')
    require(layer.GetFeatureCount() == len(expected), 'QC_FAILED', 'Output count differs from the input')
    required_attrs = set(fields(layer))
    require(set(attrs) <= required_attrs, 'QC_FAILED', 'Output lost source fields')
    actual = []
    for feature in layer:
        point = feature.GetGeometryRef()
        require(point and not point.IsEmpty() and point.GetGeometryType() == ogr.wkbPoint
                and points_finite(point), 'QC_FAILED', 'Output contains an invalid point')
        actual.append((point.GetX(), point.GetY(), tuple(repr(feature.GetField(name)) for name in attrs)))
    order = lambda point: (point[2], point[0], point[1])
    require(len(actual) == len(expected) and all(a[2] == b[2] and
            all(isclose(a[i], b[i], rel_tol=0, abs_tol=1e-6) for i in (0, 1))
            for a, b in zip(sorted(actual, key=order), sorted(expected, key=order))),
            'QC_FAILED', 'Output centroids or source attributes did not match the independent readback')
    return layer.GetName()


_DIGEST = re.compile(r'[a-f0-9]{64}')
_ASSET_ID = re.compile(r'[a-z0-9][a-z0-9_-]{0,63}')
_LAYER = re.compile(r'[A-Za-z][A-Za-z0-9_]{0,62}')
_LEGACY = {'algorithmId', 'input', 'output', 'layer', 'allParts'}
_ARGUMENTS = _LEGACY | {'overlay', 'overlayLayer', 'recipeId', 'parameters', 'assetSnapshotDigest'}
_LIMIT = 16 * 2**20
_MAX_CELLS = 4 * 2**20
_MAX_FEATURES = 10_000
_HISTORICAL_DIGESTS = (
    '16d6f615a9c3502b2b30676ba6ccaee2260a5a8d287018a23629862dd63e88cf',
    'cb926b64a2cf7f89c4214ff3c160960e17d33f27fc808bf31f330849c294e97e',
)
# Pin the exact catalog bytes covered by the provider's detached signature.
_EXTENDED_DIGEST = '213f0a5ebc97e72e3b51f25e8f8888b5aebd248a16750212239d2949491fb3a2'
_OUTPUT_LEAF = re.compile(r'[a-z][a-z0-9_]{0,62}\.(?:tif|gpkg|json)')
_EPSG = re.compile(r'EPSG:[1-9][0-9]{0,5}')
_NUMBER = r'-?[0-9]{1,12}(?:\.[0-9]{1,12})?'
_EXTENT = re.compile(r', *'.join([_NUMBER] * 4))
_PREDICATE = re.compile(rf'"([A-Za-z_][A-Za-z0-9_]{{0,62}})" +'
                        rf'(?:(?:<=|>=|<>|=|<|>) +(?:{_NUMBER}|\x27[\w .-]{{0,80}}\x27)|IS (?:NOT )?NULL)')


def matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def safe_string(kind, value, rule):
    pattern = {'crs': _EPSG, 'extent': _EXTENT, 'expression': _PREDICATE}[kind]
    return matches(pattern, value) and rule['minLength'] <= len(value) <= rule['maxLength']


def registry_parameters(job, staged, resolver_file, spec, supplied):
    args = job['args']
    snapshot_digest, recipe_id = job['assetSnapshotDigest'], args['recipeId']
    pack, recipe_digest = job.get('recipePackId'), job['recipeSha256']
    require(matches(_ASSET_ID, recipe_id) and matches(_ASSET_ID, pack),
            'ASSET_SNAPSHOT_DRIFT', 'Invalid snapshot recipe identity')
    module = importlib.util.spec_from_file_location('asset_snapshot_resolver', resolver_file)
    require(module is not None and module.loader is not None, 'BACKEND_UNAVAILABLE', 'Asset resolver is unavailable')
    resolver = importlib.util.module_from_spec(module)
    module.loader.exec_module(resolver)
    try:
        with tempfile.TemporaryDirectory(prefix='qgis-assets-') as folder:
            root = Path(folder)
            directory = root / 'snapshots' / snapshot_digest
            payload = directory / 'assets' / pack
            payload.mkdir(parents=True)
            shutil.copyfile(staged / 'snapshot.json', directory / 'snapshot.json')
            shutil.copyfile(staged / 'recipe.json', payload / (recipe_id + '.json'))
            opened = resolver.AssetSnapshotResolver(root, snapshot_digest)
            selected = opened.resolve_recipe(recipe_id)
            require(selected['assetSnapshotDigest'] == snapshot_digest and selected['source'] == 'snapshot'
                    and selected['sha256'] == recipe_digest, 'ASSET_SNAPSHOT_DRIFT', 'Recipe digest did not match')
            recipe = selected['recipe']
            require(recipe['engine'] == 'qgis-processing' and recipe['algorithm'] == args['algorithmId'],
                    'CAPABILITY_NOT_APPROVED', 'Recipe does not declare the selected QGIS algorithm')
            require(recipe['parameters'].keys() <= spec['parameters'].keys(),
                    'INVALID_PARAMETERS', 'The recipe declares a parameter outside the safe QGIS set')
            return resolver.validate_recipe_parameters(recipe, supplied)
    except (OSError, resolver.AssetRegistryError) as error:
        code = 'INVALID_PARAMETERS' if getattr(error, 'code', None) == 'INVALID_PARAMETERS' else 'ASSET_SNAPSHOT_DRIFT'
        raise Refusal(code, 'Cannot verify the staged recipe snapshot') from error


def validate_recipe(job, staged=Path('/input'), deployment=Path(__file__).parent):
    snapshot = job.get('assetSnapshotDigest')
    recipe_digest = job.get('recipeSha256')
    args = job.get('args')
    require(isinstance(args, dict) and args.keys() <= _ARGUMENTS, 'INVALID_ARGUMENT', 'Undeclared QGIS Processing fields')
    require(not any(value in _HISTORICAL_DIGESTS
                    for value in (snapshot, recipe_digest, args.get('assetSnapshotDigest'), job.get('builtinDigest'))),
            'APPROVAL_REQUIRED', 'Reapprove the Processing recipe with its current snapshot digest')
    definitions = (deployment / 'recipes.json').read_bytes()
    builtin = digest(definitions)
    require(builtin == job.get('builtinDigest') and matches(_DIGEST, snapshot) and matches(_DIGEST, recipe_digest),
            'ASSET_SNAPSHOT_DRIFT', 'Missing or inconsistent QGIS recipe digests')
    algorithm = args.get('algorithmId')
    require(isinstance(algorithm, str), 'CAPABILITY_NOT_APPROVED', 'Undeclared QGIS algorithm')
    algorithms = json.loads(definitions)
    catalog_digest = builtin
    if algorithm not in algorithms:
        catalog = deployment / 'processing-recipes.json'
        if snapshot == _EXTENDED_DIGEST or catalog.is_file():
            try:
                extended = catalog.read_bytes()
            except OSError as error:
                raise Refusal('ASSET_SNAPSHOT_DRIFT', 'The distributed QGIS recipe catalog is unavailable') from error
            require(digest(extended) == _EXTENDED_DIGEST,
                    'ASSET_SNAPSHOT_DRIFT', 'The distributed QGIS recipe catalog changed during staging')
            algorithms = json.loads(extended)
            catalog_digest = _EXTENDED_DIGEST
    require(algorithm in algorithms, 'CAPABILITY_NOT_APPROVED', 'Undeclared QGIS algorithm')
    spec = algorithms[algorithm]
    legacy = algorithm == 'native:centroids' and args.keys() == _LEGACY and args['allParts'] is False
    require((builtin if legacy else args.get('assetSnapshotDigest')) == snapshot,
            'ASSET_SNAPSHOT_DRIFT', 'Tool and worker selected different snapshots')
    require('allParts' not in args or (algorithm == 'native:centroids' and args['allParts'] is False),
            'INVALID_PARAMETERS', 'allParts is only supported as false for centroids')

    supplied = args.get('parameters', {})
    require(isinstance(supplied, dict), 'INVALID_PARAMETERS', 'Use a parameter object')
    if 'recipeId' not in args:
        require(snapshot == recipe_digest == catalog_digest and 'recipePackId' not in job,
                'ASSET_SNAPSHOT_DRIFT', 'Selected recipe digests did not match')
    else:
        require(snapshot not in (builtin, _EXTENDED_DIGEST),
                'ASSET_SNAPSHOT_DRIFT', 'Registered recipe requires a registry snapshot')
        supplied = registry_parameters(job, staged, deployment / 'resolver.py', spec, supplied)
    require(supplied.keys() <= spec['parameters'].keys(), 'INVALID_PARAMETERS', 'The algorithm does not admit this parameter')
    parameters = {}
    for name, rule in spec['parameters'].items():
        value = supplied.get(name, rule.get('default'))
        if rule['type'] == 'boolean':
            valid = type(value) is bool
        elif rule['type'] == 'string':
            valid = safe_string(spec['parameterTypes'][name], value, rule)
        else:
            valid = (type(value) in (int, float) and rule['min'] <= value <= rule['max']
                     and (rule['type'] != 'integer' or int(value) == value))
        require(valid and (algorithm != 'native:centroids' or value is False),
                'INVALID_PARAMETERS', 'Missing or unsafe QGIS parameter ' + name)
        parameters[name] = value
    expected = job.get('parameters')
    require(isinstance(expected, dict) and parameters.keys() == expected.keys()
            and all(value == expected[name] and (type(value) is bool) == (type(expected[name]) is bool)
                    for name, value in parameters.items()), 'ASSET_SNAPSHOT_DRIFT', 'Resolved parameters differ')
    return spec, parameters


def dataset(path, kind):
    from osgeo import gdal
    vector = kind == 'gpkg'
    opened = gdal.OpenEx(str(path), gdal.OF_READONLY | (gdal.OF_VECTOR if vector else gdal.OF_RASTER),
                         allowed_drivers=['GPKG' if vector else 'GTiff'])
    require(opened is not None, 'FORMAT_UNSUPPORTED', 'The dataset could not be opened in its declared format')
    return opened


def layer_ref(dataset, name):
    layer = dataset.GetLayerByName(name)
    require(layer is not None, 'LAYER_NOT_FOUND', 'The specified GeoPackage layer was not found')
    return layer


def vector_metadata(layer, *, metres=False, geometry=(), allow_invalid=False, readback=False):
    from osgeo import ogr
    families = {'point': (ogr.wkbPoint, ogr.wkbMultiPoint), 'line': (ogr.wkbLineString, ogr.wkbMultiLineString),
                'polygon': (ogr.wkbPolygon, ogr.wkbMultiPolygon)}
    types = {kind for family in geometry for kind in families[family]}
    srs = reference(layer, metres)
    count = layer.GetFeatureCount()
    require((0 if readback else 1) <= count <= _MAX_FEATURES,
            'LIMIT_EXCEEDED', 'The vector layer is empty or exceeds the 10000 feature limit')
    if readback and types:
        require(ogr.GT_Flatten(layer.GetGeomType()) in types, 'QC_FAILED', 'Unexpected output geometry type')
    for feature in layer:
        geom = feature.GetGeometryRef()
        require(geom and not geom.IsEmpty() and not geom.Is3D() and not geom.IsMeasured() and points_finite(geom)
                and (not types or geom.GetGeometryType() in types)
                and (allow_invalid or geom.IsValid()), 'GEOMETRY_INVALID',
                'Expected valid, non-empty two-dimensional geometries of the recipe type')
    return srs, {'layer': layer.GetName(), 'featureCount': count, 'crs': srs.ExportToWkt()}


def raster_metadata(opened, metres=False, readback=False):
    srs = reference(opened, metres)
    width, height = opened.RasterXSize, opened.RasterYSize
    transform = opened.GetGeoTransform(can_return_null=True)
    require(opened.RasterCount == 1 and 0 < width * height <= _MAX_CELLS
            and transform is not None and all(isfinite(v) for v in transform)
            and transform[1] > 0 and transform[5] < 0 and transform[2] == transform[4] == 0,
            'FORMAT_UNSUPPORTED', 'Use a bounded, north-up, single-band GeoTIFF')
    if readback:
        require(opened.GetRasterBand(1).Checksum() >= 0, 'QC_FAILED', 'Could not read output raster cells')
    return srs, {'layer': None, 'width': width, 'height': height, 'bandCount': 1, 'crs': srs.ExportToWkt()}


def bounded_extent(extent):
    xmin, xmax, ymin, ymax = extent
    width, height = xmax - xmin, ymax - ymin
    require(isfinite(width) and isfinite(height) and width > 0 and height > 0,
            'INVALID_PARAMETERS', 'Expected an extent in xmin,xmax,ymin,ymax order with positive area')
    return width, height


def grid_dimensions(width, height, x_spacing, y_spacing, limit):
    cols, rows = width / x_spacing, height / y_spacing
    require(max(cols, rows) <= limit, 'LIMIT_EXCEEDED', 'Grid dimensions exceed the recipe limit')
    return ceil(cols), ceil(rows)


def prepare_operation(algorithm, parameters, source, source_layer, source_metadata, srs):
    derived = {}
    if 'EXPRESSION' in parameters:
        field = _PREDICATE.fullmatch(parameters['EXPRESSION']).group(1)
        require(field in fields(source_layer), 'INVALID_PARAMETERS', 'Expression field is absent from the source layer')
    if 'PROJWIN' in parameters:
        extent = tuple(map(float, parameters['PROJWIN'].split(',')))
        bounded_extent(extent)
        xmin, xmax, ymin, ymax = extent
        x, dx, _, y, _, dy = source.GetGeoTransform()
        require(x <= xmin < xmax <= x + dx * source.RasterXSize
                and y + dy * source.RasterYSize <= ymin < ymax <= y,
                'INVALID_PARAMETERS', 'Clip extent must be inside the raster in its source CRS')
    if algorithm in ('native:creategrid', 'gdal:rasterize', 'qgis:heatmapkerneldensityestimation'):
        extent = source_layer.GetExtent()
        if algorithm == 'qgis:heatmapkerneldensityestimation':
            radius = parameters['RADIUS']
            xmin, xmax, ymin, ymax = extent
            width, height = bounded_extent((xmin - radius, xmax + radius, ymin - radius, ymax + radius))
            pixel = parameters['PIXEL_SIZE']
            cols, rows = grid_dimensions(width, height, pixel, pixel, _MAX_CELLS)
            require((cols + 1) * (rows + 1) <= _MAX_CELLS,
                    'LIMIT_EXCEEDED', 'Heatmap exceeds the raster cell limit')
        else:
            width, height = bounded_extent(extent)
            derived['EXTENT'] = ','.join(map(str, extent))
            if algorithm == 'native:creategrid':
                cols, rows = grid_dimensions(width, height, parameters['HSPACING'], parameters['VSPACING'], _MAX_FEATURES)
                count = cols + rows + 2 if parameters['TYPE'] == 1 else cols * rows
                require(count <= _MAX_FEATURES, 'LIMIT_EXCEEDED', 'Grid exceeds the feature limit')
                derived['CRS'] = srs.ExportToWkt()
            else:
                derived['UNITS'] = 0
    if algorithm == 'native:randompointsinpolygons':
        require(parameters['POINTS_NUMBER'] * source_metadata['featureCount'] <= _MAX_FEATURES,
                'LIMIT_EXCEEDED', 'Requested points exceed the feature limit')
        # Copying a polygon's GeoPackage FID to several points repeats the primary key.
        derived['INCLUDE_POLYGON_ATTRIBUTES'] = False
    return derived


def data_identity(path, relative, metadata):
    with path.open('rb') as file:
        sha256 = hashlib.file_digest(file, 'sha256').hexdigest()
    require(len(metadata['crs']) <= 4096 and len(metadata['layer'] or '') <= 128,
            'QC_FAILED', 'Dataset identity exceeds its budget')
    return {'path': relative, 'sha256': sha256, **metadata}


def summary_readback(path, fields):
    def unique_object(pairs):
        value = dict(pairs)
        require(len(value) == len(pairs), 'QC_FAILED', 'Output summary repeats a field')
        return value

    summary = json.loads(path.read_text(encoding='utf-8'), object_pairs_hook=unique_object)
    require(isinstance(summary, dict) and summary.keys() == fields.keys(), 'QC_FAILED', 'Output summary fields differ')
    for key, kind in fields.items():
        value = summary[key]
        if kind == 'integer':
            valid = type(value) is int and 0 <= value <= _MAX_CELLS
        elif kind == 'number':
            valid = type(value) in (int, float) and isfinite(value)
        elif kind == 'string':
            valid = isinstance(value, str) and 0 < len(value) <= 4096
        else:
            valid = (kind == 'bounds' and isinstance(value, list) and len(value) == 4
                     and all(type(v) in (int, float) and isfinite(v) for v in value)
                     and value[0] < value[2] and value[1] < value[3])
        require(valid, 'QC_FAILED', 'Output summary contains an invalid ' + key)
    return summary


def file_readback(path, spec, source, expected_crs, elevation=False):
    kind = spec['format']
    if kind == 'json':
        return summary_readback(path, spec['fields'])
    with dataset(path, kind) as target:
        if kind == 'tif':
            import numpy as np
            actual_crs, metadata = raster_metadata(target)
            require(target.GetGeoTransform() == source.GetGeoTransform()
                    and (target.RasterXSize, target.RasterYSize) == (source.RasterXSize, source.RasterYSize),
                    'QC_FAILED', 'Output raster does not match the DEM grid')
            band = target.GetRasterBand(1)
            if elevation:
                require(target.GetMetadataItem('VERTICAL_DATUM') == source.GetMetadataItem('VERTICAL_DATUM')
                        and band.GetUnitType() == source.GetRasterBand(1).GetUnitType(),
                        'QC_FAILED', 'Filled DEM vertical datum or elevation unit differs from the source')
            data = band.ReadAsArray()
            mask = band.GetMaskBand().ReadAsArray() != 0
            require(not np.iscomplexobj(data) and np.array_equal(mask, source.GetRasterBand(1).GetMaskBand().ReadAsArray() != 0),
                    'QC_FAILED', 'Output raster mask or sample type differs from the DEM')
            values = data[mask]
            require(values.size > 0 and np.isfinite(values).all(), 'QC_FAILED', 'Output raster has invalid samples')
            mean = float(values.mean(dtype=np.float64))
            require(isfinite(mean), 'QC_FAILED', 'Output raster has non-finite statistics')
            metadata.update(validCellCount=int(values.size), minimum=float(values.min()),
                            maximum=float(values.max()), mean=mean)
        else:
            from osgeo import ogr
            require(target.GetLayerCount() == 1, 'QC_FAILED', 'Expected one GeoPackage output layer')
            layer = target.GetLayer(0)
            actual_crs, metadata = vector_metadata(layer, geometry=spec['geometry'], readback=True)
            metadata['geometryType'] = ogr.GeometryTypeToName(layer.GetGeomType())
        require(actual_crs.IsSame(expected_crs) and len(metadata['crs']) <= 4096,
                'QC_FAILED', 'Output CRS differs from the DEM or exceeds its budget')
        return metadata


def verify_products(directory, outputs, source, srs, elevation_path=None):
    """Verify the complete staged file set and bind each readback to its exact bytes."""
    entries = dict((path.name, path) for path in directory.iterdir())
    require(entries.keys() == outputs.keys(), 'QC_FAILED', 'Missing or undeclared output files')
    files = []
    remaining = _LIMIT
    for name, spec in outputs.items():
        path = entries[name]
        require(matches(_OUTPUT_LEAF, name) and name.endswith('.' + spec['format']),
                'QC_FAILED', 'Unexpected output filename')
        info = path.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, 'QC_FAILED', 'Expected a regular output file with one link')
        cap = min(remaining, 16 * 1024) if spec['format'] == 'json' else remaining
        require(0 < info.st_size <= cap, 'LIMIT_EXCEEDED', 'Output files are empty or exceed their byte budget')
        try:
            readback = file_readback(path, spec, source, srs, path == elevation_path)
        except (Refusal, OSError, ValueError, OverflowError, RuntimeError) as error:
            raise Refusal('QC_FAILED', 'Could not verify output ' + name) from error
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as file:
            file_digest = hashlib.file_digest(file, 'sha256').hexdigest()
            current = os.fstat(file.fileno())
            require(os.path.samestat(info, current) and (info.st_size, info.st_ctime_ns, info.st_mtime_ns)
                    == (current.st_size, current.st_ctime_ns, current.st_mtime_ns),
                    'QC_FAILED', 'Output changed during readback')
        remaining -= info.st_size
        files.append(dict(relative_path=name, bytes=info.st_size, sha256=file_digest, format=spec['format'], readback=readback))
    require({path.name for path in directory.iterdir()} == entries.keys(), 'QC_FAILED', 'Readback changed the staged file set')
    return files


def verify_hydrology_summary(files, source, srs, parameters):
    by_name = {entry['relative_path']: entry['readback'] for entry in files}
    summary = by_name['hydro_summary.json']
    accumulation = by_name['flow_acc.tif']
    x, dx, _, y, _, dy = source.GetGeoTransform()
    cells = accumulation['validCellCount']
    require(summary['valid_cell_count'] == cells and summary['max_accumulation_cells'] == accumulation['maximum']
            and summary['stream_count'] == by_name['streams.gpkg']['featureCount']
            and summary['basin_count'] == by_name['basins.tif']['maximum']
            and summary['stream_threshold_cells'] == parameters['STREAM_THRESHOLD']
            and summary['crs'] == srs.ExportToWkt() and summary['cell_area_m2'] == dx * -dy
            and summary['drainage_area_m2'] == dx * -dy * cells
            and summary['bounds'] == [x, y + source.RasterYSize * dy, x + source.RasterXSize * dx, y]
            and 0 <= summary['stream_cell_count'] <= cells
            and ('outlets.gpkg' not in by_name or summary['basin_count'] == by_name['outlets.gpkg']['featureCount']),
            'QC_FAILED', 'Hydrology summary differs from raster or vector readback')


def recipe_receipt(job, parameters, schema_hash, source, output, checks, warnings, overlay=None):
    args = job['args']
    parameter_record = {key: args[key] for key in ('algorithmId', 'input', 'layer', 'allParts', 'output') if key in args}
    if args['algorithmId'] != 'native:centroids' or 'assetSnapshotDigest' in args:
        parameter_record.update({'recipeSha256': job['recipeSha256'], 'assetSnapshotDigest': job['assetSnapshotDigest'],
                                 'parameters': parameters, 'overlay': args.get('overlay'), 'overlayLayer': args.get('overlayLayer')})
    return {'success': True, 'tool': 'gis_ext_qgis_processing.run', 'algorithmId': args['algorithmId'], 'pluginVersion': '0.1.0',
            'callId': job['callId'], 'sessionId': job['sessionId'],
            'assetSnapshotDigest': job['assetSnapshotDigest'], 'recipeId': args.get('recipeId'), 'recipeSha256': job['recipeSha256'],
            'backend': {'version': job['version'], 'identity': job['executableSha256'], 'providerId': 'qgis-processing', 'schemaHash': schema_hash},
            'input': source, **({'overlayInput': overlay} if overlay else {}), 'output': output,
            'parametersHash': digest(json.dumps(parameter_record, sort_keys=True, separators=(',', ':')).encode()),
            'qc': {'status': 'PASS', 'checks': checks, 'warnings': warnings},
            'scientificValidation': 'UNVERIFIED', 'cleanupWarnings': []}


def run_hydrology(job, spec, parameters, source, source_identity, src, output, srs):
    """Run the packaged hydrology engine inside the sandbox's private output directory."""
    args = job['args']
    require('overlay' not in args and 'overlayLayer' not in args, 'INVALID_ARGUMENT', 'Unexpected overlay')
    directory = spec.get('output_mode') == 'directory'
    if directory:
        outputs = {name: entry for name, entry in spec['outputs'].items()
                   if entry['required'] or parameters[entry['when']] is True}
        paths = {name: output / name for name in outputs}
    else:
        name = 'result.' + spec['output']
        outputs = {name: {'format': spec['output'], 'geometry': spec.get('outputGeometry', ())}}
        paths = {spec['product']: output / name}
    require(all(matches(_OUTPUT_LEAF, name) for name in outputs) and not any(output.iterdir()),
            'QC_FAILED', 'Expected an empty private output directory and declared leaf names')
    engine = importlib.util.spec_from_file_location('qgis_hydrology', Path(__file__).with_name('hydrology.py'))
    require(engine is not None and engine.loader is not None, 'BACKEND_UNAVAILABLE', 'The packaged hydrology engine is unavailable')
    module = importlib.util.module_from_spec(engine)
    os.environ['QT_QPA_PLATFORM'] = 'offscreen'
    try:
        engine.loader.exec_module(module)
    except ImportError as error:
        raise Refusal('BACKEND_UNAVAILABLE', 'Hydrology requires PyQGIS, GDAL Python and NumPy in the sandbox') from error
    from osgeo import gdal
    with gdal.config_option('OGR_CURRENT_DATE', '1970-01-01T00:00:00.000Z'):
        module.execute(source, srs, job['version'], paths, parameters, _MAX_FEATURES, require)
    files = verify_products(output, outputs, source, srs, paths.get('filled_dem.tif'))
    if 'hydro_summary.json' in outputs:
        verify_hydrology_summary(files, source, srs, parameters)
    with src.open('rb') as file:
        require(hashlib.file_digest(file, 'sha256').hexdigest() == source_identity['sha256'],
                'INPUT_CHANGED', 'Source changed during processing')
    if directory:
        identity = dict(path=args['output'], mode='directory', sizeBytes=sum(file['bytes'] for file in files), files=files)
    else:
        entry, = files
        identity = dict(path=args['output'], sha256=entry['sha256'], sizeBytes=entry['bytes'], **entry['readback'])
    schema_hash = digest(json.dumps(spec, sort_keys=True, separators=(',', ':')).encode())
    return recipe_receipt(job, parameters, schema_hash, source_identity, identity,
                          ['output_format', 'crs', 'source_hash', 'file_readback'], [])


def run(job, executable, spec, parameters, *, staged=Path('/input'), output=Path('/output')):
    from osgeo import gdal, osr
    gdal.UseExceptions()
    gdal.SetConfigOption('GDAL_PAM_ENABLED', 'NO')
    gdal.SetConfigOption('PROJ_NETWORK', 'OFF')
    gdal.SetConfigOption('OGR_SQLITE_LOAD_EXTENSIONS', '')
    args = job['args']
    algorithm = args['algorithmId']
    raster = spec['input'] == 'tif'
    source_names = parts(args.get('input'), {'.tif', '.tiff'} if raster else {'.gpkg'})
    output_raster = spec.get('output') == 'tif'
    directory = spec.get('output_mode') == 'directory'
    output_names = parts(args.get('output'), None if directory else ({'.tif', '.tiff'} if output_raster else {'.gpkg'}))
    require(source_names != output_names and not (directory and source_names[:len(output_names)] == output_names),
            'OUTPUT_EXISTS', 'Choose a destination different from the source')
    layer = args.get('layer')
    require(('layer' not in args if raster else matches(_LAYER, layer)),
            'INVALID_ARGUMENT', 'Use an explicit GeoPackage layer and omit it for rasters')
    src = staged / ('source.' + spec['input'])
    source = dataset(src, spec['input'])
    metres = spec.get('projectedMetres', False)
    centroid_control = None
    source_layer = None
    if raster:
        srs, source_metadata = raster_metadata(source, metres)
    elif algorithm == 'native:centroids':
        srs, attrs, expected = inspect_source(source, layer)
        centroid_control = (attrs, expected)
        source_metadata = {'layer': layer, 'featureCount': len(expected), 'crs': srs.ExportToWkt()}
    else:
        source_layer = layer_ref(source, layer)
        srs, source_metadata = vector_metadata(source_layer, metres=metres, geometry=spec.get('sourceGeometry', ()),
                                               allow_invalid=algorithm == 'native:fixgeometries')
    source_identity = data_identity(src, args['input'], source_metadata)
    if spec.get('engine') == 'hydrology':
        return run_hydrology(job, spec, parameters, source, source_identity, src, output, srs)
    out = output / ('result.' + spec['output'])
    derived = prepare_operation(algorithm, parameters, source, source_layer, source_metadata, srs)
    request = {**parameters, **derived, 'OUTPUT': str(out)}
    input_key = spec.get('inputParameter', 'INPUT')
    if input_key is not None:
        request[input_key] = str(src) if raster else f'{src}|layername={layer}'

    overlay_identity = None
    if 'overlay' in spec:
        overlay_names = parts(args.get('overlay'), {'.gpkg'})
        require(overlay_names != output_names and matches(_LAYER, args.get('overlayLayer')),
                'INVALID_ARGUMENT', 'Use an explicit overlay layer and a separate destination')
        overlay_path = staged / 'overlay.gpkg'
        overlay = dataset(overlay_path, 'gpkg')
        overlay_srs, metadata = vector_metadata(layer_ref(overlay, args['overlayLayer']),
                                                geometry=spec.get('overlayGeometry', ('polygon',)))
        require(overlay_srs.IsSame(srs), 'CRS_INVALID', 'Overlay and source must use the same CRS')
        overlay_identity = data_identity(overlay_path, args['overlay'], metadata)
        request[spec['overlay']] = f"{overlay_path}|layername={args['overlayLayer']}"
    else:
        require('overlay' not in args and 'overlayLayer' not in args, 'INVALID_ARGUMENT', 'Unexpected overlay')
    expected_crs = srs
    if 'TARGET_CRS' in parameters:
        expected_crs = osr.SpatialReference()
        require(expected_crs.SetFromUserInput(parameters['TARGET_CRS']) == 0, 'CRS_INVALID', 'Target EPSG CRS is unavailable')
        expected_crs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)

    if spec.get('engine') == 'custom':
        if sys.argv[1:] != ['verify']:
            import custom
            try:
                custom.execute(job, request, require)
            except (ImportError, AttributeError, TypeError, RuntimeError, ValueError) as error:
                raise Refusal('BACKEND_ERROR', 'Check the installed PyQGIS runtime and approved algorithm') from error
            return {'computed': True}
        # A fresh worker sees the output read-only and never imports the algorithm.
        entry, = verify_products(output, {'result.gpkg': {'format': 'gpkg', 'geometry': ('point', 'line', 'polygon')}}, source, srs)
        identity = dict(path=args['output'], sha256=entry['sha256'], sizeBytes=entry['bytes'], **entry['readback'])
        schema_hash = digest(json.dumps(spec, sort_keys=True, separators=(',', ':')).encode())
        receipt = recipe_receipt(job, parameters, schema_hash, source_identity, identity,
                                 ['output_format', 'crs', 'source_hash', 'geometry', 'file_readback'], [])
        return {**receipt, **job['custom']}

    cli, schema_hash = check_parameters(executable, job['version'], algorithm, spec)
    reply = json.loads(command([*cli, 'run', algorithm, '-'], json.dumps({'inputs': request}).encode()))
    require(reply.get('results', {}).get('OUTPUT') == str(out) and out.is_file() and not out.is_symlink(),
            'QC_FAILED', 'QGIS did not produce the expected private artifact')
    require(0 < out.stat().st_size <= _LIMIT and sorted(out.parent.iterdir()) == [out],
            'LIMIT_EXCEEDED', 'Output exceeds its budget or has sidecar files')
    target = dataset(out, spec['output'])
    checks = ['output_format', 'crs', 'source_hash']
    if output_raster:
        output_srs, output_metadata = raster_metadata(target, metres, readback=True)
        if spec.get('sameGrid'):
            require(target.GetGeoTransform() == source.GetGeoTransform()
                    and all(source_metadata[k] == output_metadata[k] for k in ('width', 'height')),
                    'QC_FAILED', 'Output grid differs from the source')
            checks.append('source_grid')
        checks.extend(['grid', 'bands'])
    else:
        require(target.GetLayerCount() == 1, 'QC_FAILED', 'Expected a single output layer')
        if centroid_control:
            output_layer = readback(target, srs, *centroid_control)
            output_srs, output_metadata = srs, {**source_metadata, 'layer': output_layer}
            checks = ['count', 'crs', 'geometry_type', 'coordinates', 'attributes', 'source_hash']
        else:
            output_srs, output_metadata = vector_metadata(target.GetLayer(0), metres=metres,
                                                          geometry=spec.get('outputGeometry', ()), readback=True)
            if algorithm in ('native:fixgeometries', 'native:reprojectlayer'):
                require(output_metadata['featureCount'] == source_metadata['featureCount'],
                        'QC_FAILED', 'Output count differs from the source')
            if spec.get('featureCount') == 'overlay':
                require(output_metadata['featureCount'] == overlay_identity['featureCount'],
                        'QC_FAILED', 'Output count differs from the overlay')
            checks.extend(['count', 'geometry'])
    require(output_srs.IsSame(expected_crs), 'QC_FAILED', 'Unexpected output CRS')
    target = None
    require(data_identity(src, args['input'], source_metadata)['sha256'] == source_identity['sha256']
            and (overlay_identity is None or data_identity(overlay_path, args['overlay'], metadata)['sha256'] == overlay_identity['sha256']),
            'INPUT_CHANGED', 'Source or overlay changed during processing')
    output_identity = data_identity(out, args['output'], output_metadata)
    warnings = (['Centroids can be outside source polygons. Output FIDs can change.'] if centroid_control
                else ([] if output_raster else ['Output FIDs can change.']))
    return recipe_receipt(job, parameters, schema_hash, source_identity, {**output_identity, 'sizeBytes': out.stat().st_size},
                          checks, warnings, overlay_identity)


def main():
    try:
        job = json.load(sys.stdin)
        require(isinstance(job, dict), 'INVALID_ARGUMENT', 'Expected a QGIS worker request')
        if 'custom' in job:
            require(Path(__file__) == Path('/app/backend.py') and sys.flags.isolated and 'PYTHONPATH' not in os.environ
                    and json.loads(Path('/app/manifest.json').read_bytes())['oci'] and Path('/extension').is_dir(),
                    'CAPABILITY_NOT_APPROVED', 'Use the offline extension sandbox')
            sys.path.insert(0, '/app')
            import custom
            spec, parameters = custom.validate(job, require)
        else:
            spec, parameters = validate_recipe(job)
        reply = run(job, approved_executable(job), spec, parameters)
    except Refusal as error:
        reply = {'status': 'error', 'code': error.code, 'message': str(error)}
    except OSError:
        reply = {'status': 'error', 'code': 'PATH_DENIED', 'message': 'A Session file or directory could not be opened safely'}
    except (KeyError, TypeError, ValueError, RuntimeError):
        reply = {'status': 'error', 'code': 'BACKEND_ERROR', 'message': 'The approved backend could not verify its result'}
    print(json.dumps(reply, ensure_ascii=True, allow_nan=False, separators=(',', ':')))


if __name__ == '__main__':
    main()

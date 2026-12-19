"""Run only adapter-built PDAL stages against a private LAS snapshot."""
import hashlib
import json
from math import isfinite
from pathlib import Path
import resource
import subprocess
from struct import unpack_from
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from recipe_snapshot import RecipeError, resolve_recipe

BINARY = '/usr/bin/pdal'
SOURCE = '/input/source.las'
OUTPUT = Path('/output')
STATS = {'type': 'filters.stats', 'dimensions': 'X,Y,Z'}
NULL = {'type': 'writers.null'}
LAS = {'type': 'writers.las', 'filename': str(OUTPUT / 'result.las'),
       'minor_version': 2, 'dataformat_id': 0, 'scale_x': 'auto', 'scale_y': 'auto', 'scale_z': 'auto',
       'offset_x': 'auto', 'offset_y': 'auto', 'offset_z': 'auto'}


def pipeline_for(algorithm, values):
    """Build a pipeline from fixed stages, options and paths."""
    reader = {'type': 'readers.las', 'filename': SOURCE, 'nosrs': True, 'threads': 1}
    if algorithm in ('las_xyz_stats_v1', 'las_metadata'):
        return [reader, STATS, NULL]
    reader['override_srs'] = 'EPSG:26918'
    if algorithm == 'las_range':
        stage = {'type': 'filters.range', 'limits': f"Z[{values['min_z']}:{values['max_z']}]"}
        return [reader, stage, LAS]
    if algorithm == 'las_outlier':
        stage = {'type': 'filters.outlier', 'method': 'statistical',
                 'mean_k': values['mean_k'], 'multiplier': values['multiplier']}
        return [reader, stage, {'type': 'filters.range', 'limits': 'Classification![7:7]'}, LAS]
    if algorithm == 'las_smrf':
        return [reader, {'type': 'filters.smrf', 'window': values['window'], 'slope': values['slope']}, LAS]
    if algorithm in ('las_dtm', 'las_dsm'):
        stages = [reader]
        if algorithm == 'las_dtm':
            stages.extend([{'type': 'filters.smrf'}, {'type': 'filters.range', 'limits': 'Classification[2:2]'}])
        stages.append({'type': 'writers.gdal', 'filename': str(OUTPUT / 'surface.tif'), 'gdaldriver': 'GTiff',
                       'output_type': 'min' if algorithm == 'las_dtm' else 'max', 'resolution': values['resolution']})
        return stages
    if algorithm == 'las_crop_reproject':
        bounds = f"([{values['min_x']},{values['max_x']}],[{values['min_y']},{values['max_y']}])"
        return [reader, {'type': 'filters.crop', 'bounds': bounds},
                {'type': 'filters.reprojection', 'out_srs': 'EPSG:4326'}, {**LAS, 'a_srs': 'EPSG:4326'}]
    raise RecipeError('CAPABILITY_NOT_APPROVED')


def check_grid(resolution):
    """Bound the raster grid using the staged LAS header."""
    with Path(SOURCE).open('rb') as source:
        header = source.read(227)
    if len(header) != 227 or header[:4] != b'LASF':
        raise RecipeError('FORMAT_UNSUPPORTED')
    max_x, min_x, max_y, min_y = unpack_from('<4d', header, 179)
    if not (all(isfinite(coordinate) for coordinate in (max_x, min_x, max_y, min_y))
            and 0 <= max_x - min_x <= 2046 * resolution and 0 <= max_y - min_y <= 2046 * resolution):
        raise RecipeError('BUDGET_EXCEEDED')


def worker(job):
    for path, expected in [(BINARY, job['binarySha256']), ('/usr/lib64/libpdalcpp.so.19', job['librarySha256'])]:
        with open(path, 'rb') as file:
            if hashlib.file_digest(file, 'sha256').hexdigest() != expected:
                raise RecipeError('BACKEND_UNAVAILABLE')
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = 536870912 if as_hard == resource.RLIM_INFINITY else min(536870912, as_hard)
    for key, value in [(resource.RLIMIT_AS, as_limit), (resource.RLIMIT_CPU, 30),
                       (resource.RLIMIT_FSIZE, 1048576 if job['probe'] else job['fileBytes']),
                       (resource.RLIMIT_NOFILE, 64)]:
        resource.setrlimit(key, (value, value))
    if job['probe']:
        return {flag: subprocess.check_output([BINARY, '--' + flag], text=True) for flag in ('version', 'drivers')}
    algorithm, values, identity = resolve_recipe(job.get('recipe'))
    stages = pipeline_for(algorithm, values)
    if algorithm in ('las_dtm', 'las_dsm'):
        check_grid(values['resolution'])
    if not job['recipe']['legacy']:
        drivers = subprocess.check_output([BINARY, '--drivers'], text=True)
        available = {parts[0] for line in drivers.splitlines() if (parts := line.split())}
        if any(stage['type'] not in available for stage in stages):
            raise RecipeError('BACKEND_UNAVAILABLE')
    pipeline = Path('/tmp/pipeline.json')
    pipeline.write_text(json.dumps({'pipeline': stages}, allow_nan=False))
    metadata = Path('/tmp/metadata.json')
    stream = ['--stream'] if algorithm in ('las_xyz_stats_v1', 'las_metadata', 'las_range') else []
    subprocess.run([BINARY, 'pipeline', str(pipeline), *stream, '--metadata', str(metadata)],
                   check=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
    with metadata.open('rb') as file:
        payload = file.read(1048577)
    if len(payload) > 1048576:
        raise RecipeError('BUDGET_EXCEEDED')
    return {'recipe': identity, 'metadata': json.loads(payload)}


if __name__ == '__main__':
    try:
        reply = worker(json.load(sys.stdin))
    except RecipeError as error:
        reply = {'code': str(error)}
    except (OSError, ValueError, KeyError, subprocess.SubprocessError):
        reply = {'code': 'PROCESS_FAILED'}
    print(json.dumps(reply, separators=(',', ':'), allow_nan=False))

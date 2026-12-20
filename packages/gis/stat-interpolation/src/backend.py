"""Managed local worker: snapshot, run GDAL, read back, and publish one directory."""

from contextlib import ExitStack
import ctypes
import errno
import json
import os
from pathlib import Path
import resource
import shutil
import signal
import sys
import tempfile
from datetime import datetime, timezone

sys.path.insert(0, str(Path(__file__).resolve().parent))
from files import Refusal, exists, hash_stream, parent, require, workspace
from request import algorithm, validate
from runtime import deny_network

LIMITS = {'maxFileBytes': (1, 128 * 2**20), 'maxSamples': (3, 8192), 'maxCells': (1, 2_000_000),
          'maxHullChecks': (1, 50_000_000), 'memoryBytes': (2**30, 4 * 2**30)}
OUTPUTS = ('prediction.tif', 'summary.json', 'validation.json', 'run-manifest.json')
LIMITATIONS = [
    'Exploratory IDW only; no uncertainty intervals or scientific/business certification.',
    'Only cell centres inside the observed convex hull are eligible; barriers, gaps and spatial discontinuities are not modeled.',
    'CV errors describe predicted holdouts only. Low coverage or spatial autocorrelation can make errors unrepresentative.',
    'Spatial correlation length is unknown; block assignment does not guarantee spatial independence.',
    'Value units and observation support are caller declarations; no conversion, reprojection or model selection is performed.',
]


def timestamp():
    return datetime.now(timezone.utc).isoformat()


def publish(directory, staged, leaf):
    lib = ctypes.CDLL(None, use_errno=True)
    require(hasattr(lib, 'renameat2'), 'BACKEND_UNAVAILABLE', 'Linux renameat2 is required')
    rename = lib.renameat2
    rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    rename.restype = ctypes.c_int
    if rename(directory, os.fsencode(staged), directory, os.fsencode(leaf), 1):
        code = ctypes.get_errno()
        if code in (errno.EEXIST, errno.ENOTEMPTY):
            raise Refusal('OUTPUT_EXISTS', 'Choose a new output directory')
        raise Refusal('OUTPUT_QC', 'Filesystem did not support atomic no-replace publication')


def write_json(path, value):
    with path.open('x', encoding='utf-8') as stream:
        json.dump(value, stream, allow_nan=False, sort_keys=True, indent=2)
        stream.write('\n')


def run(job, private):
    from osgeo import gdal, ogr, osr
    from interpolate import BACKEND, hull, read_samples, validate_spatial, validation_receipt, write_prediction

    for module in (gdal, ogr, osr):
        module.UseExceptions()
    require(int(gdal.VersionInfo('VERSION_NUM')) >= 3110000 and ogr.GetGEOSVersionMajor() > 0,
            'BACKEND_UNAVAILABLE', 'GDAL 3.11+ with NumPy bindings and GEOS is required')
    require(all(gdal.GetDriverByName(driver) for driver in ('MEM', 'GTiff', 'GPKG')),
            'BACKEND_UNAVAILABLE', 'GDAL MEM, GTiff and GPKG drivers are required')
    gdal.SetConfigOption('OGR_SQLITE_JOURNAL', 'DELETE')
    gdal.SetConfigOption('OGR_SQLITE_LOAD_EXTENSIONS', '')
    gdal.SetConfigOption('GDAL_NUM_THREADS', '1')
    gdal.SetCacheMax(min(32, int(os.getenv('GDAL_CACHEMAX', '32'))) << 20)
    started = timestamp()
    req, limits = job['request'], job['limits']
    dimensions = validate(req, limits)
    alg = algorithm(req['idw'])
    with ExitStack() as stack:
        root = workspace(job['root'], job['trustedRoots'], stack)
        out, leaf = parent(root, req['outputDir'], stack)
        require(not exists(out, leaf), 'OUTPUT_EXISTS', 'Choose a new output directory')
        snapshot = Path(job['root']) / req['input']
        require(snapshot.is_file(), 'CONTRACT', 'Host source snapshot is missing')
        suffix = Path(req['input']).suffix.lower()
        private_input = private / ('source.gpkg' if suffix == '.gpkg' else Path(req['input']).with_suffix('.parquet').name)
        with snapshot.open('rb') as source_file, private_input.open('xb') as stream:
            digest, size = hash_stream(source_file, limits['maxFileBytes'], stream)
            require(size > 0, 'INPUT_SIZE', 'Session snapshot is empty')
            stream.flush()
            os.fsync(stream.fileno())
        source_receipt = {'path': req['input'], 'sha256': digest, 'sizeBytes': size}

        decoded = job.get('decodedSources', [])
        require(not decoded or decoded[0]['sha256'] == digest, 'INPUT_CHANGED', 'Decoded input SHA-256 differs')
        rows, counts, crs, crs_receipt = read_samples(private_input, req, limits)
        require(len(rows) >= req['idw']['neighbors'], 'SAMPLE_COUNT', 'Too few valid observations for the minimum neighbors')
        ring = hull(rows, 'SAMPLE_COUNT')
        cv = validate_spatial(rows, req, alg)
        staged = Path(tempfile.mkdtemp(prefix=f".gis-idw-{job['runId']}-", dir=f'/proc/self/fd/{out}'))
        try:
            grid, mask = write_prediction(staged / OUTPUTS[0], rows, ring, crs, req, alg, dimensions, limits)
            backend = {'name': BACKEND, 'api': 'GDAL Grid', 'version': gdal.VersionInfo('RELEASE_NAME'),
                       'build': gdal.VersionInfo('BUILD_INFO'), 'algorithm': alg,
                       'license_notice': 'GDAL core uses an MIT-style license; linked components may have other licenses.'}
            summary = {'schema_version': 1, 'status': 'exploratory', 'method': 'idw', 'backend': backend,
                       'crs': crs_receipt, 'value_unit': req['valueUnit'], 'observation_support': req['observationSupport'],
                       'samples': counts, 'observed_range': [min(r[2] for r in rows), max(r[2] for r in rows)],
                       'grid': grid, 'mask': mask, 'validation': {k: v for k, v in cv.items() if k != 'per_fold'},
                       'limitations': LIMITATIONS}
            write_json(staged / OUTPUTS[1], summary)
            write_json(staged / OUTPUTS[2], cv)
            artifacts = []
            for name in OUTPUTS[:-1]:
                with (staged / name).open('rb') as stream:
                    sha, size = hash_stream(stream, 32 * 2**20)
                    os.fsync(stream.fileno())
                artifacts.append({'path': f"{req['outputDir']}/{name}", 'sha256': sha, 'sizeBytes': size})
            manifest = {'schema_version': 1, 'plugin': 'gis-stat-interpolation', 'tool': 'spatial.interpolate',
                        'plugin_version': '0.2.2-rc.1', 'variant': 'local-gdal-idw', 'run_id': job['runId'], **job['context'],
                        'development_mode': 'GDAL_IDW', 'algorithm_strategy': 'GDAL_INVDISTNN',
                        'parameters': req, 'backend': backend, 'source': {**source_receipt, 'sha256After': source_receipt['sha256']},
                        'limits': limits, 'outputs': artifacts, **({'decodedSources': decoded} if decoded else {}), 'grid': grid, 'crs': crs_receipt, 'value_unit': req['valueUnit'],
                        'samples': counts, 'validation': summary['validation'], 'limitations': LIMITATIONS,
                        'execution': {'state': 'ready_for_publication', 'started_at': started, 'qc_completed_at': timestamp()},
                        'qc': {'raster_readback': 'PASS', 'scientific': 'UNVERIFIED', 'business': 'UNVERIFIED'}}
            write_json(staged / OUTPUTS[3], manifest)
            with (staged / OUTPUTS[3]).open('rb') as stream:
                manifest_hash, _ = hash_stream(stream, 1 << 20)
                os.fsync(stream.fileno())
            require(set(p.name for p in staged.iterdir()) == set(OUTPUTS), 'OUTPUT_QC', 'Unexpected output sidecars')
            staged_fd = os.open(staged, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            stack.callback(os.close, staged_fd)
            os.fsync(staged_fd)
            fresh = workspace(job['root'], job['trustedRoots'], stack)
            fresh_out, _ = parent(fresh, req['outputDir'], stack)
            require(os.path.samestat(os.fstat(root), os.fstat(fresh)) and os.path.samestat(os.fstat(out), os.fstat(fresh_out)),
                    'PATH', 'Session root or output parent changed during the run')
            publish(out, staged.name, leaf)
            try:
                os.fsync(out)
            except OSError as error:
                raise Refusal('PUBLICATION_UNKNOWN', 'Directory was renamed; inspect the manifest before retrying') from error
            return {'status': 'exploratory', 'backend': BACKEND, 'backendVersion': backend['version'], 'runId': job['runId'],
                    'prediction': artifacts[0]['path'], 'summary': artifacts[1]['path'], 'validation': artifacts[2]['path'],
                    'manifest': f"{req['outputDir']}/{OUTPUTS[3]}", 'manifestSha256': manifest_hash,
                    'sourceSha256': source_receipt['sha256'], 'validCells': mask['valid_cells'],
                    'totalCells': grid['width'] * grid['height'], 'coverage': cv['metrics']['coverage'],
                    'cv': validation_receipt(cv)}
        finally:
            if staged.exists():
                shutil.rmtree(staged)


def main():
    try:
        require(len(sys.argv) == 3 and sys.argv[1] == '--job', 'CONTRACT', 'Expected a private Host job')
        path = Path(sys.argv[2])
        require(path.is_absolute() and path.stat().st_size <= 65536, 'CONTRACT', 'Invalid private job')
        job = json.loads(path.read_bytes())
        require(set(job['limits']) == set(LIMITS)
                and all(type(job['limits'][k]) is int and lo <= job['limits'][k] <= hi for k, (lo, hi) in LIMITS.items()),
                'CONTRACT', 'Invalid worker budgets')
        require(len(job['runId']) == 36 and all(c in '0123456789abcdef-' for c in job['runId']), 'CONTRACT', 'Invalid run ID')
        def interrupted(_signum, _frame):
            raise Refusal('CANCELLED', 'Worker interrupted; inspect the output directory before retrying')
        signal.signal(signal.SIGTERM, interrupted)
        os.environ.update({'GDAL_CONFIG_FILE': '/dev/null', 'GDAL_DRIVER_PATH': 'disable', 'GDAL_PYTHON_DRIVER_PATH': 'disable',
                           'GDAL_PAM_ENABLED': 'NO', 'PROJ_NETWORK': 'OFF', 'OPENBLAS_NUM_THREADS': '1', 'OMP_NUM_THREADS': '1'})
        # Prevent inherited database, PROJ and GDAL settings from changing local driver behavior.
        for key in set(os.environ) - {'GDAL_CONFIG_FILE', 'GDAL_DRIVER_PATH', 'GDAL_PYTHON_DRIVER_PATH', 'GDAL_PAM_ENABLED',
                                      'PROJ_NETWORK', 'OPENBLAS_NUM_THREADS', 'OMP_NUM_THREADS', 'GDAL_CACHEMAX', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL'}:
            del os.environ[key]
        memory = job['limits']['memoryBytes']
        _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
        as_limit = memory
        if as_hard != resource.RLIM_INFINITY:
            as_limit = min(as_limit, as_hard)
        resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
        _, hard = resource.getrlimit(resource.RLIMIT_FSIZE)
        cap = 128 * 2**20 if hard == resource.RLIM_INFINITY else min(hard, 128 * 2**20)
        resource.setrlimit(resource.RLIMIT_FSIZE, (cap, cap))
        try:
            deny_network()
        except (OSError, RuntimeError) as error:
            raise Refusal('BACKEND_UNAVAILABLE', 'Linux libseccomp network denial is required') from error
        result = run(job, path.parent)
    except Refusal as error:
        result = {'status': 'error', 'code': error.code, 'message': str(error)}
    except ImportError:
        result = {'status': 'error', 'code': 'BACKEND_UNAVAILABLE', 'message': 'GDAL and NumPy Python bindings are required'}
    except OSError as error:
        code = {errno.ENOENT: 'PATH', errno.ENOTDIR: 'PATH', errno.ELOOP: 'SYMLINK',
                errno.EACCES: 'PERMISSION', errno.EPERM: 'PERMISSION'}.get(error.errno, 'PROCESS')
        result = {'status': 'error', 'code': code, 'message': 'Worker could not access a required resource'}
    except Exception as error:
        result = {'status': 'error', 'code': 'PROCESS', 'message': f'GDAL worker failed ({type(error).__name__})'}
    print(json.dumps(result, allow_nan=False, separators=(',', ':')))


if __name__ == '__main__':
    main()

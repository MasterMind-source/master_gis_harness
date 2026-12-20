"""Trusted first process in the compute namespace. No worker runs before verification."""
import sys

profile = 'gis_phase_timing' in sys._xoptions
if profile:
    import time
    print(f'dsh-gis-phase boot {time.monotonic_ns()}', file=sys.stderr, flush=True)

import hashlib
import json
import os
from pathlib import Path

frozen = Path('/app/manifest.json').read_bytes()
if hashlib.sha256(frozen).hexdigest() != sys.argv[1]:
    sys.exit(121)
manifest = json.loads(frozen)
for name, digest in manifest['assets'].items():
    if hashlib.sha256((Path('/app') / name).read_bytes()).hexdigest() != digest:
        sys.exit(121)
if manifest['oci']:
    import shutil
    for mount in ('/', '/output'):
        if shutil.disk_usage(mount).free < manifest['reserve']:
            sys.exit(120)
for directory, files in manifest['files'].items():
    if {p.relative_to(directory).as_posix() for p in Path(directory).rglob('*')
            if not p.is_dir() or p.is_symlink()} != files.keys():
        sys.exit(121)
    for name, digest in files.items():
        path = Path(directory) / name
        if path.is_symlink() or not path.is_file():
            sys.exit(121)
        with path.open('rb') as file:
            if hashlib.file_digest(file, 'sha256').hexdigest() != digest:
                sys.exit(121)
import resource

resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
if not manifest['oci']:
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = manifest['nativeAddressSpaceBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
if manifest['readback']:
    sys.exit(0)
for path, digest in manifest['checks'].items():
    with Path(path).open('rb') as file:
        if hashlib.file_digest(file, 'sha256').hexdigest() != digest:
            sys.exit(121)
if manifest['deployment'] == 'saga':
    os.environ.update(SAGA_TLB='/saga/tools', LD_LIBRARY_PATH='/saga/lib')
elif manifest['deployment'] == 'code':
    os.environ.update(PATH='/code/venv/bin:/usr/local/bin:/usr/bin:/bin',
                      LD_LIBRARY_PATH='/code/SuperBuild/install/lib', PDAL_DRIVER_PATH='/code/SuperBuild/install/bin',
                      PYTHONPATH='/code/SuperBuild/install/local/lib/python3.12/dist-packages:/code/SuperBuild/install/lib/python3.12/dist-packages:/code/SuperBuild/install/bin/opensfm')
    Path('/tmp/datasets').mkdir(exist_ok=True)
# RLIMIT_FSIZE is per file. The host checks aggregate scratch and final output separately.
limit = max(manifest['outputBytes'], manifest['stagingBytes'])
resource.setrlimit(resource.RLIMIT_FSIZE, (limit, limit))
argv = [manifest['python'], '-I', '-B']
if sys.pycache_prefix is not None:
    argv.extend(['-X', 'pycache_prefix=' + sys.pycache_prefix])
if profile:
    argv.extend(['-X', 'gis_phase_timing'])
if manifest['sci']:
    argv.extend(['-X', 'gis_sci'])
argv.append('/app/sandbox_guard.py')
if '/extension' in manifest['files']:
    argv.append('/extension')
argv.extend(['/app/backend.py', *sys.argv[2:]])
if manifest['workspace']:
    import shutil
    import subprocess

    spec = manifest['workspace']
    output = Path('/output')
    root = output / '.workspace'
    root.mkdir()
    scratch = output / '.scratch'
    scratch.mkdir(mode=0o700)
    os.chdir(scratch)
    os.environ.update(HOME=str(scratch), TMPDIR=str(scratch), XDG_RUNTIME_DIR=str(scratch),
                      XDG_CACHE_HOME=str(scratch), GDAL_PYTHON_DRIVER_PATH='disable')

    def relative(path):
        if any(part in ('', '.', '..') or '\\' in part or ':' in part for part in path.split('/')):
            sys.exit(121)
        return root / path

    for alias in manifest['files']['/input']:
        if alias == 'job.json':
            continue
        name = spec['paths'].get(alias)
        if name is None:
            stem = alias.split('.')[0]
            name = spec['paths'][stem + '.shp'][:-4] + alias[len(stem):]
        target = relative(name)
        target.parent.mkdir(parents=True, exist_ok=True)
        if target.exists():
            sys.exit(121)
        shutil.copyfile(Path('/input') / alias, target)
        target.chmod(0o400)
    destination = relative(spec['target']) if spec.get('target') else None
    if destination:
        destination.parent.mkdir(parents=True, exist_ok=True)
        if destination.exists():
            sys.exit(121)
    job = scratch / 'job.json'
    shutil.copyfile('/input/job.json', job)
    if spec['invocation'] == 'raster':
        argv.extend(['--backend', '/app/operation.py'])
    if spec['invocation'] != 'positional':
        argv.append('--job')
    if profile:
        print(f'dsh-gis-phase dispatch {time.monotonic_ns()}', file=sys.stderr, flush=True)
    result = subprocess.run([*argv, str(job)], stdin=subprocess.DEVNULL)
    if result.returncode:
        sys.exit(result.returncode)
    os.chdir('/tmp')
    if destination and destination.exists():
        if destination.is_symlink() or destination.resolve() != destination:
            sys.exit(121)
        for path in list(destination.iterdir()) if destination.is_dir() else [destination]:
            if (output / path.name).exists() or path.is_symlink() or not path.is_file():
                sys.exit(121)
            path.rename(output / path.name)
    shutil.rmtree(root)
    shutil.rmtree(scratch)
    sys.exit(0)
if manifest['cwd'] == 'input':
    os.chdir('/input')
elif manifest['cwd'] == 'scratch':
    for entry in Path('/input').iterdir():
        (Path('/tmp') / entry.name).symlink_to(entry)
    Path('/tmp/out').symlink_to('/output')
    Path('/tmp/scratch').mkdir()
if manifest['grassCrs']:
    import subprocess

    if subprocess.check_output(['/usr/bin/grass', '--config', 'version'], stdin=subprocess.DEVNULL).strip() != b'8.4.1':
        sys.exit(121)
    argv = ['/usr/bin/grass', '--tmp-project', manifest['grassCrs'], '--exec', *argv]
if manifest['deployment'] == 'code':
    os.chdir('/code')
    argv[0] = '/code/venv/bin/python3'
if profile:
    print(f'dsh-gis-phase dispatch {time.monotonic_ns()}', file=sys.stderr, flush=True)
os.execv(argv[0], argv)

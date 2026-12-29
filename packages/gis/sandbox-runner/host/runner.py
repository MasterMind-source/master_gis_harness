"""One host-owned transaction. EOF, including parent death, cancels uncommitted work."""
import hashlib
import json
import os
import platform
import re
from pathlib import Path
import queue
import shutil
import subprocess
import stat
import sys
import threading
import time
import uuid
from contextlib import ExitStack

sys.path.insert(0, str(Path(__file__).parent))
from scratch import Scratch, check_limits, remove_private
from thread_env import thread_env
from extension import check_payload, stage_extension
from files import (Directory, Refusal, Snapshot, WINDOWS, leaf, parts, public_bytes, public_path,
                   regular, require, stream, version, windows_private_storage)

ENV = dict(CUDA_VISIBLE_DEVICES='', NVIDIA_VISIBLE_DEVICES='void', PATH='/usr/bin:/bin', LANG='C.UTF-8', LC_ALL='C.UTF-8', HOME='/tmp', TMPDIR='/tmp',
           PROJ_NETWORK='OFF', PROJ_DATA='/usr/share/proj', QT_QPA_PLATFORM='offscreen',
           GDAL_PAM_ENABLED='NO', GDAL_DISABLE_READDIR_ON_OPEN='EMPTY_DIR',
           GDAL_CONFIG_FILE='/dev/null', GDAL_DRIVER_PATH='disable', PDAL_DRIVER_PATH='/nonexistent')


OCI_IMAGES = {'gis-oci-cpu': 'gis-oci-cpu:v7', 'gis-oci-saga': 'gis-oci-saga:v7',
              'gis-oci-gpu': 'gis-oci-gpu', 'sci': 'gis-oci-sci:v9'}
SCI_ID_BY_ARCH = {
    'amd64': 'sha256:00c655ee33eeac46d7e244388c80e5fee235b00d99c585e4e11d214f8c325f1e',
}
SCI_ID = SCI_ID_BY_ARCH['amd64']  # Legacy amd64 pin. Runtime selection uses scientific_image_id().
ENGINE_NAMES = ('docker', 'podman')
PROBE_SECONDS = 5
ENGINE_RECORD = '.oci-engine.json'
LOCAL_ENDPOINT = r'(?:unix:///[^\r\n\0]+|npipe:////\./pipe/[\w.-]+)'
MACHINE_ENDPOINT = r'ssh://[\w.-]+@(?:localhost|127\.0\.0\.1):[0-9]{1,5}/[^\s?#]+'
IMAGE_ID = r'(?:sha256:)?[a-f0-9]{64}'


class EndpointRefusal(Refusal):
    def __init__(self, code, binary):
        super().__init__(code)
        self.binary = binary


def engine_command(binding, name):
    """Validate a captured engine before using it after worker or launcher failure."""
    require(isinstance(binding, dict) and name in ENGINE_NAMES and binding.get('name') == name, 'OCI_BINDING')
    binary, endpoint, identity = (binding.get(key) for key in ('path', 'endpoint', 'identity'))
    require(isinstance(binary, str) and Path(binary).is_absolute(), 'OCI_BINDING')
    if name == 'podman' and sys.platform == 'linux':
        require(endpoint is None and identity is None, 'OCI_BINDING')
        return [binary, '--remote=false']
    require(isinstance(endpoint, str), 'OCI_BINDING')
    if re.fullmatch(LOCAL_ENDPOINT, endpoint):
        require(identity is None, 'OCI_BINDING')
        return [binary, ('--host=' if name == 'docker' else '--url=') + endpoint]
    require(name == 'podman' and re.fullmatch(MACHINE_ENDPOINT, endpoint) and
            isinstance(identity, str) and Path(identity).is_absolute(), 'OCI_BINDING')
    return [binary, '--url=' + endpoint, '--identity=' + identity]


def engine_binary(name):
    require(name in ENGINE_NAMES, 'OCI_BINDING')
    # Relative search entries would resolve differently in the launcher and its workspace child.
    for part in os.get_exec_path():
        if Path(part).is_absolute():
            binary = Path(part) / (name + '.exe' if WINDOWS else name)
            if binary.is_file() and os.access(binary, os.X_OK):
                return str(binary.resolve(strict=True))
    raise Refusal('OCI_ENGINE_MISSING')


def probe_call(argv, *, capture=True):
    return subprocess.run(argv, env=launcher_env(), stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                          stdout=subprocess.PIPE if capture else subprocess.DEVNULL, timeout=PROBE_SECONDS)


def resolve_engine(name, binary):
    endpoint = identity = None
    try:
        if name == 'docker':
            observed = probe_call([binary, 'context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'])
            if observed.returncode:
                raise EndpointRefusal('OCI_ENDPOINT_UNAVAILABLE', binary)
            endpoint = observed.stdout.decode().strip()
        elif sys.platform != 'linux':
            observed = probe_call([binary, 'system', 'connection', 'list', '--format', 'json'])
            if observed.returncode:
                raise EndpointRefusal('OCI_ENDPOINT_UNAVAILABLE', binary)
            connection, = [item for item in json.loads(observed.stdout) if item.get('Default') is True]
            endpoint, identity = connection.get('URI'), connection.get('Identity') or None
    except subprocess.TimeoutExpired as error:
        raise EndpointRefusal('OCI_PROBE_TIMEOUT', binary) from error
    except (AttributeError, OSError, TypeError, ValueError) as error:
        raise EndpointRefusal('OCI_ENDPOINT_UNAVAILABLE', binary) from error
    binding = dict(name=name, path=binary, endpoint=endpoint, identity=identity)
    try:
        engine_command(binding, name)
    except Refusal as error:
        raise EndpointRefusal('OCI_ENDPOINT_NOT_LOCAL', binary) from error
    return binding


def instance_engine(name, workspace, *, create):
    """Read or exclusively publish the engine in the launcher's private instance directory."""
    if workspace is None:
        require(create, 'OCI_BINDING')
        return resolve_engine(name, engine_binary(name))
    workspace = Path(workspace)
    require(workspace.name == 'workspace' and workspace.is_absolute(), 'OCI_BINDING')
    path = workspace.parent / ENGINE_RECORD
    with ExitStack() as stack:
        parent = Directory(stack, path.parent)
        if WINDOWS:
            windows_private_storage(dict(op='verify', kind='directory', path=str(path.parent)))
        else:
            info = parent.identity
            require(info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == 0o700, 'OCI_BINDING')

        def read():
            if WINDOWS:
                path.lstat()  # Distinguish an absent name from refused access in the private reader.
                _, _, data = windows_private_storage(dict(op='read', path=str(path), maxBytes=8192))
            else:
                file, info = parent.open(path.name)
                require(info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == 0o600, 'OCI_BINDING')
                data = file.read(8193)
            require(len(data) <= 8192, 'OCI_BINDING')
            binding = json.loads(data)
            engine_command(binding, name)
            return binding

        try:
            return read()
        except FileNotFoundError:
            if not create:
                return None
        binding = resolve_engine(name, engine_binary(name))
        data = json.dumps(binding).encode()
        if WINDOWS:
            try:
                windows_private_storage(dict(op='write', path=str(path)), data)
            except Refusal:
                return read()  # Only a verified concurrent publication can settle this attempt.
        else:
            staging = parent.held / ('.oci-engine-' + uuid.uuid4().hex)
            try:
                fd = os.open(staging, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(fd, 'wb') as file:
                    file.write(data)
                    file.flush()
                    os.fsync(file.fileno())
                try:
                    parent.commit(staging, path.name)
                except FileExistsError:
                    pass  # A concurrent owner published the binding. Use the verified winner below.
            finally:
                staging.unlink(missing_ok=True)
        return read()


def worker_engine(name):
    """Only standalone workers resolve the current default connection."""
    workspace = os.environ.get('GIS_OCI_WORKSPACE')
    binding = instance_engine(name, workspace, create=workspace is None)
    require(binding is not None, 'OCI_BINDING')
    return binding


def scientific_image_id():
    """Resolve the host's immutable scientific image before contacting the engine."""
    machine = platform.machine().lower()
    arch = {'x86_64': 'amd64', 'x64': 'amd64', 'aarch64': 'arm64'}.get(machine, machine)
    image_id = SCI_ID_BY_ARCH.get(arch)
    require(image_id is not None, 'UNSUPPORTED_ARCH_IMAGE')
    return image_id


def probe_oci(name, image, workspace, *, create=True):
    """Include the validated argv prefix for host probes only. Never publish it in readiness reports."""
    result = dict(engine=name, enginePath=None, daemonReady=False, image=OCI_IMAGES[image],
                  imagePresent=None, gdalProjReady=None, reason=None)
    reason = 'UNSUPPORTED_ARCH_IMAGE'
    try:
        expected = scientific_image_id() if image == 'sci' else None
        reason = 'OCI_BINDING'
        binding = instance_engine(name, workspace, create=create or workspace is None)
        require(binding is not None, 'OCI_BINDING')
        result['enginePath'] = binding['path']
        engine = engine_command(binding, name)
        result['engineArgs'] = engine[1:]
        reason = 'OCI_DAEMON_UNAVAILABLE'
        os_format = '{{.OSType}}' if name == 'docker' else '{{.Host.Os}}'
        info = probe_call([*engine, 'info', '--format', os_format])
        require(info.returncode == 0 and info.stdout.strip() == b'linux', reason)
        result['daemonReady'] = True
        reason = 'OCI_IMAGE_UNAVAILABLE'
        entry = probe_call([*engine, 'image', 'inspect', '--format', '{{.Id}}', result['image']])
        result['imagePresent'] = entry.returncode == 0
        image_id = entry.stdout.decode().strip()
        require(result['imagePresent'] and re.fullmatch(IMAGE_ID, image_id), reason)
        image_id = 'sha256:' + image_id.removeprefix('sha256:')
        require(image != 'sci' or image_id == expected, 'OCI_IMAGE_MISMATCH')
        reason = 'OCI_GDAL_PROJ_FAILED'
        result['gdalProjReady'] = False
        smoke_oci(engine, image, image_id, name)
        result['gdalProjReady'] = True
    except EndpointRefusal as error:
        result.update(enginePath=error.binary, reason=str(error))
    except Refusal as error:
        result['reason'] = str(error) if str(error).startswith('OCI_') else reason
    except subprocess.TimeoutExpired:
        result['reason'] = 'OCI_PROBE_TIMEOUT'
    except (OSError, ValueError, subprocess.SubprocessError):
        result['reason'] = reason
    return result


def smoke_oci(engine, image, image_id, name):
    container = 'gis-oci-probe-' + uuid.uuid4().hex
    if image == 'sci':
        python = '/usr/local/bin/python3'
        smoke = ("from rasterio.io import MemoryFile; from pyproj import Transformer;\n"
                 "with MemoryFile() as m, m.open(driver='GTiff', width=1, height=1, count=1, dtype='uint8') as ds:\n"
                 " assert ds.read(1).shape == (1, 1)\n"
                 "assert abs(Transformer.from_crs(4326,3857,always_xy=True).transform(1,0)[0]-111319.49)<0.01")
    else:
        python = 'python3'
        smoke = ("from osgeo import gdal, osr; gdal.UseExceptions(); osr.UseExceptions();\n"
                 "image=gdal.GetDriverByName('MEM').Create('',1,1); image.GetRasterBand(1).Fill(7)\n"
                 "assert image.ReadRaster() == b'\\x07'\n"
                 "src=osr.SpatialReference(); src.ImportFromEPSG(4326); src.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)\n"
                 "dst=osr.SpatialReference(); dst.ImportFromEPSG(3857)\n"
                 "assert abs(osr.CoordinateTransformation(src,dst).TransformPoint(1,0)[0]-111319.49)<0.01")
    identity = ['--userns=keep-id'] if name == 'podman' else []
    try:
        created = probe_call([*engine, 'create', '--pull=never', '--name', container, '--network=none', '--read-only',
                              '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=32', '--memory=256m',
                              '--user=1000:1000', '--env=PROJ_NETWORK=OFF', *identity, '--entrypoint=' + python,
                              image_id, '-IB', '-c', smoke], capture=False)
        require(created.returncode == 0, 'OCI_GDAL_PROJ_FAILED')
        started = probe_call([*engine, 'start', '--attach', container], capture=False)
        require(started.returncode == 0, 'OCI_GDAL_PROJ_FAILED')
        inspected = probe_call([*engine, 'inspect', '--format={{json .State}}', container])
        require(inspected.returncode == 0, 'OCI_GDAL_PROJ_FAILED')
        state = json.loads(inspected.stdout)
        require(isinstance(state, dict) and state.get('ExitCode') == 0 and state.get('Running') is False
                and state.get('OOMKilled') is False, 'OCI_GDAL_PROJ_FAILED')
    finally:
        try:
            removed = probe_call([*engine, 'rm', '-f', '-v', container], capture=False)
            if removed.returncode:
                remaining = probe_call([*engine, 'ps', '-aq', '--filter', 'name=' + container])
                require(remaining.returncode == 0 and not remaining.stdout.strip(), 'OCI_PROBE_CLEANUP_FAILED')
        except (OSError, subprocess.SubprocessError) as error:
            raise Refusal('OCI_PROBE_CLEANUP_FAILED') from error


def image_reference(engine, image):
    tag = OCI_IMAGES[image]
    if image != 'sci':
        return tag
    expected = scientific_image_id()
    try:
        record, = json.loads(control(engine, 'image', 'inspect', tag))
    except (ValueError, TypeError, OSError, subprocess.SubprocessError) as error:
        raise Refusal('IMAGE_UNAVAILABLE') from error
    require(isinstance(record, dict) and record.get('Id') == expected, 'IMAGE_MISMATCH')
    # Local builds may have no RepoDigests. Create by immutable ID even if the tag moves.
    return expected


def check_options(config):
    require(not {'env', 'environment', 'mounts', 'volumes', 'binds'}.intersection(config), 'CONFIG')
    require(not any(re.search(r'(?:^|_)(?:KEY|SECRET|PASSWORD|TOKEN)$', name, re.I) for name in config),
            'SECRET_DENIED')
    image = config.get('image', 'gis-oci-cpu')
    require(isinstance(image, str) and image in OCI_IMAGES, 'CONFIG')
    if image == 'sci':
        require(config.get('mode') == 'L1_OCI' and not config.get('deployment') and not config.get('grassCrs'), 'CONFIG')
        scientific_image_id()
    if 'extensionSnapshot' in config:
        require(image in ('gis-oci-cpu', 'sci') and not any(config.get(key) for key in
                ('deployment', 'grassCrs', 'postgis', 'artifactsOnly')), 'CONFIG')
    return check_limits(config)


def check_runtime_file(path):
    # Python environments often ship a public CA bundle.
    bundle = path.name == 'cacert.pem'
    if not bundle:
        public_path(path.name)
    if not stat.S_ISREG(path.lstat().st_mode):
        return
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as file:
        data = file.read() if bundle else file.read(4096)
        public_bytes(data)
        if bundle:
            require(b'-----BEGIN CERTIFICATE-----' in data, 'SECRET_DENIED')


def check_runtime(path):
    public_path(path)
    if path.is_file():
        check_runtime_file(path)
        return
    for base, dirs, files in os.walk(path, onerror=deny_runtime):
        require(not {'manifest.json', 'signature.json', 'payload'} <= set(dirs + files), 'PATH_DENIED')
        for name in dirs:
            public_path(name)
        for name in files:
            check_runtime_file(Path(base) / name)


def deny_runtime(error):
    raise Refusal('PATH_DENIED') from error


def worker_python(config):
    """Only a trusted CPU deployment can select an image-owned interpreter."""
    if config.get('image') == 'sci':
        return '/usr/local/bin/python3'
    deployment = config.get('deployment', {})
    venv = deployment.get('venv')
    if config['mode'] != 'L1_OCI' or venv is None:
        return config['python']
    require(config['image'] == 'gis-oci-cpu' and
            ((venv in ('time-cube', 'stat-pattern') and deployment['kind'] == 'deps') or
             (venv == 'stat-regression' and deployment['kind'] == 'runtime')), 'CONFIG')
    return f'/opt/venvs/{venv}/bin/python3'


def peer_volume(engine, socket, port, uid):
    """Only the database role's engine-local anonymous volume may supply a peer socket."""
    match = re.fullmatch(r'container:([0-9a-f]{64})/\.s\.PGSQL\.' + str(port), socket)
    require(match and 1 <= port <= 65535, 'CONFIG')
    provider, = json.loads(control(engine, 'container', 'inspect', match[1]))
    role = provider['Config']
    admin = role['User'].split(':')[0]
    require(provider['Id'] == match[1] and provider['State']['Running'] is True and
            role['Image'] in ('gis-oci-cpu', 'gis-oci-cpu:latest', OCI_IMAGES['gis-oci-cpu']) and
            admin.isdecimal() and int(admin) > 0 and int(uid) > 0 and int(admin) != int(uid), 'CONFIG')
    sockets = [m for m in provider['Mounts'] if m['Destination'] == '/pg']
    require(len(sockets) == 1 and sockets[0]['Type'] == 'volume' and sockets[0]['RW'] is True, 'CONFIG')
    volume = sockets[0]['Name']
    require(re.fullmatch('[0-9a-f]{64}', volume), 'CONFIG')
    info, = json.loads(control(engine, 'volume', 'inspect', volume))
    require(info['Name'] == volume and info['Driver'] == 'local' and not info.get('Options'), 'CONFIG')
    return volume


def pin_bytecode_cache(config, stack):
    value = config.get('pycache')
    if ('extensionSnapshot' in config or not value or config['mode'] != 'L1_BWRAP'
            or config.get('deployment', {}).get('kind') == 'code'):
        return None
    require(sys.platform == 'linux', 'BACKEND_UNAVAILABLE')
    cache = Path(value)
    require(cache.is_absolute() and cache.resolve() == cache and cache.is_dir(), 'CONFIG')
    for path in (Path(config['root']), Path(config.get('sourceRoot', config['root']))):
        require(not cache.is_relative_to(path) and not path.is_relative_to(cache), 'CONFIG')
    directory = Directory(stack, cache)
    require(directory.identity.st_uid == os.getuid() and directory.identity.st_mode & 0o077 == 0, 'CONFIG')
    check_runtime(cache)
    return directory.fd


def require_bwrap_platform():
    require(sys.platform == 'linux', 'BACKEND_UNAVAILABLE')


def bwrap_args(system):
    """Shared L1 namespace and read-only system mounts. Callers supply private data and environment."""
    return ['/usr/bin/bwrap', '--unshare-all', '--unshare-user', '--disable-userns',
            '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--ro-bind', str(system), '/usr',
            '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/sbin', '/sbin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
            '--dev', '/dev', '--proc', '/proc', '--clearenv']


def command(config, folder, name, qc, args, digest, profile=False, cache_fd=None, scratch_path=None, engine=None):
    check_options(config)
    env = ENV | thread_env(config.get('memoryBytes', 2 ** 31), config.get('cpuThreads', 1), config.get('gdalCacheMiB'))
    mounts = [(folder / 'app', '/app', True), (folder / 'input', '/input', True),
              (folder / 'output', '/output', qc)]
    if config['mode'] != 'L1_BWRAP' or config.get('deployment', {}).get('kind') not in ('wheels', 'code'):
        mounts.append((scratch_path or folder / 'tmp', '/tmp', False))
    if 'extensionSnapshot' in config:
        mounts.append((folder / 'extension', '/extension', True))
    python = '/usr/local/bin/python3' if config.get('image') == 'sci' else '/usr/bin/python3'
    require(re.fullmatch(r'/usr/bin/python3(?:\.\d+)?', config['python']), 'CONFIG')
    require(all(re.fullmatch(r'--[a-z][a-z0-9-]*|[0-9]{1,10}|plan|verify', arg) and arg != '--privileged' for arg in args), 'CONFIG')
    peer = config.get('postgis')
    options = ['-I', '-B']
    if profile:
        options.extend(['-X', 'gis_phase_timing'])
    worker = ['/app/consumer.py', digest, *args]
    if config['mode'] == 'L1_BWRAP':
        require_bwrap_platform()
        deployment = config.get('deployment')
        kind = deployment['kind'] if deployment else None
        system = Path('/usr')
        if deployment:
            root = Path(deployment['root'])
            require(root.is_absolute() and root.resolve(strict=True) == root and root != Path('/'), 'CONFIG')
        if kind in ('wheels', 'code'):
            profile = json.loads((folder / 'app/backend-profile.json').read_bytes())
            limits = profile.get('limits') if isinstance(profile, dict) else None
            require(isinstance(limits, dict), 'CONFIG')
            temporary = limits.get('privateTmpBytes' if kind == 'wheels' else 'tmpBytes')
            ceiling = 384000000 if kind == 'wheels' else 50331648
            require(type(temporary) is int and 0 < temporary <= ceiling, 'CONFIG')
        if kind == 'code':
            system = root / 'usr'
            require(system.is_dir() and system.resolve() == system, 'CONFIG')
            for relative in ('code', 'etc/alternatives', 'etc/fonts'):
                tree = root / relative
                require(tree.is_dir() and tree.resolve() == tree, 'CONFIG')
                mounts.append((tree, '/' + relative, True))
            scratch = limits.get('scratchBytes')
            require(type(scratch) is int and 0 < scratch <= 16777216, 'CONFIG')
        argv = bwrap_args(system)
        if kind in ('wheels', 'code'):
            argv.extend(['--size', str(temporary), '--tmpfs', '/tmp'])
        if kind == 'code':
            argv.extend(['--size', str(scratch), '--tmpfs', '/tmp/datasets'])
        else:
            argv.extend(['--ro-bind-try', '/etc/ld.so.cache', '/etc/ld.so.cache', '--ro-bind-try', '/etc/fonts', '/etc/fonts'])
        if deployment and kind != 'code':
            if kind == 'whitebox':
                require(root.is_file(), 'CONFIG')
                mounts.extend([(root, '/wbt/bin/whitebox_tools', True),
                               (folder / 'app/settings.json', '/wbt/bin/settings.json', True)])
            elif kind in ('approved', 'saga'):
                for relative in deployment['files']:
                    path = root.joinpath(*parts(relative))
                    require(path.resolve(strict=True) == path and path.is_file(), 'CONFIG')
                    mounts.append((path, '/' + kind + '/' + relative, True))
            else:
                require(kind in ('deps', 'wheels', 'runtime', 'otb') and root.is_dir(), 'CONFIG')
                mounts.append((root, '/' + kind, True))
        if peer:
            socket = Path(peer['socket'])
            require(socket.is_absolute() and socket.resolve() == socket and stat.S_ISSOCK(socket.lstat().st_mode)
                    and socket.name == '.s.PGSQL.' + str(peer['port']), 'CONFIG')
            mounts.append((socket, '/pg/' + socket.name, True))
        if cache_fd is not None:
            argv.extend(['--ro-bind-fd', str(cache_fd), '/pycache'])
            options.extend(['-X', 'pycache_prefix=/pycache'])
        if kind == 'code':
            check_runtime(system)
        for path, target, readonly in mounts:
            if target not in ('/input', '/output', '/app', '/extension', '/tmp') and not target.startswith('/pg/'):
                check_runtime(path)
            argv.extend(['--ro-bind' if readonly else '--bind', str(path), target])
        for key, value in env.items():
            argv.extend(['--setenv', key, value])
        return [*argv, '--remount-ro', '/', '--chdir', '/tmp', '--', python, *options, *worker]
    require(config['mode'] == 'L1_OCI' and config['engine'] in ('docker', 'podman'), 'CONFIG')
    memory = config['memoryBytes']
    require(type(memory) is int and memory > 0, 'CONFIG')
    uid, gid = (os.getuid(), os.getgid()) if hasattr(os, 'getuid') else (1000, 1000)
    require(uid > 0 and gid > 0, 'OCI_NON_ROOT_REQUIRED')
    engine = config['engine'] if engine is None else engine
    argv = [*(engine if isinstance(engine, list) else [engine]), 'create', '--pull=never', '--name', name, '-i', '--network=none',
            '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=128',
            f'--memory={memory}', f'--memory-swap={memory}', '--user', f'{uid}:{gid}', '--workdir=/tmp',
            '--entrypoint=' + python]
    if config['engine'] == 'podman':
        argv.append('--userns=keep-id')
    if peer:
        require(config['image'] == 'gis-oci-cpu', 'CONFIG')
        volume = peer_volume(engine, peer['socket'], peer['port'], str(uid))
        argv.append(f'--mount=type=volume,src={volume},dst=/pg,readonly,volume-nocopy')
    for path, target, readonly in mounts:
        require(not any(c in str(path) for c in ',"\r\n') and 'docker.sock' not in str(path))
        if sys.platform == 'linux':
            # Relabel only this task's new private directories on SELinux hosts.
            require(':' not in str(path))
            argv.append(f'--volume={path}:{target}:' + ('ro,Z' if readonly else 'rw,Z'))
        else:
            argv.append(f'--mount=type=bind,src={path},dst={target}' + (',readonly' if readonly else ''))
    argv.extend(f'--env={key}={value}' for key, value in env.items())
    return [*argv, image_reference(engine, config['image']), *options, *worker]


def launcher_env():
    return {key: os.environ[key] for key in ('PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'TEMP', 'TMP',
            'XDG_RUNTIME_DIR', 'LOCALAPPDATA', 'APPDATA') if key in os.environ}


def control(engine, *args):
    require(isinstance(engine, list) and engine and Path(engine[0]).is_absolute(), 'OCI_BINDING')
    result = subprocess.run([*engine, *args], env=launcher_env(), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=15, check=True)
    return result.stdout.strip()


def remove_container(engine, name):
    try:
        control(engine, 'rm', '-f', '-v', name)
    except subprocess.CalledProcessError:
        if control(engine, 'ps', '-aq', '--filter', 'name=' + name):
            raise Refusal('CLEANUP_FAILED')


DIAGNOSTIC_VALUES = (
    'Geometry', 'Point', 'MultiPoint', 'LineString', 'MultiLineString', 'Polygon', 'MultiPolygon',
    'GeometryCollection', 'Unknown', 'None', 'Integer', 'Integer64', 'Real', 'String', 'Date', 'DateTime',
    'Projected', 'Geographic', 'Success', 'Canceled', 'MemoryError', 'FileError', 'PrintError', 'SvgLayerError',
    'IteratorError',
)
DIAGNOSTIC_SCHEMA = {
    'code': (
        'INVALID_INPUT', 'INVALID_LAYER', 'HETEROGENEOUS_GEOMETRY', 'INVALID_GEOMETRY', 'UNSUPPORTED_GEOMETRY',
        'CRS_MISSING', 'CRS_MISMATCH', 'UNSUPPORTED_CRS', 'CRS_GEOGRAPHIC_UNSUPPORTED',
        'FIELD_CONFLICT', 'FIELD_MISSING', 'SCHEMA_INVALID', 'SCHEMA_MISMATCH', 'TOPOLOGY_INVALID',
        'INVALID_LAYOUT', 'LAYOUT_OVERFLOW', 'INVALID_STYLE', 'INVALID_LABELING', 'INVALID_ATLAS', 'INVALID_QPT',
        'TOPOLOGY_FAILED', 'QC_FAILED', 'OUTPUT_QC_FAILED', 'LAYOUT_FAILED', 'EXPORT_FAILED',
        'CARTOGRAPHY_FAILED', 'ATLAS_FAILED', 'RENDER_FAILED', 'STYLE_FAILED', 'LABELING_FAILED', 'COMPLIANCE_FAILED',
        'FONT_UNAVAILABLE', 'GEOPDF_UNAVAILABLE', 'BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'RUNTIME_FAILED',
        'PROCESS_FAILED', 'RESOURCE_LIMIT', 'TIMEOUT',
    ),
    'phase': ('preflight', 'input', 'execute', 'layout', 'export'),
    'reason': (
        'MISSING', 'EMPTY', 'INVALID', 'UNSUPPORTED', 'MISMATCH', 'CONFLICT', 'DUPLICATE', 'RESERVED',
        'MIXED_TYPES', 'MIXED_FAMILIES', 'GEOMETRY_COLLECTION', 'INVALID_TYPE', 'NULL_GEOMETRY', 'EMPTY_GEOMETRY',
        'SELF_INTERSECTION', 'REPAIR_FAILED', 'MISSING_GRID', 'TYPE_MISMATCH', 'RULE_VIOLATION',
        'OVERLAP', 'GAP', 'LEGEND_OVERFLOW', 'SCALE_BAR_OVERFLOW', 'EXPORT_RESULT', 'READ_FAILED',
        'WRITE_FAILED', 'UNAVAILABLE', 'LIMIT_EXCEEDED', 'NONZERO_EXIT', 'FAILED',
    ),
    'fieldRole': ('geometry', 'crs', 'attribute', 'lineage', 'output', 'layer'),
    'expected': DIAGNOSTIC_VALUES,
    'actual': DIAGNOSTIC_VALUES,
    'featureOrdinal': 2_147_483_647,
    'actualMm': 1_000_000,
    'availableMm': 1_000_000,
    'exitCode': 255,
}


class WorkerRefusal(Refusal):
    """Only structured worker failures use the object-valued error channel."""

    def __init__(self, diagnostic):
        super().__init__(diagnostic['code'])
        self.diagnostic = diagnostic


def parse_worker_diagnostic(stdout):
    """Accept one bounded JSON error envelope. No worker text survives a malformed reply."""
    def unique_fields(pairs):
        fields = dict(pairs)
        if len(fields) != len(pairs):
            raise ValueError('duplicate key')
        return fields

    if len(stdout) > 4096:
        return None
    try:
        reply = json.loads(stdout.decode('utf-8'), object_pairs_hook=unique_fields)
    except (ValueError, RecursionError):
        return None
    if not isinstance(reply, dict) or reply.keys() != {'error'}:
        return None
    fields = reply['error']
    if not isinstance(fields, dict) or not {'code', 'phase', 'reason'} <= fields.keys():
        return None
    for key, value in fields.items():
        rule = DIAGNOSTIC_SCHEMA.get(key)
        if isinstance(rule, int):
            if type(value) is not int or not 0 <= value <= rule:
                return None
        elif not rule or not isinstance(value, str) or value not in rule:
            return None
    return fields


def execute(argv, payload, maximum, check, timings=None, start=None, cache_fd=None):
    stderr = subprocess.PIPE if timings is not None else subprocess.DEVNULL
    fds = () if cache_fd is None else (cache_fd,)
    with subprocess.Popen(argv, env=launcher_env(), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=stderr, pass_fds=fds) as child:
        chunks = []
        marks = {}

        def read_marks():
            while line := child.stderr.readline(256):
                match = re.fullmatch(rb'dsh-gis-phase (boot|dispatch|ready) ([0-9]{1,20})\n', line)
                if match and match[1] not in marks:
                    marks[match[1]] = (int(match[2]), time.monotonic_ns())

        def write():
            try:
                child.stdin.write(json.dumps(payload).encode())
                child.stdin.close()
            except BrokenPipeError:
                pass  # Early exits are reported through the child status.

        def read():
            chunks.append(child.stdout.read(maximum + 1))

        reader = threading.Thread(target=read)
        writer = threading.Thread(target=write)
        reader.start()
        writer.start()
        observer = threading.Thread(target=read_marks) if timings is not None else None
        if observer:
            observer.start()
        try:
            while child.poll() is None:
                check()
                require(not chunks or len(chunks[0]) <= maximum, 'OUTPUT_LIMIT')
                try:
                    child.wait(.04)
                except subprocess.TimeoutExpired:
                    continue
        finally:
            if child.poll() is None:
                child.kill()
            child.wait()
            end = time.monotonic_ns() if observer else None
            reader.join()
            writer.join()
            if observer:
                observer.join()
        if observer and b'boot' in marks and b'dispatch' in marks:
            boot, observed_boot = marks[b'boot']
            ready, observed_ready = marks.get(b'ready', marks[b'dispatch'])
            timings['sandbox_spawn'] = (observed_boot - start) / 1e6
            timings['python_boot_import'] = max(0, ready - boot) / 1e6
            timings['worker_execute'] = max(0, end - observed_ready) / 1e6
        check()
        require(chunks and len(chunks[0]) <= maximum, 'OUTPUT_LIMIT')
        if child.returncode:
            diagnostic = parse_worker_diagnostic(chunks[0])
            if diagnostic is not None:
                raise WorkerRefusal(diagnostic)
            raise Refusal({120: 'DISK_FULL', 121: 'INPUT_CHANGED'}.get(child.returncode, 'PROCESS_FAILED'))
        return chunks[0].decode()


def output_files(directory, groups):
    for path in directory.iterdir():
        name = leaf(path.name)
        if name in groups:
            group = groups[name]
            group.check()
            for item in group.held.iterdir():
                yield name + '/' + leaf(item.name), item
        else:
            yield name, path
    for group in groups.values():
        group.check()


def scan(directory, budget, check, sync=False, groups=None):
    records = {}
    for name, path in output_files(directory, groups or {}):
        info = path.lstat()
        regular(info)
        require(0 < info.st_size <= budget, 'BUDGET_EXCEEDED')
        flags = os.O_RDWR if sync else os.O_RDONLY
        if not WINDOWS:
            flags |= os.O_NOFOLLOW | os.O_NONBLOCK
        with os.fdopen(os.open(path, flags), 'rb+' if sync else 'rb') as file:
            require(os.path.samestat(info, os.fstat(file.fileno())), 'OUTPUT_CHANGED')
            entry = stream(file, budget, check)
            if sync:
                os.fsync(file.fileno())
            require(version(info) == version(os.fstat(file.fileno())), 'OUTPUT_CHANGED')
        budget -= entry['bytes']
        records[name] = dict(**entry, device=info.st_dev, inode=info.st_ino)
        if sync:
            records[name]['version'] = version(info)
    return records


def hashes(entries):
    return {key: value['sha256'] for key, value in entries.items()}


class Transaction:
    def __init__(self, config, stack, check):
        self.address, self.quota = check_options(config)
        self.config, self.check = config, check
        self.binding = None
        self.engine = None
        if config['mode'] == 'L1_OCI':
            require(not hasattr(os, 'getuid') or (os.getuid() > 0 and os.getgid() > 0), 'OCI_NON_ROOT_REQUIRED')
            self.binding = worker_engine(config['engine'])
            self.engine = engine_command(self.binding, config['engine'])
        self.cache_fd = pin_bytecode_cache(config, stack)
        root = Path(config['root'])
        self.dest = config.get('destination')
        self.groups = {}
        folders = set()
        parents = []
        if self.dest:
            *parents, self.name = parts(self.dest['path'])
            files = self.dest['files']
            if config.get('artifactsOnly') and self.dest['directory']:
                for name in files:
                    components = parts(name)
                    require(len(components) <= 2, 'CONFIG')
                    if len(components) == 2:
                        folders.add(components[0])
            else:
                for name in files:
                    leaf(name)
            require((files or config.get('workspace') and self.dest['directory']) and (self.dest['directory'] or len(files) == 1)
                    and len({name.casefold() for name in [*files, *folders]}) == len(files) + len(folders), 'CONFIG')
        self.parent = Directory(stack, root.joinpath(*parents))
        if self.dest:
            require(not os.path.lexists(self.parent.held / self.name), 'OUTPUT_EXISTS')
        self.reserve = config['outputBytes'] + 16 * 1024 * 1024
        self.folder = self.parent.path / ('.gis-task-' + uuid.uuid4().hex)
        self.pinned = self.parent.held / self.folder.name
        self.pinned.mkdir(mode=0o700)
        self.identity = self.pinned.lstat()
        stack.callback(self.cleanup)
        self.stage = Directory(stack, self.folder)
        require(os.path.samestat(self.identity, self.stage.identity), 'PATH_CHANGED')
        claim = dict(folder=str(self.folder), device=str(self.identity.st_dev), inode=str(self.identity.st_ino),
                     ociEngine=self.binding)
        if not config.get('artifactsOnly'):
            self.scratch = Scratch(stack, self.stage, self.quota)
            if self.scratch.parent is not self.stage:
                claim['scratch'] = self.scratch.claim
        reply(claim=claim)
        self.input, self.output, self.app = (self.stage.held / sub for sub in ('input', 'output', 'app'))
        for path in (self.input, self.output, self.app):
            path.mkdir(mode=0o700)
        self.mounts = {path: path.lstat() for path in (self.input, self.output, self.app)}
        self.group_handles = stack.enter_context(ExitStack())
        for folder in folders:
            (self.output / folder).mkdir(mode=0o700)
            self.groups[folder] = Directory(self.group_handles, self.folder / 'output' / folder)
        self.snapshot = Snapshot(stack, Path(config.get('sourceRoot', root)), self.input, config['inputs'],
                                 config['inputBytes'], self.reserve, check)
        if 'extensionSnapshot' in config:
            target = self.stage.held / 'extension'
            self.extension_tree, self.extension_hashes = stage_extension(config, target, self.reserve, check)
            self.mounts[target] = target.lstat()
        assets = [('backend.py', Path(config['worker'])), ('consumer.py', Path(__file__).with_name('consumer.py')),
                  ('sandbox_guard.py', Path(__file__).with_name('guard.py'))]
        for resource in config.get('resources', []):
            path = Path(resource)
            require(path.suffix in ('.py', '.json', '.conf', '.lock') and path.is_absolute(), 'CONFIG')
            aliases = {'backend.py': 'operation.py', 'backend-cgal60.json': 'backend-profile.json'}
            assets.append((aliases.get(path.name, leaf(path.name)), path))
        self.assets = {}
        for name, source in assets:
            require(name not in self.assets and name != 'manifest.json', 'CONFIG')
            public_path(source.resolve())
            require(source.is_file() and not source.is_symlink())
            data = source.read_bytes()
            public_bytes(data)
            self.assets[name] = hashlib.sha256(data).hexdigest()
            (self.app / name).write_bytes(data)
        self.sealed = None
        self.outputs = {} if config.get('artifactsOnly') else None

    def cleanup(self):
        try:
            require(os.path.samestat(self.identity, self.pinned.lstat()), 'CLEANUP_FAILED')
            shutil.rmtree(self.pinned)
        except OSError as error:
            raise Refusal('CLEANUP_FAILED') from error

    def verify(self):
        self.parent.check()
        self.stage.check()
        for path, info in self.mounts.items():
            require(os.path.samestat(info, path.lstat()), 'PATH_CHANGED')
        self.snapshot.verify()

    def run(self, message):
        cfg = self.config
        profile = cfg.get('profile') and message.get('profile') and self.outputs is None
        timings = {} if profile else None
        start = time.monotonic_ns() if profile else None
        self.verify()
        qc = self.outputs is not None
        if not qc:
            require(not any(self.output.iterdir()), 'OUTPUT_CHANGED')
            self.sealed = hashes(self.snapshot.entries)
            for name, digest in message['generated'].items():
                require(name not in self.sealed)
                public_path(leaf(name))
                self.sealed[name] = digest
            paths = [p for p in self.input.rglob('*') if not p.is_dir() or p.is_symlink()]
            require({p.relative_to(self.input).as_posix() for p in paths} == self.sealed.keys(), 'INPUT_CHANGED')
            total = 0
            for path in paths:
                info = path.lstat()
                require(path.is_file() and not path.is_symlink() and info.st_size > 0)
                if path.name in message['generated'] and path.parent == self.input:
                    with path.open('rb') as file:
                        stream(file, cfg['inputBytes'], self.check, public=True)
                total += info.st_size
            require(total <= cfg['inputBytes'], 'BUDGET_EXCEEDED')
        manifest = {'/input': self.sealed}
        if 'extensionSnapshot' in cfg:
            check_payload(self.folder / 'extension', self.extension_tree, self.check)
            manifest['/extension'] = self.extension_hashes
        if qc:
            manifest['/output'] = hashes(self.outputs)
        oci = cfg['mode'] == 'L1_OCI'
        require(not message.get('readback') or qc, 'INVALID_PHASE')
        frozen = json.dumps(dict(files=manifest, reserve=self.reserve, oci=oci, sci=cfg['image'] == 'sci', assets=self.assets,
            workspace=cfg.get('workspace'), cwd=cfg.get('cwd'), grassCrs=cfg.get('grassCrs'), readback=message.get('readback'),
            checks=cfg.get('checks', {}), deployment=cfg.get('deployment', {}).get('kind'),
            outputBytes=cfg['outputBytes'], stagingBytes=self.quota, nativeAddressSpaceBytes=self.address,
            python=worker_python(cfg))).encode()
        (self.app / 'manifest.json').write_bytes(frozen)
        name = self.folder.name[1:]
        with self.scratch.invocation(self.output, cfg['outputBytes'], self.check, cfg.get('workspace')) as (scratch_path, monitor):
            argv = command(cfg, self.folder, name, qc, message['args'], hashlib.sha256(frozen).hexdigest(),
                           profile, self.cache_fd, scratch_path, self.engine)
            engine = self.engine
            require(shutil.disk_usage(self.pinned).free >= self.reserve, 'DISK_FULL')
            try:
                if oci:
                    control(engine, *argv[len(engine):])
                    argv = [*engine, 'start', '-a', '-i', name]
                self.check()
                stdout = execute(argv, message['request'], cfg['stdoutBytes'], monitor, timings, start, self.cache_fd)
                settle = time.monotonic_ns() if profile else None
                if oci:
                    state = json.loads(control(engine, 'inspect', '--format={{json .State}}', name))
                    require(state.get('ExitCode') == 0 and state.get('OOMKilled') is False
                            and state.get('Running') is False, 'PROCESS_FAILED')
            finally:
                if oci:
                    try:
                        remove_container(engine, name)
                    except (OSError, subprocess.SubprocessError) as error:
                        raise Refusal('CLEANUP_FAILED') from error
        self.verify()
        records = scan(self.output, cfg['outputBytes'], self.check)
        if qc:
            require(records == self.outputs, 'OUTPUT_CHANGED')
        self.outputs = records
        reply = dict(stdout=stdout, outputs=records)
        if cfg['image'] == 'sci':
            reply['imageDigest'] = scientific_image_id()
        if profile:
            timings['output_scan'] = (time.monotonic_ns() - settle) / 1e6
            reply['timings'] = timings
        return reply

    def validate(self, expected):
        require(self.dest and self.outputs is not None and set(self.dest['files']) == expected.keys(), 'OUTPUT_QC_FAILED')
        self.verify()
        current = scan(self.output, self.config['outputBytes'], self.check, True, self.groups)
        require(hashes(current) == expected, 'OUTPUT_CHANGED')
        self.validated = {name: entry.pop('version') for name, entry in current.items()}
        for name in current.keys() & self.outputs.keys():
            require(current[name] == self.outputs[name], 'OUTPUT_CHANGED')
        if self.dest['directory'] and not WINDOWS:
            for group in self.groups.values():
                os.fsync(group.fd)
            fd = os.open(self.output, os.O_DIRECTORY | os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)

    def commit(self):
        self.verify()
        require({name: version(path.lstat()) for name, path in output_files(self.output, self.groups)} == self.validated, 'OUTPUT_CHANGED')
        source = self.output if sys.platform == 'linux' else self.folder / 'output'
        if not self.dest['directory']:
            source /= leaf(self.dest['files'][0])
        self.check()
        identity = source.lstat()
        if WINDOWS:
            self.group_handles.close()
        self.parent.commit(source, self.name)
        try:
            require(os.path.samestat(identity, (self.parent.held / self.name).lstat()), 'PUBLICATION_UNKNOWN')
        except OSError as error:
            raise Refusal('PUBLICATION_UNKNOWN') from error


def reply(**data):
    print(json.dumps(data), flush=True)


def recover():
    # The live Node owner holds this claim outside staging if its helper dies.
    claim = json.load(sys.stdin)
    folder = Path(claim['folder'])
    require(re.fullmatch(r'\.gis-task-[0-9a-f]{32}', folder.name))
    if claim['mode'] == 'L1_OCI':
        remove_container(engine_command(claim['ociEngine'], claim['engine']), folder.name[1:])
    with ExitStack() as stack:
        if 'scratch' in claim:
            scratch = Directory(stack, Path('/var/tmp')).held / (folder.name + '-scratch')
            if os.path.lexists(scratch):
                info = scratch.lstat()
                require(dict(device=str(info.st_dev), inode=str(info.st_ino)) == claim['scratch'])
                remove_private(scratch, info)
        parent = Directory(stack, folder.parent)
        path = parent.held / folder.name
        if os.path.lexists(path):
            info = path.lstat()
            require(str(info.st_dev) == claim['device'] and str(info.st_ino) == claim['inode'])
            shutil.rmtree(path)


def main():
    cancelled = threading.Event()
    messages = queue.Queue()

    def listen():
        buffer = b''
        while chunk := os.read(0, 65536):
            buffer += chunk
            while b'\n' in buffer:
                line, buffer = buffer.split(b'\n', 1)
                messages.put(line)
        cancelled.set()
        messages.put(None)

    def check():
        require(not cancelled.is_set(), 'CANCELLED')

    def receive():
        line = messages.get()
        check()
        return json.loads(line)

    threading.Thread(target=listen, daemon=True).start()
    with ExitStack() as stack:
        job = Transaction(receive(), stack, check)
        folder = Path(f'/proc/{os.getpid()}/fd/{job.stage.fd}') if sys.platform == 'linux' else job.folder
        groups = {name: str(Path(f'/proc/{os.getpid()}/fd/{group.fd}') if sys.platform == 'linux' else group.path)
                  for name, group in job.groups.items()}
        reply(folder=str(folder), inputs=job.snapshot.entries, groups=groups)
        while True:
            message = receive()
            if message['op'] == 'run':
                reply(**job.run(message))
            elif message['op'] == 'sourceHashes':
                reply(**job.snapshot.source_hashes())
            elif message['op'] == 'validate':
                if job.dest and not job.dest['files']:
                    files = message['files']
                    require(files and len({leaf(n).casefold() for n in files}) == len(files), 'OUTPUT_QC_FAILED')
                    job.dest['files'] = files
                job.validate(message['expected'])
                reply(ready=True)
                require(receive()['op'] == 'commit', 'INVALID_PHASE')
                job.commit()
                break
            else:
                require(message['op'] == 'close' and not job.dest, 'INVALID_PHASE')
                job.verify()
                break
    reply(done=True)


if __name__ == '__main__':
    if len(sys.argv) in (4, 5) and sys.argv[1] in ('--oci-probe', '--oci-check', '--oci-refresh'):
        _, _, name, image, *workspace = sys.argv
        if name not in ENGINE_NAMES or image not in OCI_IMAGES:
            sys.exit(2)
        report = probe_oci(name, image, next(iter(workspace), None), create=sys.argv[1] == '--oci-probe')
        if sys.argv[1] == '--oci-check':
            report.pop('engineArgs', None)
        print(json.dumps(report))
        sys.exit(0)
    if sys.argv[1:2] == ['--oci-binding'] and len(sys.argv) in (3, 4):
        try:
            name, *workspace = sys.argv[2:]
            binding = instance_engine(name, next(iter(workspace), None), create=not workspace)
            print(json.dumps(None if binding is None else engine_command(binding, name)))
        except (OSError, ValueError, Refusal):
            sys.exit(1)
        sys.exit(0)
    if sys.argv[1:] == ['--recover']:
        recover()
        sys.exit(0)
    try:
        main()
    except WorkerRefusal as error:
        reply(error=error.diagnostic)
    except Refusal as error:
        reply(error=str(error))
    except FileExistsError:
        reply(error='OUTPUT_EXISTS')
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        reply(error='PATH_DENIED' if isinstance(error, OSError) else 'PROCESS_FAILED')

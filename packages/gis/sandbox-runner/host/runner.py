"""One host-owned transaction. EOF, including parent death, cancels uncommitted work."""
import hashlib
import json
import os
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
                   regular, require, stream, version)

ENV = dict(CUDA_VISIBLE_DEVICES='', NVIDIA_VISIBLE_DEVICES='void', PATH='/usr/bin:/bin', LANG='C.UTF-8', LC_ALL='C.UTF-8', HOME='/tmp', TMPDIR='/tmp',
           PROJ_NETWORK='OFF', PROJ_DATA='/usr/share/proj', QT_QPA_PLATFORM='offscreen',
           GDAL_PAM_ENABLED='NO', GDAL_DISABLE_READDIR_ON_OPEN='EMPTY_DIR',
           GDAL_CONFIG_FILE='/dev/null', GDAL_DRIVER_PATH='disable', PDAL_DRIVER_PATH='/nonexistent')


OCI_IMAGES = {'gis-oci-cpu': 'gis-oci-cpu:v7', 'gis-oci-saga': 'gis-oci-saga:v7',
              'gis-oci-gpu': 'gis-oci-gpu', 'sci': 'gis-oci-sci:v9'}
SCI_ID = 'sha256:00c655ee33eeac46d7e244388c80e5fee235b00d99c585e4e11d214f8c325f1e'


def image_reference(engine, image):
    tag = OCI_IMAGES[image]
    if image != 'sci':
        return tag
    try:
        record, = json.loads(control(engine, 'image', 'inspect', tag))
    except (ValueError, TypeError, OSError, subprocess.SubprocessError) as error:
        raise Refusal('IMAGE_UNAVAILABLE') from error
    require(isinstance(record, dict) and record.get('Id') == SCI_ID, 'IMAGE_MISMATCH')
    # Local builds may have no RepoDigests. Create by immutable ID even if the tag moves.
    return SCI_ID


def check_options(config):
    limits = check_limits(config)
    require(not {'env', 'environment', 'mounts', 'volumes', 'binds'}.intersection(config), 'CONFIG')
    require(not any(re.search(r'(?:^|_)(?:KEY|SECRET|PASSWORD|TOKEN)$', name, re.I) for name in config),
            'SECRET_DENIED')
    image = config.get('image', 'gis-oci-cpu')
    require(isinstance(image, str) and image in OCI_IMAGES, 'CONFIG')
    if image == 'sci':
        require(config['mode'] == 'L1_OCI' and not config.get('deployment') and not config.get('grassCrs'), 'CONFIG')
    if 'extensionSnapshot' in config:
        require(image in ('gis-oci-cpu', 'sci') and not any(config.get(key) for key in
                ('deployment', 'grassCrs', 'postgis', 'artifactsOnly')), 'CONFIG')
    return limits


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


def command(config, folder, name, qc, args, digest, profile=False, cache_fd=None, scratch_path=None):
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
        require(sys.platform == 'linux', 'BACKEND_UNAVAILABLE')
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
        argv = ['/usr/bin/bwrap', '--unshare-all', '--unshare-user', '--disable-userns',
                '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--ro-bind', str(system), '/usr',
                '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/sbin', '/sbin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
                '--dev', '/dev', '--proc', '/proc', '--clearenv']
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
    argv = [config['engine'], 'create', '--pull=never', '--name', name, '-i', '--network=none',
            '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=128',
            f'--memory={memory}', f'--memory-swap={memory}', '--user', f'{uid}:{gid}', '--workdir=/tmp',
            '--entrypoint=' + python]
    if config['engine'] == 'podman':
        argv.append('--userns=keep-id')
    if peer:
        require(config['image'] == 'gis-oci-cpu', 'CONFIG')
        volume = peer_volume(config['engine'], peer['socket'], peer['port'], str(uid))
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
    return [*argv, image_reference(config['engine'], config['image']), *options, *worker]


def launcher_env():
    return {key: os.environ[key] for key in ('PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'TEMP', 'TMP',
            'XDG_RUNTIME_DIR', 'LOCALAPPDATA', 'APPDATA') if key in os.environ}


def control(engine, *args):
    result = subprocess.run([engine, *args], env=launcher_env(), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=15, check=True)
    return result.stdout.strip()


def remove_container(engine, name):
    try:
        control(engine, 'rm', '-f', '-v', name)
    except subprocess.CalledProcessError:
        if control(engine, 'ps', '-aq', '--filter', 'name=' + name):
            raise Refusal('CLEANUP_FAILED')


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
            try:
                error = json.loads(chunks[0])['error']
                if (isinstance(error, dict) and isinstance(error.get('code'), str)
                        and re.fullmatch('[A-Z_]{1,48}', error['code'])):
                    raise Refusal(error['code'])
            except (ValueError, TypeError, KeyError):
                pass  # A killed or failed process need not emit a JSON diagnostic.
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
        claim = dict(folder=str(self.folder), device=str(self.identity.st_dev), inode=str(self.identity.st_ino))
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
                           profile, self.cache_fd, scratch_path)
            engine = cfg['engine']
            require(shutil.disk_usage(self.pinned).free >= self.reserve, 'DISK_FULL')
            try:
                if oci:
                    control(*argv)
                    argv = [engine, 'start', '-a', '-i', name]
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
            reply['imageDigest'] = SCI_ID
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
        require(claim['engine'] in ('docker', 'podman'))
        remove_container(claim['engine'], folder.name[1:])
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
    if sys.argv[1:] == ['--recover']:
        recover()
        sys.exit(0)
    try:
        main()
    except Refusal as error:
        reply(error=str(error))
    except FileExistsError:
        reply(error='OUTPUT_EXISTS')
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        reply(error='PATH_DENIED' if isinstance(error, OSError) else 'PROCESS_FAILED')

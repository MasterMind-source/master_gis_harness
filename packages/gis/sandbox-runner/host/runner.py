"""One host-owned transaction. EOF, including parent death, cancels uncommitted work."""
import hashlib
import json
import os
import re
from pathlib import Path
import queue
import shutil
import subprocess
import sys
import threading
import uuid
from contextlib import ExitStack

sys.path.insert(0, str(Path(__file__).parent))
from files import Directory, Refusal, Snapshot, WINDOWS, leaf, parts, regular, require, stream, version

ENV = dict(PATH='/usr/bin:/bin', LANG='C.UTF-8', LC_ALL='C.UTF-8', HOME='/tmp', TMPDIR='/tmp',
           PROJ_NETWORK='OFF', PROJ_DATA='/usr/share/proj', QT_QPA_PLATFORM='offscreen',
           GDAL_PAM_ENABLED='NO', GDAL_DISABLE_READDIR_ON_OPEN='EMPTY_DIR',
           GDAL_CONFIG_FILE='/dev/null', GDAL_DRIVER_PATH='disable', PDAL_DRIVER_PATH='/nonexistent',
           OMP_NUM_THREADS='1', OPENBLAS_NUM_THREADS='1')


def command(config, folder, name, qc, args, digest):
    mounts = [(folder / 'app', '/app', True), (folder / 'input', '/input', True),
              (folder / 'output', '/output', qc)]
    python = '/usr/bin/python3'
    require(re.fullmatch(r'/usr/bin/python3(?:\.\d+)?', config['python']), 'CONFIG')
    require(all(re.fullmatch(r'--[a-z][a-z0-9-]*', arg) and arg != '--privileged' for arg in args), 'CONFIG')
    worker = ['-I', '-B', '/app/consumer.py', digest, *args]
    if config['mode'] == 'L1_BWRAP':
        require(sys.platform == 'linux', 'BACKEND_UNAVAILABLE')
        argv = ['/usr/bin/bwrap', '--unshare-all', '--unshare-user', '--disable-userns',
                '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--ro-bind', '/usr', '/usr',
                '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/sbin', '/sbin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
                '--ro-bind-try', '/etc/ld.so.cache', '/etc/ld.so.cache', '--ro-bind-try', '/etc/fonts', '/etc/fonts',
                '--dev', '/dev', '--proc', '/proc', '--size', '67108864', '--tmpfs', '/tmp', '--clearenv']
        for path, target, readonly in mounts:
            argv.extend(['--ro-bind' if readonly else '--bind', str(path), target])
        for key, value in ENV.items():
            argv.extend(['--setenv', key, value])
        return [*argv, '--remount-ro', '/', '--chdir', '/tmp', '--', python, *worker]
    require(config['mode'] == 'L1_OCI' and config['engine'] in ('docker', 'podman'), 'CONFIG')
    require(config['image'] in ('gis-oci-cpu', 'gis-oci-saga', 'gis-oci-gpu'), 'CONFIG')
    memory = config['memoryBytes']
    require(type(memory) is int and memory > 0, 'CONFIG')
    uid = f'{os.getuid()}:{os.getgid()}' if hasattr(os, 'getuid') else '1000:1000'
    argv = [config['engine'], 'create', '--pull=never', '--name', name, '-i', '--network=none',
            '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=128',
            f'--memory={memory}', f'--memory-swap={memory}', '--user', uid, '--workdir=/tmp',
            '--tmpfs=/tmp:rw,nosuid,nodev,noexec,size=67108864', '--entrypoint=' + python]
    if config['engine'] == 'podman':
        argv.append('--userns=keep-id')
    for path, target, readonly in mounts:
        require(not any(c in str(path) for c in ',"\r\n') and 'docker.sock' not in str(path))
        if sys.platform == 'linux':
            # Relabel only this task's new private directories on SELinux hosts.
            require(':' not in str(path))
            argv.append(f'--volume={path}:{target}:' + ('ro,Z' if readonly else 'rw,Z'))
        else:
            argv.append(f'--mount=type=bind,src={path},dst={target}' + (',readonly' if readonly else ''))
    argv.extend(f'--env={key}={value}' for key, value in ENV.items())
    return [*argv, config['image'], *worker]


def control(engine, *args):
    result = subprocess.run([engine, *args], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, timeout=15, check=True)
    return result.stdout.strip()


def remove_container(engine, name):
    try:
        control(engine, 'rm', '-f', '-v', name)
    except subprocess.CalledProcessError:
        if control(engine, 'ps', '-aq', '--filter', 'name=' + name):
            raise Refusal('CLEANUP_FAILED')


def execute(argv, payload, maximum, check):
    with subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as child:
        chunks = []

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
            reader.join()
            writer.join()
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


def scan(directory, budget, check, sync=False):
    records = {}
    for path in directory.iterdir():
        name = leaf(path.name)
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
        self.config, self.check = config, check
        root = Path(config['root'])
        self.dest = config.get('destination')
        parents = []
        if self.dest:
            *parents, self.name = parts(self.dest['path'])
            files = self.dest['files']
            require(files and (self.dest['directory'] or len(files) == 1)
                    and len({leaf(name).casefold() for name in files}) == len(files), 'CONFIG')
        self.parent = Directory(stack, root.joinpath(*parents))
        if self.dest:
            require(not os.path.lexists(self.parent.held / self.name), 'OUTPUT_EXISTS')
        self.reserve = config['outputBytes'] + 16 * 1024 * 1024
        self.folder = self.parent.path / ('.gis-task-' + uuid.uuid4().hex)
        self.pinned = self.parent.held / self.folder.name
        self.pinned.mkdir(mode=0o700)
        self.identity = self.pinned.lstat()
        stack.callback(self.cleanup)
        reply(claim=dict(folder=str(self.folder), device=str(self.identity.st_dev), inode=str(self.identity.st_ino)))
        self.stage = Directory(stack, self.folder)
        require(os.path.samestat(self.identity, self.stage.identity), 'PATH_CHANGED')
        self.input, self.output, self.app = (self.stage.held / sub for sub in ('input', 'output', 'app'))
        for path in (self.input, self.output, self.app):
            path.mkdir(mode=0o700)
        self.mounts = {path: path.lstat() for path in (self.input, self.output, self.app)}
        self.snapshot = Snapshot(stack, root, self.input, config['inputs'], config['inputBytes'], self.reserve, check)
        for name, source in [('backend.py', Path(config['worker'])), ('consumer.py', Path(__file__).with_name('consumer.py'))]:
            require(source.is_file() and not source.is_symlink())
            shutil.copyfile(source, self.app / name)
        self.backend = hashlib.sha256(Path(config['worker']).read_bytes()).hexdigest()
        self.sealed = None
        self.outputs = None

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
        self.verify()
        cfg = self.config
        qc = self.outputs is not None
        if not qc:
            require(not any(self.output.iterdir()), 'OUTPUT_CHANGED')
            self.sealed = hashes(self.snapshot.entries)
            for name, digest in message['generated'].items():
                require(name not in self.sealed)
                self.sealed[leaf(name)] = digest
            require(set(os.listdir(self.input)) == self.sealed.keys(), 'INPUT_CHANGED')
            total = 0
            for path in self.input.iterdir():
                info = path.lstat()
                require(path.is_file() and not path.is_symlink() and info.st_size > 0)
                total += info.st_size
            require(total <= cfg['inputBytes'], 'BUDGET_EXCEEDED')
        manifest = {'/input': self.sealed}
        if qc:
            manifest['/output'] = hashes(self.outputs)
        oci = cfg['mode'] == 'L1_OCI'
        frozen = json.dumps(dict(files=manifest, reserve=self.reserve, oci=oci, backend=self.backend,
            outputBytes=cfg['outputBytes'], python=cfg['python'])).encode()
        (self.app / 'manifest.json').write_bytes(frozen)
        name = self.folder.name[1:]
        argv = command(cfg, self.folder, name, qc, message['args'], hashlib.sha256(frozen).hexdigest())
        engine = cfg['engine']
        require(shutil.disk_usage(self.pinned).free >= self.reserve, 'DISK_FULL')
        try:
            if oci:
                control(*argv)
                argv = [engine, 'start', '-a', '-i', name]
            self.check()
            stdout = execute(argv, message['request'], cfg['stdoutBytes'], self.check)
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
        return dict(stdout=stdout, outputs=records)

    def validate(self, expected):
        require(self.dest and self.outputs is not None and set(self.dest['files']) == expected.keys(), 'OUTPUT_QC_FAILED')
        self.verify()
        current = scan(self.output, self.config['outputBytes'], self.check, True)
        require(hashes(current) == expected, 'OUTPUT_CHANGED')
        self.validated = {name: entry.pop('version') for name, entry in current.items()}
        for name in current.keys() & self.outputs.keys():
            require(current[name] == self.outputs[name], 'OUTPUT_CHANGED')
        if self.dest['directory'] and not WINDOWS:
            fd = os.open(self.output, os.O_DIRECTORY | os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)

    def commit(self):
        self.verify()
        require({path.name: version(path.lstat()) for path in self.output.iterdir()} == self.validated, 'OUTPUT_CHANGED')
        source = self.output if sys.platform == 'linux' else self.folder / 'output'
        if not self.dest['directory']:
            source /= leaf(self.dest['files'][0])
        self.check()
        identity = source.lstat()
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
        reply(folder=str(folder), inputs=job.snapshot.entries)
        while True:
            message = receive()
            if message['op'] == 'run':
                reply(**job.run(message))
            elif message['op'] == 'validate':
                job.validate(message['expected'])
                reply(ready=True)
                require(receive()['op'] == 'commit', 'INVALID_PHASE')
                job.commit()
                break
            else:
                require(message['op'] == 'close' and not job.dest, 'INVALID_PHASE')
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

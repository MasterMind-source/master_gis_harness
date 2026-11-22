"""Descriptor-relative snapshots and exclusive publication on Linux."""

from contextlib import ExitStack
import ctypes
import errno
import hashlib
import os
import secrets
import stat


class Refusal(Exception):
    """Expected failure with a stable tool diagnostic code."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def require(condition, code, message):
    if not condition:
        raise Refusal(code, message)


def identity(st):
    return (st.st_dev, st.st_ino, st.st_mode, st.st_size, st.st_mtime_ns, st.st_ctime_ns)


def descend(fd, parts, stack):
    for part in parts:
        st = os.stat(part, dir_fd=fd, follow_symlinks=False)
        require(not stat.S_ISLNK(st.st_mode), 'SYMLINK', 'Path components may not be symbolic links')
        fd = os.open(part, os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY, dir_fd=fd)
        stack.callback(os.close, fd)
    return fd


def workspace(path, roots, stack):
    require(isinstance(path, str) and path.startswith('/') and not path.startswith('//')
            and os.path.normpath(path) == path and any(os.path.commonpath([root, path]) == root for root in roots),
            'WORKSPACE', 'Session cwd must be inside a configured trusted root')
    fd = os.open('/', os.O_RDONLY | os.O_DIRECTORY)
    stack.callback(os.close, fd)
    return descend(fd, path[1:].split('/') if path != '/' else [], stack)


def parent(root, path, stack):
    *parts, leaf = path.split('/')
    return descend(root, parts, stack), leaf


def exists(directory, leaf):
    try:
        os.stat(leaf, dir_fd=directory, follow_symlinks=False)
    except FileNotFoundError:
        return False
    return True


def no_sidecars(directory, leaf):
    stem = os.path.splitext(leaf)[0]
    candidates = [leaf + s for s in ('.aux.xml', '.ovr', '.msk', '.msk.ovr', '.rrd', '-wal', '-shm', '-journal')]
    candidates += [stem + s for s in ('.aux', '.aux.xml', '.ovr', '.msk', '.rrd', '.tfw', '.tifw', '.tiffw', '.wld', '.tab', '.rpb', '.RPB', '_RPC.TXT')]
    require(not any(exists(directory, s) for s in candidates if len(os.fsencode(s)) <= 255),
            'SIDECAR', 'Deliver a self-contained dataset without sidecars or SQLite journals')


def hash_stream(stream, limit, target=None, code='INPUT_SIZE'):
    digest = hashlib.sha256()
    size = 0
    while block := stream.read(1 << 20):
        size += len(block)
        require(size <= limit, code, 'File exceeded its byte limit while reading')
        digest.update(block)
        if target is not None:
            target.write(block)
    return digest.hexdigest(), size


class Snapshot:
    """Read GDAL only from a private file; retain enough identity to reject changed sources."""

    def __init__(self, root, path, destination, limit):
        self.path = path
        self.destination = destination
        with ExitStack() as stack:
            directory, leaf = parent(root, path, stack)
            no_sidecars(directory, leaf)
            before = os.stat(leaf, dir_fd=directory, follow_symlinks=False)
            require(not stat.S_ISLNK(before.st_mode), 'SYMLINK', 'Input must not be a symbolic link')
            require(stat.S_ISREG(before.st_mode), 'PATH', 'Input must be a regular file')
            require(0 < before.st_size <= limit, 'INPUT_SIZE', 'Input is empty or exceeds maxFileBytes')
            self.identity = identity(before)
            fd = os.open(leaf, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
            with os.fdopen(fd, 'rb') as source, open(destination, 'xb') as target:
                require(identity(os.fstat(fd)) == self.identity, 'INPUT_CHANGED', 'Input changed before copying')
                sha, size = hash_stream(source, limit, target)
                require(size == before.st_size and identity(os.fstat(fd)) == self.identity,
                        'INPUT_CHANGED', 'Input changed during copying')
            self.receipt = {'path': path, 'sha256': sha, 'sizeBytes': size}

    def verify(self, root):
        with ExitStack() as stack:
            directory, leaf = parent(root, self.path, stack)
            no_sidecars(directory, leaf)
            require(identity(os.stat(leaf, dir_fd=directory, follow_symlinks=False)) == self.identity,
                    'INPUT_CHANGED', 'Input changed during analysis')


def publish_bundle(root, leaf, bundle, records, verify_target):
    """Stage verified files on the target filesystem and exclusively rename the directory."""
    rename = getattr(ctypes.CDLL(None, use_errno=True), 'renameat2', None)
    require(rename is not None, 'PUBLISH_FAILED', 'Linux renameat2 is required for bundle publication')
    rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    rename.restype = ctypes.c_int
    staging = '.hydro-flow-' + secrets.token_hex(16)
    os.mkdir(staging, mode=0o700, dir_fd=root)
    fd = os.open(staging, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=root)
    created = []
    published = False
    try:
        for entry in records:
            name, size = entry['path'], entry['sizeBytes']
            expected = entry['sha256'], size
            with (bundle / name).open('rb') as source:
                file = os.open(name, os.O_CREAT | os.O_EXCL | os.O_RDWR | os.O_NOFOLLOW, 0o600, dir_fd=fd)
                created.append(name)
                with os.fdopen(file, 'w+b') as target:
                    require(hash_stream(source, size, target, 'OUTPUT_CHANGED') == expected,
                            'OUTPUT_CHANGED', 'Verified bundle contents changed')
                    target.flush()
                    os.fsync(file)
                    target.seek(0)
                    require(hash_stream(target, size, code='OUTPUT_CHANGED') == expected,
                            'OUTPUT_CHANGED', 'Staged bundle contents changed')
        os.fsync(fd)
        verify_target()
        require(os.path.samestat(os.fstat(fd), os.stat(staging, dir_fd=root, follow_symlinks=False)),
                'OUTPUT_CHANGED', 'Bundle staging directory moved')
        if rename(root, os.fsencode(staging), root, os.fsencode(leaf), 1) != 0:
            if ctypes.get_errno() in (errno.EEXIST, errno.ENOTEMPTY):
                raise Refusal('OUTPUT_EXISTS', 'Choose a new output directory')
            raise Refusal('PUBLISH_FAILED', 'The filesystem did not accept exclusive directory publication')
        published = True
        os.fsync(root)
    finally:
        try:
            if not published and exists(root, staging) and os.path.samestat(
                    os.fstat(fd), os.stat(staging, dir_fd=root, follow_symlinks=False)):
                for name in created:
                    os.unlink(name, dir_fd=fd)
                os.rmdir(staging, dir_fd=root)
        finally:
            os.close(fd)

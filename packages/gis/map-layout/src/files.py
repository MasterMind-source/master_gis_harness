"""Descriptor-relative snapshots and exclusive publication on Linux."""

from contextlib import ExitStack
import hashlib
import os
import re
import stat
import sqlite3


class Refusal(Exception):
    """Expected failure with a stable tool diagnostic code."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def require(condition, code, message):
    if not condition:
        raise Refusal(code, message)


def relative(value, suffix):
    require(isinstance(value, str) and 0 < len(value) <= 1024
            and all(ord(c) >= 32 and c not in '\\:|\x7f' for c in value)
            and all(p not in ('', '.', '..') and len(os.fsencode(p)) <= 255 for p in value.split('/')),
            'PATH', 'Use a workspace-relative local file path')
    require(os.path.splitext(value)[1].lower() == suffix, 'PATH', 'Unexpected file extension')
    return value


def png_leaf(value):
    require(isinstance(value, str) and re.fullmatch(r'[A-Za-z0-9_-][A-Za-z0-9_.-]{0,250}\.png', value),
            'PATH', 'Use a new ASCII .png file directly in the workspace')
    return value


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
    candidates = [leaf + s for s in ('.aux.xml', '.ovr', '.msk', '-wal', '-shm', '-journal')]
    candidates += [stem + s for s in ('.aux.xml', '.ovr', '.msk', '.qml', '.sld', '.qmd')]
    require(not any(exists(directory, s) for s in candidates if len(os.fsencode(s)) <= 255),
            'SIDECAR', 'Deliver a self-contained dataset without sidecars or SQLite journals')


def hash_stream(stream, limit, target=None):
    digest = hashlib.sha256()
    size = 0
    while block := stream.read(1 << 20):
        size += len(block)
        require(size <= limit, 'INPUT_SIZE', 'File exceeded its byte limit while reading')
        digest.update(block)
        if target is not None:
            target.write(block)
    return digest.hexdigest(), size


class Snapshot:
    """Read only a private copy; retain file identity to reject changed sources."""

    def __init__(self, root, path, destination, limit):
        self.path = path
        self.destination = destination
        with ExitStack() as stack:
            directory, leaf = parent(root, path, stack)
            no_sidecars(directory, leaf)
            before = os.stat(leaf, dir_fd=directory, follow_symlinks=False)
            require(not stat.S_ISLNK(before.st_mode), 'SYMLINK', 'Input must not be a symbolic link')
            require(stat.S_ISREG(before.st_mode) and before.st_nlink == 1,
                    'PATH', 'Input must be a regular file without hard links')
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
                    'INPUT_CHANGED', 'Input changed during rendering')


def publish(directory, leaf, content, expected_sha):
    # An unnamed inode leaves no staging file after a timeout or SIGKILL.
    fd = os.open(leaf, os.O_CREAT | os.O_EXCL | os.O_RDWR | os.O_NOFOLLOW, 0o600, dir_fd=directory)
    with os.fdopen(fd, 'w+b') as stream:
        stream.write(content)
        stream.flush()
        os.fsync(fd)
        stream.seek(0)
        require(hash_stream(stream, len(content)) == (expected_sha, len(content)),
                'OUTPUT_CHANGED', 'Output failed verification before publication')

        published = os.fstat(fd)
        with os.fdopen(os.open(leaf, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                              dir_fd=directory), 'rb') as reader:
            require(identity(os.fstat(reader.fileno())) == identity(published)
                    and hash_stream(reader, len(content)) == (expected_sha, len(content))
                    and identity(os.fstat(reader.fileno())) == identity(published),
                    'OUTPUT_CHANGED', 'Published output no longer matches the verified file')
        os.fsync(directory)
        return identity(published)


def verify_gpkg(path, layer):
    """Accept a self-contained GeoPackage with a physical feature table."""
    # Read only a physical features table. Views and virtual tables are not layout datasets.
    with path.open('rb') as stream:
        header = stream.read(100)
    require(header.startswith(b'SQLite format 3\x00') and header[68:72] == b'GPKG' and header[18:20] == b'\x01\x01',
            'DRIVER', 'Expected a self-contained non-WAL GeoPackage')
    with ExitStack() as stack:
        db = sqlite3.connect(path.as_uri() + '?mode=ro&immutable=1', uri=True)
        stack.callback(db.close)
        db.execute('PRAGMA trusted_schema=OFF')
        objects = {name: kind for schema, name, kind, *_ in db.execute('PRAGMA main.table_list') if schema == 'main'}
        require(all(objects.get(name) == 'table' for name in (layer, 'gpkg_contents', 'gpkg_geometry_columns', 'gpkg_spatial_ref_sys')),
                'ZONE_LAYER', 'Expected a physical GeoPackage feature table')
        row = db.execute('SELECT data_type FROM gpkg_contents WHERE table_name = ?', (layer,)).fetchone()
        require(row == ('features',), 'ZONE_LAYER', 'Expected a GeoPackage feature table')

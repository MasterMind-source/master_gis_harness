"""Descriptor-relative snapshots and exclusive publication on Linux."""

from contextlib import ExitStack
import hashlib
import os
import re
import stat


class Refusal(Exception):
    """Expected failure with a stable tool diagnostic code."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def require(condition, code, message):
    if not condition:
        raise Refusal(code, message)


def relative(value, suffixes, output=False):
    require(isinstance(value, str) and 0 < len(value) <= 1024
            and all(ord(c) >= 32 and c not in '\\:|\x7f' for c in value)
            and all(p not in ('', '.', '..') and len(os.fsencode(p)) <= 255 for p in value.split('/')),
            'PATH', 'Use a workspace-relative local file path')
    require(os.path.splitext(value)[1].lower() in suffixes, 'PATH', 'Unexpected file extension')
    if output:
        require(all(re.fullmatch(r'[A-Za-z0-9_-][A-Za-z0-9_.-]*', p) for p in value.split('/'))
                and value.endswith('.json'), 'PATH', 'Use an ASCII workspace-relative .json file')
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
    candidates = [leaf + s for s in ('.aux.xml', '.ovr', '.msk', '.msk.ovr', '.rrd', '-wal', '-shm', '-journal')]
    candidates += [stem + s for s in ('.aux', '.aux.xml', '.ovr', '.msk', '.rrd', '.tfw', '.tifw', '.tiffw', '.wld', '.tab', '.rpb', '.RPB', '_RPC.TXT')]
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


def publish(directory, leaf, content, expected_sha):
    # An unnamed inode leaves no staging file after a timeout or SIGKILL.
    fd = os.open('.', os.O_TMPFILE | os.O_RDWR, 0o600, dir_fd=directory)
    with os.fdopen(fd, 'w+b') as stream:
        stream.write(content)
        stream.flush()
        os.fsync(fd)
        stream.seek(0)
        require(hash_stream(stream, len(content)) == (expected_sha, len(content)),
                'OUTPUT_CHANGED', 'Output failed verification before publication')
        try:
            os.link(f'/proc/self/fd/{fd}', leaf, dst_dir_fd=directory, follow_symlinks=True)
        except FileExistsError as error:
            raise Refusal('OUTPUT_EXISTS', 'Choose a new output file name') from error
        published = os.fstat(fd)
        with os.fdopen(os.open(leaf, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK,
                              dir_fd=directory), 'rb') as reader:
            require(identity(os.fstat(reader.fileno())) == identity(published)
                    and hash_stream(reader, len(content)) == (expected_sha, len(content))
                    and identity(os.fstat(reader.fileno())) == identity(published),
                    'OUTPUT_CHANGED', 'Published output no longer matches the verified file')
        os.fsync(directory)
        return identity(published)


def point_rows(snapshot, encoding, columns):
    """Keep physical line numbers and empty data fields. Only TXT header padding is discarded."""
    import csv

    def lines(stream):
        while line := stream.readline(65537):
            require(len(line) <= 65536, 'INPUT_SIZE', 'Limit each point table line to 65536 characters')
            yield line.rstrip('\r\n')

    try:
        with open(snapshot.destination, encoding='utf-8-sig' if encoding == 'UTF-8' else 'gb18030') as stream:
            records = lines(stream)
            header = next(records, '')
            txt = snapshot.path.lower().endswith('.txt')
            delimiter = ',' if not txt else ('\t' if '\t' in header else None)

            def split(line):
                if delimiter is None:
                    return line.split()
                return [v.strip() for v in next(csv.reader([line], delimiter=delimiter, strict=True))]

            names = split(header)
            if txt:
                names = [name for name in names if name]
            require(all(names.count(name) == 1 for name in columns.values()),
                    'COLUMNS', 'Map each column to one exact header name after trimming whitespace')
            indices = {key: names.index(name) for key, name in columns.items()}
            for number, line in enumerate(records, 2):
                if not line.strip():
                    continue
                try:
                    fields = split(line)
                except csv.Error:
                    fields = []
                yield number, {key: fields[i] if i < len(fields) else '' for key, i in indices.items()}, len(fields) == len(names)
    except UnicodeError as error:
        raise Refusal('ENCODING', 'Use the actual UTF-8 or GB18030 encoding of the point table') from error
    except csv.Error as error:
        raise Refusal('COLUMNS', 'Use a single, correctly quoted table header') from error

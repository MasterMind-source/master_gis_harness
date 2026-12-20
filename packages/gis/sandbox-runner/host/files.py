"""Host-only dataset admission, pinned traversal and exclusive publication."""
import hashlib
import os
import re
import shutil
import stat
import sys
from contextlib import ExitStack, closing
from pathlib import Path

WINDOWS = os.name == 'nt'
BLOCK = 1024 * 1024
LARGE = 16 * BLOCK
SIDECARS = {'.shp', '.dbf', '.shx', '.prj', '.cpg', '.qpj', '.qix', '.sbn', '.sbx',
            '.aih', '.ain', '.atx', '.ixs', '.mxs', '.fbn', '.fbx', '.shp.xml', '.fix'}


class Refusal(Exception):
    """A closed failure code safe to send to the host."""


def require(condition, code='PATH_DENIED'):
    if not condition:
        raise Refusal(code)


_SECRET_NAME = re.compile(
    r'\.env(?:[._-].*)?|\.envrc|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|identity|\.ssh|\.gnupg|'
    r'(?:private|signing)[_-]?keys?|.*\.(?:env|key|pem|der|p12|pfx|ppk|pkcs8|pkcs12|jks|keystore)', re.I)
_PRIVATE_KEY = re.compile(rb'-----BEGIN (?:[A-Z0-9]+ ){0,4}PRIVATE KEY-----|PuTTY-User-Key-File-|'
                          rb'openssh-key-v1\x00|\x30\x05\x06\x03\x2b\x65\x70\x04\x22\x04\x20')


def public_path(path):
    for name in Path(path).parts:
        require(not _SECRET_NAME.fullmatch(name), 'SECRET_DENIED')


def public_bytes(chunk, tail=b''):
    sample = tail + chunk
    require(not _PRIVATE_KEY.search(sample), 'SECRET_DENIED')
    return sample[-128:]


def parts(relative):
    names = relative.split('/')
    for name in names:
        require(name not in ('', '.', '..') and not set(name).intersection('\\:\0') and
                not name.endswith((' ', '.')) and not (WINDOWS and os.path.isreserved(name)))
    return names


def leaf(name):
    require(len(parts(name)) == 1)
    return name


def regular(info):
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_ino and
            not getattr(info, 'st_file_attributes', 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def version(info):
    # Windows path and handle queries can report different ctimes for the same pinned file.
    stamp = info.st_birthtime_ns if WINDOWS else info.st_ctime_ns
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, stamp, info.st_nlink


def win_handle(stack, path, directory):
    # No FILE_SHARE_DELETE. A pinned component cannot be renamed while opening its child.
    import ctypes
    import msvcrt
    from ctypes import wintypes as w
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    create = kernel.CreateFileW
    create.argtypes = [w.LPCWSTR, w.DWORD, w.DWORD, w.LPVOID, w.DWORD, w.DWORD, w.HANDLE]
    create.restype = w.HANDLE
    handle = create(str(path), 0x80000000, 3 if directory else 1, None, 3, 0x02200000, None)
    if handle == w.HANDLE(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    # FileAttributeTagInfo covers junctions, cloud placeholders and non-symlink tags.
    attrs = (w.DWORD * 2)()
    if not kernel.GetFileInformationByHandleEx(w.HANDLE(handle), 9, attrs, ctypes.sizeof(attrs)) or (
            attrs[0] & stat.FILE_ATTRIBUTE_REPARSE_POINT or bool(attrs[0] & stat.FILE_ATTRIBUTE_DIRECTORY) != directory):
        kernel.CloseHandle(w.HANDLE(handle))
        raise Refusal('PATH_DENIED')
    if directory:
        stack.callback(kernel.CloseHandle, w.HANDLE(handle))
        return
    return msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY)


def mount_id(fd):
    if sys.platform != 'linux':
        return os.fstat(fd).st_dev
    for line in Path('/proc/self/fdinfo', str(fd)).read_text().splitlines():
        if line.startswith('mnt_id:'):
            return int(line.split()[1])
    raise Refusal('PATH_DENIED')


class Directory:
    def __init__(self, stack, path, mount_root=None):
        require(path.is_absolute() and '..' not in path.parts)
        self.path = path
        self.stack = stack
        self.mount = None
        if WINDOWS:
            require(path.drive and len(path.drive) == 2)
            cursor = Path(path.anchor)
            for component in path.parts[1:]:
                cursor /= leaf(component)
                win_handle(stack, cursor, True)
            self.held = path
            self.fd = None
        else:
            fd = None
            for i, component in enumerate(path.parts, 1):
                fd = os.open(component, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY, dir_fd=fd)
                stack.callback(os.close, fd)
                if self.mount is not None:
                    require(mount_id(fd) == self.mount)
                elif mount_root is not None and i == len(mount_root.parts):
                    self.mount = mount_id(fd)
            self.fd = fd
            self.held = Path('/proc/self/fd') / str(fd) if sys.platform == 'linux' else path
            require(os.path.samestat(os.fstat(fd), self.held.stat()), 'PATH_CHANGED')
        self.identity = self.held.stat()
        self.check()

    def check(self):
        require(self.path.resolve(strict=True) == self.path and
                os.path.samestat(self.identity, self.path.lstat()), 'PATH_CHANGED')

    def open(self, name):
        path = self.held / leaf(name)
        before = path.lstat()
        regular(before)
        if WINDOWS:
            fd = win_handle(self.stack, path, False)
        else:
            import fcntl
            fd = os.open(name, os.O_NOFOLLOW | os.O_RDONLY | os.O_NONBLOCK, dir_fd=self.fd)
            try:
                fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
                if not name.lower().endswith(('.gpkg', '.gpkg-wal', '.gpkg-shm')):
                    fcntl.lockf(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
            except OSError as error:
                os.close(fd)
                raise Refusal('INPUT_BUSY') from error
        file = self.stack.enter_context(os.fdopen(fd, 'rb'))
        if self.mount is not None:
            require(mount_id(fd) == self.mount)
        require(version(os.fstat(fd)) == version(before), 'INPUT_CHANGED')
        return file, before

    def commit(self, source, name):
        self.check()
        if WINDOWS:
            os.rename(source, self.path / name)  # MoveFileEx without REPLACE_EXISTING
            return
        import ctypes
        libc = ctypes.CDLL(None, use_errno=True)
        if sys.platform == 'darwin':
            result = libc.renameatx_np(self.fd, os.fsencode(source.relative_to(self.path)), self.fd, os.fsencode(name), 4)
        else:
            result = libc.renameat2(self.fd, os.fsencode(source), self.fd, os.fsencode(name), 1)
        if result != 0:
            raise OSError(ctypes.get_errno(), 'exclusive rename failed')
        try:
            os.fsync(self.fd)
            self.check()
        except Exception as error:
            raise Refusal('PUBLICATION_UNKNOWN') from error


def stream(source, limit, check, output=None, *, public=False, empty=False):
    digest = hashlib.sha256()
    total = 0
    tail = b''
    while chunk := source.read(min(BLOCK, limit - total + 1)):
        check()
        total += len(chunk)
        require(total <= limit, 'BUDGET_EXCEEDED')
        if public:
            tail = public_bytes(chunk, tail)
        digest.update(chunk)
        if output is not None:
            output.write(chunk)
    require(total or empty, 'INPUT_SIZE')
    return dict(bytes=total, sha256=digest.hexdigest())


def backup(file, original, dest, limit, reserve, check):
    import sqlite3

    # SQLite resolves /proc links. Check the descriptor SQLite actually opened before
    # reading pages. Windows pins the complete path against replacement instead.
    proc = Path('/proc/self/fd') if sys.platform == 'linux' else None
    before = set()
    if proc:
        for fd in proc.iterdir():
            try:
                if fd.samefile(original):
                    before.add(fd.name)
            except FileNotFoundError:
                continue
    try:
        # A checkpointed database may retain WAL mode without companion files.
        # Suppress SQLite sidecar creation only when both companions are absent.
        uri = original.as_uri() + '?mode=ro'
        file.seek(18)
        if file.read(2) == b'\x02\x02' and not any(
                os.path.lexists(str(original) + suffix) for suffix in ('-wal', '-shm')):
            uri += '&immutable=1'
        with closing(sqlite3.connect(uri, uri=True, timeout=0)) as db:
            if proc:
                def pinned(fd):
                    try:
                        return fd.name not in before and os.path.samestat(fd.stat(), os.fstat(file.fileno()))
                    except FileNotFoundError:
                        return False
                require(any(map(pinned, proc.iterdir())), 'INPUT_CHANGED')
            db.execute('PRAGMA trusted_schema=OFF')
            db.execute('BEGIN')
            page = db.execute('PRAGMA page_size').fetchone()[0]
            size = page * db.execute('PRAGMA page_count').fetchone()[0]
            require(size <= limit, 'BUDGET_EXCEEDED')
            require(shutil.disk_usage(dest.parent).free >= size + reserve, 'DISK_FULL')

            def progress(status, remaining, total):
                check()
                require(status in (sqlite3.SQLITE_OK, sqlite3.SQLITE_DONE), 'INPUT_BUSY')
                require(page * total <= limit, 'BUDGET_EXCEEDED')

            with closing(sqlite3.connect(dest)) as copy:
                db.backup(copy, pages=16, progress=progress, sleep=0)
                copy.execute('PRAGMA journal_mode=DELETE')
    except sqlite3.Error as error:
        raise Refusal('INPUT_BUSY' if getattr(error, 'sqlite_errorcode', 0) in
                      (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED) else 'INVALID_DATABASE') from error
    with dest.open('rb') as result:
        return stream(result, limit, check, public=True)


class Snapshot:
    def __init__(self, stack, root, target, specs, quota, reserve, check):
        self.sources = []
        self.groups = []
        self.entries = {}
        self.check = check
        for spec in specs:
            *parents, name = parts(spec['path'])
            directory = Directory(stack, root.joinpath(*parents), root if spec.get('sameMount') else None)
            alias = '/'.join(parts(spec['name']))
            self.admit(directory, name, alias, spec)
            if name.lower().endswith('.shp'):
                require(alias.lower().endswith('.shp'))
                group = self.sidecars(directory, name)
                require({'.shx', '.dbf'} <= group.keys(), 'MISSING_SIDECAR')
                self.groups.append((directory, name, group))
                for suffix, filename in group.items():
                    if suffix != '.shp':
                        self.admit(directory, filename, alias[:-4] + suffix, {'maxBytes': spec['maxBytes']})
            if name.lower().endswith('.gpkg'):
                require(not os.path.lexists(directory.held / (name + '-journal')), 'INPUT_BUSY')
                wal = os.path.lexists(directory.held / (name + '-wal'))
                shm = os.path.lexists(directory.held / (name + '-shm'))
                require(wal == shm, 'INPUT_BUSY')
                if wal:
                    require(not spec.get('exactBytes'), 'INPUT_BUSY')
                    for suffix in ('-wal', '-shm'):
                        self.admit(directory, name + suffix, None, spec)
                    wal_file = self.sources[-2][2]
                    require(wal_file.read(4) in (b'7\x7f\x06\x82', b'7\x7f\x06\x83'), 'INPUT_BUSY')
        total = sum(entry[3].st_size for entry in self.sources)
        require(total <= quota, 'BUDGET_EXCEEDED')
        require(shutil.disk_usage(target).free >= total + reserve, 'DISK_FULL')
        cached = {}
        remaining = quota
        for directory, name, file, info, alias, spec in self.sources:
            check()
            if alias is None:
                continue
            dest = target / alias
            dest.parent.mkdir(parents=True, exist_ok=True)
            require(not os.path.lexists(dest))
            limit = min(remaining, spec['maxBytes'])
            require(shutil.disk_usage(target).free >= info.st_size + reserve, 'DISK_FULL')
            database = name.lower().endswith('.gpkg')
            if database:
                raw = stream(file, limit, check, public=True)
                directory.check()
                result = backup(file, directory.path / name, dest, limit, reserve, check)
                if spec.get('exactBytes'):
                    # Archives and signed catalogs identify the original, checkpointed bytes.
                    dest.unlink()
                    file.seek(0)
                    with dest.open('xb') as output:
                        result = stream(file, limit, check, output)
                    require(result == raw, 'INPUT_CHANGED')
            else:
                with dest.open('xb') as output:
                    result = raw = stream(file, limit, check, output, public=True)
            require(raw['bytes'] == info.st_size and spec.get('sha256', raw['sha256']) == raw['sha256'], 'INPUT_CHANGED')
            remaining -= result['bytes']
            staged = dest.lstat()
            regular(staged)
            require(not os.path.samestat(info, staged), 'INPUT_CHANGED')
            if not WINDOWS:
                dest.chmod(0o500 if spec.get('executable') else 0o400)
            if not database and result['bytes'] >= LARGE:
                key = result['sha256']
                if key in cached:
                    # Reuse only sealed task-private bytes. Originals never share an inode.
                    dest.unlink()
                    os.link(cached[key], dest)
                else:
                    cached[key] = dest
            self.entries[alias] = dict(**result, sourceSha256=raw['sha256'], identity=dict(
                device=info.st_dev, inode=info.st_ino, byteSize=info.st_size,
                modifiedMs=info.st_mtime_ns / 1e6, changedMs=info.st_ctime_ns / 1e6))
        self.verify()

    def sidecars(self, directory, name):
        result = {}
        stem = name[:-4].casefold()
        for candidate in os.listdir(directory.held):
            suffix = candidate[len(name)-4:].lower()
            if candidate[:len(name)-4].casefold() == stem and (suffix in SIDECARS or re.fullmatch(r'\.[^.]+\.atx', suffix)):
                require(suffix not in result)
                result[suffix] = candidate
        return result

    def admit(self, directory, name, alias, spec):
        self.check()
        public_path(directory.path / name)
        if alias:
            public_path(alias)
        file, info = directory.open(name)
        require(info.st_size <= spec['maxBytes'], 'BUDGET_EXCEEDED')
        self.sources.append((directory, name, file, info, alias, spec))

    def source_hashes(self):
        self.verify()
        result = {}
        for _, _, file, info, alias, _ in self.sources:
            if alias is None:
                continue
            file.seek(0)
            digest = stream(file, info.st_size, self.check)['sha256']
            require(digest == self.entries[alias]['sourceSha256'], 'INPUT_CHANGED')
            result[alias] = digest
        self.verify()
        return result

    def verify(self):
        self.check()
        for directory, name, group in self.groups:
            require(self.sidecars(directory, name) == group, 'INPUT_CHANGED')
        for directory, name, file, info, alias, spec in self.sources:
            directory.check()
            require(version(info) == version(os.fstat(file.fileno())) ==
                    version((directory.held / name).lstat()), 'INPUT_CHANGED')
            if name.lower().endswith('.gpkg'):
                for suffix in ('-wal', '-shm', '-journal'):
                    present = any(d is directory and n == name + suffix for d, n, *_ in self.sources)
                    require(os.path.lexists(directory.held / (name + suffix)) == present, 'INPUT_CHANGED')
            if name.lower().endswith(('.tif', '.tiff')):
                for suffix in ('.msk', '.aux.xml', '.ovr'):
                    require(not os.path.lexists(directory.held / (name + suffix)), 'UNSUPPORTED_SIDECAR')

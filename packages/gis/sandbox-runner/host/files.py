"""Host-only dataset admission, pinned traversal and exclusive publication."""
import hashlib
import json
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
DIGEST_MISMATCH = 'APPROVAL_DIGEST_MISMATCH'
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


def stream(source, limit, check, output=None, *, public=False, empty=False, expected=None):
    size = expected.get('sizeBytes') if expected else None
    if size is not None:
        limit = min(limit, size)
    digest = hashlib.sha256()
    total = 0
    tail = b''
    while chunk := source.read(min(BLOCK, limit - total + 1)):
        check()
        total += len(chunk)
        require(size is None or total <= size, DIGEST_MISMATCH)
        require(total <= limit, 'BUDGET_EXCEEDED')
        if public:
            tail = public_bytes(chunk, tail)
        digest.update(chunk)
        if output is not None:
            output.write(chunk)
    actual = digest.hexdigest()
    require((size is None or total == size) and
            (expected is None or expected.get('sha256', actual) == actual), DIGEST_MISMATCH)
    require(total or empty, 'INPUT_SIZE')
    return dict(bytes=total, sha256=actual)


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


def exact_bytes(spec):
    return spec.get('exactBytes') or 'sha256' in spec or 'sizeBytes' in spec


def check_frozen_database(path):
    import sqlite3

    try:
        with closing(sqlite3.connect(path.as_uri() + '?mode=ro&immutable=1', uri=True)) as db:
            db.execute('PRAGMA trusted_schema=OFF')
            db.execute('PRAGMA schema_version').fetchone()
    except sqlite3.Error as error:
        raise Refusal('INVALID_DATABASE') from error


def create_parents(target, parent, rollback):
    if parent == target or parent.is_dir():
        return
    create_parents(target, parent.parent, rollback)
    parent.mkdir()
    rollback.callback(parent.rmdir)


class Snapshot:
    def __init__(self, stack, root, target, specs, quota, reserve, check):
        self.sources = []
        self.groups = []
        self.directories = []
        self.entries = {}
        self.check = check
        trees = self.collect(stack, root, specs)
        with ExitStack() as rollback:
            self.copy(target, quota, reserve, rollback)
            for alias, spec in trees:
                self.verify_tree_digest(alias, spec)
            self.verify()
            rollback.pop_all()

    def collect(self, stack, root, specs):
        trees = []
        for spec in specs:
            *parents, name = parts(spec['path'])
            alias = '/'.join(parts(spec['name']))
            mount_root = root if spec.get('sameMount') else None
            try:
                if 'members' in spec:
                    self.admit_tree(stack, root.joinpath(*parents, name), alias, spec, mount_root)
                    trees.append((alias, spec))
                    continue
                directory = Directory(stack, root.joinpath(*parents), mount_root)
                self.admit(directory, name, alias, spec)
            except (FileNotFoundError, NotADirectoryError) as error:
                if 'sha256' in spec or 'sizeBytes' in spec:
                    raise Refusal(DIGEST_MISMATCH) from error
                raise
            if name.lower().endswith('.shp'):
                require(alias.lower().endswith('.shp'))
                # A main-file digest cannot authenticate any of the automatically staged companions.
                require('sha256' not in spec and 'sizeBytes' not in spec, DIGEST_MISMATCH)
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
                    require(not exact_bytes(spec), 'INPUT_BUSY')
                    for suffix in ('-wal', '-shm'):
                        self.admit(directory, name + suffix, None, spec)
                    wal_file = self.sources[-2][2]
                    require(wal_file.read(4) in (b'7\x7f\x06\x82', b'7\x7f\x06\x83'), 'INPUT_BUSY')
        return trees

    def copy(self, target, quota, reserve, rollback):
        total = sum(entry[3].st_size for entry in self.sources)
        require(total <= quota, 'BUDGET_EXCEEDED')
        require(shutil.disk_usage(target).free >= total + reserve, 'DISK_FULL')
        cached = {}
        remaining = quota
        for directory, name, file, info, alias, spec in self.sources:
            self.check()
            if alias is None:
                continue
            dest = target / alias
            create_parents(target, dest.parent, rollback)
            limit = min(remaining, spec['maxBytes'])
            require(shutil.disk_usage(target).free >= info.st_size + reserve, 'DISK_FULL')
            database = name.lower().endswith('.gpkg') and not spec.get('treeMember')
            online_backup = database and not exact_bytes(spec)
            with dest.open('xb') as output:
                rollback.callback(dest.unlink, missing_ok=True)
                raw = stream(file, limit, self.check, None if online_backup else output,
                             public=True, empty=spec.get('treeMember', False), expected=spec)
            require(raw['bytes'] == info.st_size, 'INPUT_CHANGED')
            if online_backup:
                directory.check()
                result = backup(file, directory.path / name, dest, limit, reserve, self.check)
            else:
                if database:
                    check_frozen_database(dest)
                result = raw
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

    def admit_tree(self, stack, path, alias, spec, mount_root):
        members = spec['members']
        require(isinstance(members, dict) and members and 'sizeBytes' in spec and 'sha256' in spec, 'CONFIG')
        public_path(path)
        seen = set()
        count = total = 0

        def visit(path, prefix, depth):
            nonlocal count, total
            self.check()
            require(depth <= 32, 'BUDGET_EXCEEDED')
            directory = Directory(stack, path, mount_root)
            names = set()
            self.directories.append((directory, names))
            with os.scandir(directory.held) as listing:
                for item in listing:
                    self.check()
                    count += 1
                    require(count <= 16_384, 'BUDGET_EXCEEDED')
                    name = leaf(item.name)
                    public_path(name)
                    names.add(name)
                    member = prefix + name
                    if item.is_dir(follow_symlinks=False):
                        require(member not in members, DIGEST_MISMATCH)
                        visit(path / name, member + '/', depth + 1)
                    else:
                        require(member in members, DIGEST_MISMATCH)
                        pin = members[member]
                        member_spec = dict(sha256=pin['sha256'], sizeBytes=pin['sizeBytes'],
                                           maxBytes=spec['maxBytes'], treeMember=True)
                        total += self.admit(directory, name, alias + '/' + member, member_spec)
                        require(total <= spec['maxBytes'], 'BUDGET_EXCEEDED')
                        seen.add(member)

        visit(path, '', 1)
        require(seen == members.keys() and total == spec['sizeBytes'], DIGEST_MISMATCH)

    def verify_tree_digest(self, alias, spec):
        # Approval uses compact UTF-8 JSON and JavaScript's UTF-16 code unit order.
        names = sorted(spec['members'], key=lambda name: name.encode('utf-16-be'))
        rows = [(name, self.entries[alias + '/' + name]['bytes'], self.entries[alias + '/' + name]['sha256'])
                for name in names]
        digest = hashlib.sha256(json.dumps(rows, ensure_ascii=False, separators=(',', ':')).encode('utf-8')).hexdigest()
        require(digest == spec['sha256'], DIGEST_MISMATCH)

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
        require('sizeBytes' not in spec or info.st_size == spec['sizeBytes'], DIGEST_MISMATCH)
        require(info.st_size <= spec['maxBytes'], 'BUDGET_EXCEEDED')
        self.sources.append((directory, name, file, info, alias, spec))
        return info.st_size

    def source_hashes(self):
        self.verify()
        result = {}
        for _, _, file, info, alias, spec in self.sources:
            if alias is None:
                continue
            file.seek(0)
            digest = stream(file, info.st_size, self.check, empty=spec.get('treeMember', False))['sha256']
            require(digest == self.entries[alias]['sourceSha256'], 'INPUT_CHANGED')
            result[alias] = digest
        self.verify()
        return result

    def verify(self):
        self.check()
        for directory, names in self.directories:
            self.check()
            try:
                directory.check()
                remaining = names.copy()
                with os.scandir(directory.held) as listing:
                    for item in listing:
                        self.check()
                        require(item.name in remaining, DIGEST_MISMATCH)
                        remaining.remove(item.name)
                require(not remaining, DIGEST_MISMATCH)
            except (FileNotFoundError, NotADirectoryError) as error:
                raise Refusal(DIGEST_MISMATCH) from error
        for directory, name, group in self.groups:
            require(self.sidecars(directory, name) == group, 'INPUT_CHANGED')
        for directory, name, file, info, alias, spec in self.sources:
            code = DIGEST_MISMATCH if 'sizeBytes' in spec or 'sha256' in spec else 'INPUT_CHANGED'
            try:
                directory.check()
                require(version(info) == version(os.fstat(file.fileno())) ==
                        version((directory.held / name).lstat()), code)
            except FileNotFoundError as error:
                raise Refusal(code) from error
            if spec.get('treeMember'):
                continue
            if name.lower().endswith('.gpkg'):
                for suffix in ('-wal', '-shm', '-journal'):
                    present = any(d is directory and n == name + suffix for d, n, *_ in self.sources)
                    require(os.path.lexists(directory.held / (name + suffix)) == present, 'INPUT_CHANGED')
            if name.lower().endswith(('.tif', '.tiff')):
                for suffix in ('.msk', '.aux.xml', '.ovr'):
                    require(not os.path.lexists(directory.held / (name + suffix)), 'UNSUPPORTED_SIDECAR')

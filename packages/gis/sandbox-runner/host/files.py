"""Host-only dataset admission, pinned traversal and exclusive publication."""
import ctypes as c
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


# Win32 DWORD is 32 bits on both x86 and x64.
_DWORD = c.c_uint32
_PTR = c.c_void_p
_FILE_PERSISTENT_ACLS = 0x8
_FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000
_READ_ATTRIBUTES = 0x80
_READ_CONTROL = 0x20000
_SYNCHRONIZE = 0x100000
_DELETE = 0x10000
_FILE_OPEN = 1
_FILE_CREATE = 2
_FILE_OPEN_IF = 3
_STATUS_OBJECT_NAME_NOT_FOUND = c.c_int32(0xC0000034).value
_PRIVATE_LIMIT = 16 * BLOCK


class _SECURITY_ATTRIBUTES(c.Structure):
    _fields_ = [('nLength', _DWORD), ('lpSecurityDescriptor', _PTR), ('bInheritHandle', _DWORD)]


class _UnicodeString(c.Structure):
    _fields_ = [('length', c.c_uint16), ('capacity', c.c_uint16), ('buffer', c.c_wchar_p)]


class _ObjectAttributes(c.Structure):
    _fields_ = [('length', _DWORD), ('root', _PTR), ('name', c.POINTER(_UnicodeString)),
                ('attributes', _DWORD), ('security', _PTR), ('qos', _PTR)]


class _HandleInfo(c.Structure):
    _fields_ = [('attributes', _DWORD), ('times', _DWORD * 6), ('serial', _DWORD),
                ('high', _DWORD), ('low', _DWORD), ('nNumberOfLinks', _DWORD), ('index', _DWORD * 2)]


class _RenameInfo(c.Structure):
    _fields_ = [('flags', _DWORD), ('root', _PTR), ('length', _DWORD), ('name', c.c_uint16)]


def _private_path(path):
    # A drive root is the only name resolved by Win32. Each NT child name is one component.
    require(isinstance(path, str) and re.match(r'^[A-Za-z]:[\\/]', path))
    names = path[3:].replace('\\', '/').split('/')
    for name in names:
        leaf(name)
        require(len(name.encode('utf-16-le')) <= 510 and not re.search(r'[\x00-\x1f<>|"?*]', name))
    return path[:2] + '\\', names


def _win_api():
    kernel = c.WinDLL('kernel32', use_last_error=True)
    adv = c.WinDLL('advapi32', use_last_error=True)
    nt = c.WinDLL('ntdll', use_last_error=True)
    string = c.c_wchar_p

    def bind(dll, name, result, *args):
        fn = getattr(dll, name)
        fn.restype, fn.argtypes = result, args

    bind(kernel, 'CreateFileW', _PTR, string, _DWORD, _DWORD, _PTR, _DWORD, _DWORD, _PTR)
    bind(kernel, 'CloseHandle', _DWORD, _PTR)
    bind(kernel, 'LocalFree', _PTR, _PTR)
    bind(kernel, 'GetCurrentProcess', _PTR)
    bind(kernel, 'GetFileType', _DWORD, _PTR)
    bind(kernel, 'GetVolumeInformationByHandleW', _DWORD, _PTR, _PTR, _DWORD, _PTR, _PTR, _PTR, _PTR, _DWORD)
    bind(kernel, 'GetFileInformationByHandle', _DWORD, _PTR, _PTR)
    bind(kernel, 'SetFileInformationByHandle', _DWORD, _PTR, _DWORD, _PTR, _DWORD)
    for name in ('ReadFile', 'WriteFile'):
        bind(kernel, name, _DWORD, _PTR, _PTR, _DWORD, _PTR, _PTR)
    bind(kernel, 'FlushFileBuffers', _DWORD, _PTR)
    bind(adv, 'OpenProcessToken', _DWORD, _PTR, _DWORD, _PTR)
    bind(adv, 'GetTokenInformation', _DWORD, _PTR, _DWORD, _PTR, _DWORD, _PTR)
    bind(adv, 'ConvertSidToStringSidW', _DWORD, _PTR, _PTR)
    bind(adv, 'ConvertStringSecurityDescriptorToSecurityDescriptorW', _DWORD, string, _DWORD, _PTR, _PTR)
    bind(adv, 'GetSecurityInfo', _DWORD, _PTR, _DWORD, _DWORD, _PTR, _PTR, _PTR, _PTR, _PTR)
    bind(adv, 'GetSecurityDescriptorControl', _DWORD, _PTR, _PTR, _PTR)
    bind(adv, 'IsValidAcl', _DWORD, _PTR)
    bind(adv, 'GetAce', _DWORD, _PTR, _DWORD, _PTR)
    bind(nt, 'NtCreateFile', c.c_int32, _PTR, _DWORD, _PTR, _PTR, _PTR, _DWORD, _DWORD,
         _DWORD, _DWORD, _PTR, _DWORD)
    bind(nt, 'NtSetInformationFile', c.c_int32, _PTR, _PTR, _PTR, _DWORD, _DWORD)
    return kernel, adv, nt


class _WindowsStorage:
    """One synchronous operation owns all handles, token and descriptors until its result is complete."""

    def __init__(self, stack):
        self.stack = stack
        self.kernel, self.adv, self.nt = _win_api()
        token = _PTR()
        require(self.adv.OpenProcessToken(self.kernel.GetCurrentProcess(), 8, c.byref(token)))  # TOKEN_QUERY
        stack.callback(self.kernel.CloseHandle, token)
        user = c.create_string_buffer(256)  # TOKEN_USER and the maximum 68-byte SID
        require(self.adv.GetTokenInformation(token, 1, user, len(user), c.byref(_DWORD())))
        self.sid = self.sid_string(_PTR.from_buffer(user).value)

    def sid_string(self, sid):
        text = _PTR()
        require(sid and self.adv.ConvertSidToStringSidW(sid, c.byref(text)))
        try:
            return c.wstring_at(text)
        finally:
            self.kernel.LocalFree(text)

    def security(self, directory):
        # Protected owner-only DACL. SQLite creates siblings with inherited access.
        inheritance = 'OICI' if directory else ''
        sddl = f'O:{self.sid}D:P(A;{inheritance};FA;;;{self.sid})'
        descriptor = _PTR()
        require(self.adv.ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl, 1, c.byref(descriptor), None))
        self.stack.callback(self.kernel.LocalFree, descriptor)
        return _SECURITY_ATTRIBUTES(c.sizeof(_SECURITY_ATTRIBUTES), descriptor, False)

    def check_acl(self, handle, inherit=False):
        owner, dacl, descriptor = _PTR(), _PTR(), _PTR()
        # SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION
        require(self.adv.GetSecurityInfo(handle, 1, 5, c.byref(owner), None, c.byref(dacl),
                                         None, c.byref(descriptor)) == 0)
        try:
            require(descriptor.value and self.sid_string(owner.value) == self.sid)
            if inherit:
                control = c.c_uint16()
                require(self.adv.GetSecurityDescriptorControl(descriptor, c.byref(control), c.byref(_DWORD())))
                require(control.value & 0x1000)  # SE_DACL_PROTECTED
            require(dacl.value and self.adv.IsValidAcl(dacl))
            count = c.c_uint16.from_address(dacl.value + 4).value
            require(count > 0)
            effective = inheritable = False
            for index in range(count):
                ace = _PTR()
                require(self.adv.GetAce(dacl, index, c.byref(ace)) and ace.value)
                # Only plain ACCESS_ALLOWED_ACE for TokenUser is private. This also
                # excludes inherited, object and conditional grants to other SIDs.
                header = (c.c_ubyte * 4).from_address(ace.value)
                require(header[0] == 0 and int.from_bytes(bytes(header[2:]), 'little') >= 16)
                require(not inherit or not header[1] & 0x10)  # INHERITED_ACE
                require(self.sid_string(ace.value + 8) == self.sid)
                mask = _DWORD.from_address(ace.value + 4).value
                if mask & 0x90000001:  # GENERIC_ALL, GENERIC_READ or FILE_READ_DATA
                    effective |= not header[1] & 8  # INHERIT_ONLY_ACE
                    inheritable |= header[1] & 7 == 3  # OI | CI, without NO_PROPAGATE
            require(effective and (not inherit or inheritable))
        finally:
            self.kernel.LocalFree(descriptor)

    def inspect(self, handle, directory, private=True, inherit=False):
        info, flags = _HandleInfo(), _DWORD()
        fs = c.create_unicode_buffer(64)
        require(self.kernel.GetFileType(handle) == 1)  # FILE_TYPE_DISK
        require(self.kernel.GetVolumeInformationByHandleW(
            handle, None, 0, None, None, c.byref(flags), fs, len(fs)))
        require(flags.value & _FILE_PERSISTENT_ACLS and fs.value.upper() in ('NTFS', 'REFS'))
        require(self.kernel.GetFileInformationByHandle(handle, c.byref(info)))
        require(not info.attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT and
                bool(info.attributes & stat.FILE_ATTRIBUTE_DIRECTORY) == directory and
                info.nNumberOfLinks == 1)
        if private:
            self.check_acl(handle, inherit)
        return (info.high << 32) | info.low

    def root(self, drive):
        handle = self.kernel.CreateFileW(drive, _READ_ATTRIBUTES | 0x20, 3, None, 3,
                                         0x02000000 | _FILE_FLAG_OPEN_REPARSE_POINT, None)
        require(handle and handle != _PTR(-1).value)
        self.stack.callback(self.kernel.CloseHandle, handle)
        self.inspect(handle, True, private=False)
        return handle

    def child(self, parent, name, directory, disposition=_FILE_OPEN, *, private=True,
              missing=False, read=False, staging=False, inherit=False, lifetime=None, share_delete=False):
        # NtCreateFile returns a handle even for new directories. The native
        # OBJECT_ATTRIBUTES carries SECURITY_ATTRIBUTES' non-inheritable descriptor.
        security = self.security(directory) if disposition != _FILE_OPEN else None
        size = len(name.encode('utf-16-le'))
        string = _UnicodeString(size, size, name)
        attrs = _ObjectAttributes(c.sizeof(_ObjectAttributes), parent, c.pointer(string),
                                  0x40, security.lpSecurityDescriptor if security else None, None)
        access = _SYNCHRONIZE | _READ_ATTRIBUTES | (_READ_CONTROL if private else 0)
        # Metadata-only opens can bypass sharing checks. Request FILE_TRAVERSE
        # or FILE_READ_DATA even for verification to keep the name pinned.
        access |= 0x20 if directory else 1
        if staging:
            access |= _DELETE | 0x40000000  # GENERIC_WRITE
        # Only the rollback journal may be unlinked during the WAL transition.
        share = 0 if staging else 1 if read else 3
        if share_delete:
            share |= 4  # FILE_SHARE_DELETE
        options = 0x20 | _FILE_FLAG_OPEN_REPARSE_POINT | (1 if directory else 0x40)
        handle, iosb = _PTR(), (_PTR * 2)()
        status = self.nt.NtCreateFile(c.byref(handle), access, c.byref(attrs), iosb, None, 0,
                                      share, disposition, options, None, 0)
        if missing and status == _STATUS_OBJECT_NAME_NOT_FOUND:
            return None, 0
        require(status == 0 and handle.value)
        (lifetime or self.stack).callback(self.kernel.CloseHandle, handle.value)
        length = self.inspect(handle.value, directory, private, inherit)
        return handle.value, length

    def read(self, handle, length, limit):
        require(type(limit) is int and 0 <= length <= limit <= _PRIVATE_LIMIT)
        data, count = c.create_string_buffer(length), _DWORD()
        if length:
            require(self.kernel.ReadFile(handle, data, length, c.byref(count), None) and count.value == length)
        require(self.inspect(handle, False) == length)
        return data.raw

    def publish(self, parent, name, data, existing):
        handle, _ = self.child(parent, os.urandom(16).hex() + '.tmp', False, _FILE_CREATE, staging=True)
        published = False
        try:
            count = _DWORD()
            require(self.kernel.WriteFile(handle, data, len(data), c.byref(count), None) and count.value == len(data))
            require(self.kernel.FlushFileBuffers(handle) and self.inspect(handle, False) == len(data))
            encoded = name.encode('utf-16-le')
            record = c.create_string_buffer(c.sizeof(_RenameInfo) + len(encoded))
            rename = _RenameInfo.from_buffer(record)
            # FileRenameInformationEx permits atomic replacement while the old file
            # remains pinned. An absent destination always uses no-replace semantics.
            if existing is not None:
                self.inspect(existing, False)
                rename.flags = 3  # FILE_RENAME_REPLACE_IF_EXISTS | FILE_RENAME_POSIX_SEMANTICS
            rename.root, rename.length = parent, len(encoded)
            c.memmove(c.addressof(record) + _RenameInfo.name.offset, encoded, len(encoded))
            require(self.nt.NtSetInformationFile(handle, (_PTR * 2)(), record, len(record), 65) == 0)
            published = True
        finally:
            if not published:
                # FileDispositionInfo on the original handle only.
                require(self.kernel.SetFileInformationByHandle(handle, 4, c.byref(_DWORD(1)), 4))

    def sqlite_siblings(self, parent, name, held, journal=None):
        """Acquire newly created sidecars without dropping existing deny-delete handles."""
        for suffix in ('-wal', '-shm', '-journal'):
            if suffix in held:
                self.inspect(held[suffix], False)
            else:
                handle, _ = self.child(parent, name + suffix, False, missing=True,
                                       lifetime=journal if suffix == '-journal' else None)
                if handle is not None:
                    held[suffix] = handle

    def file_id(self, handle):
        info = _HandleInfo()
        require(self.kernel.GetFileInformationByHandle(handle, c.byref(info)))
        return info.serial, *info.index

    def execute(self, request, data):
        drive, names = _private_path(request['path'])
        op = request['op']
        require(op in ('mkdir', 'ensure', 'verify', 'read', 'write', 'sqlite'))
        kind = request['kind'] if op in ('verify', 'ensure') else 'directory' if op == 'mkdir' else 'file'
        require(kind in ('file', 'directory'))
        require(len(data) <= _PRIVATE_LIMIT and (op == 'write' or not data))
        directory = kind == 'directory'
        require(directory or len(names) > 1)
        parent = self.root(drive)
        for i, component in enumerate(names[:-1]):
            last = i == len(names) - 2
            parent, _ = self.child(parent, component, True, private=last and not directory,
                                   inherit=last and op == 'sqlite')
        name = names[-1]
        if op == 'write':
            replace = request.get('replace', False)
            require(type(replace) is bool)
            existing = self.child(parent, name, False, missing=True, read=True)[0] if replace else None
            self.publish(parent, name, data, existing)
            return True, b''
        if op == 'sqlite':
            create = request.get('create', False)
            require(type(create) is bool)
            siblings = {}
            self.sqlite_siblings(parent, name, siblings)
            existing, _ = self.child(parent, name, False, missing=True)
            if existing is None:
                require(not siblings)
                if create:
                    self.child(parent, name, False, _FILE_CREATE)
            return existing is not None or create, b''
        disposition = {'mkdir': _FILE_CREATE, 'ensure': _FILE_OPEN_IF}.get(op, _FILE_OPEN)
        handle, size = self.child(parent, name, directory, disposition, read=op == 'read')
        return True, self.read(handle, size, request['maxBytes']) if op == 'read' else b''


def windows_private_storage(request, data=b''):
    """Return the token SID, presence and pinned bytes. No permission to reopen a name survives this call."""
    require(WINDOWS)
    with ExitStack() as stack:
        storage = _WindowsStorage(stack)
        present, result = storage.execute(request, data)
        return storage.sid, present, result


def _pin(storage, request, source, destination):
    """W holds the rollback journal until the next check. Other pins last until EOF."""
    drive, names = _private_path(request['path'])
    require(storage.sid == request['sid'] and len(names) >= 2)
    parent = storage.root(drive)
    fs, flags = c.create_unicode_buffer(64), _DWORD()
    require(storage.kernel.GetVolumeInformationByHandleW(parent, None, 0, None, None, c.byref(flags), fs, len(fs)))
    require(fs.value.upper() == 'NTFS')
    for name in names[:-2]:
        parent, _ = storage.child(parent, name, True, private=False)
    kind = request['kind']
    parent, _ = storage.child(parent, names[-2], True, inherit=kind == 'sqlite')
    if kind == 'release':
        root, _ = storage.child(parent, names[-1], True)
        pending = [(request['path'], root)]
        while pending:
            path, directory = pending.pop()
            with os.scandir(path) as entries:
                for entry in entries:
                    folder = entry.is_dir(follow_symlinks=False)
                    handle, _ = storage.child(directory, leaf(entry.name), folder, read=not folder)
                    if folder:
                        pending.append((entry.path, handle))
    else:
        require(kind in ('sqlite', 'config'))
        database, _ = storage.child(parent, names[-1], False, read=kind == 'config')
    siblings = {}
    journal = storage.stack.enter_context(ExitStack())
    command = b'?'
    transition = None
    while True:
        if kind == 'sqlite':
            storage.inspect(parent, True, inherit=True)
            storage.inspect(database, False)
            storage.sqlite_siblings(parent, names[-1], siblings, journal)
            if command == b'W':
                # Keep any previous deny-delete handle until the shared handle is verified.
                with journal.pop_all():
                    handle, _ = storage.child(parent, names[-1] + '-journal', False, _FILE_OPEN_IF,
                                              lifetime=journal, share_delete=True)
                    transition = storage.file_id(handle)
                    if '-journal' in siblings:
                        require(storage.file_id(siblings.pop('-journal')) == transition)
            elif transition is not None:
                if '-journal' in siblings:
                    require(storage.file_id(siblings['-journal']) == transition)
                transition = None
        destination.write(b'1')
        destination.flush()
        command = source.read(1)
        if not command:
            return
        require(kind == 'sqlite' and command in (b'?', b'W'))
        if transition is not None:
            # Drop the last handle before reopening the name. NTFS can defer deletion until then.
            require(command == b'?')
            journal.close()


def _private_main():
    require(sys.argv[1:] in (['--private'], ['--pin']) and sys.flags.isolated and sys.flags.no_site and
            sys.dont_write_bytecode)
    header = sys.stdin.buffer.readline(65537)
    require(len(header) <= 65536 and header.endswith(b'\n'))
    request = json.loads(header)
    if sys.argv[1] == '--pin':
        require(WINDOWS)
        with ExitStack() as stack:
            return _pin(_WindowsStorage(stack), request, sys.stdin.buffer, sys.stdout.buffer)
    data = sys.stdin.buffer.read(_PRIVATE_LIMIT + 1)
    require(type(request['size']) is int and request['size'] == len(data))
    sid, present, result = windows_private_storage(request, data)
    reply = json.dumps(dict(sid=sid, present=present, size=len(result))).encode('ascii')
    sys.stdout.buffer.write(reply + b'\n' + result)


if __name__ == '__main__':
    try:
        _private_main()
    except (Refusal, OSError, KeyError, ValueError, TypeError):
        sys.exit(1)

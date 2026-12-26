"""Host verification of a signed v1 extension and its task-local payload."""
from base64 import b64decode
from contextlib import ExitStack
import ctypes as c
from dataclasses import dataclass
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import stat
import sys
from tempfile import TemporaryDirectory
from types import ModuleType

if __name__ == '__main__':
    sys.path.insert(0, str(Path(__file__).parent))

from files import (
    WINDOWS, Directory, Refusal, _DWORD, _FILE_CREATE, _PTR, _RenameInfo,
    _WindowsStorage, _private_path, leaf, parts, public_bytes, public_path, require, stream, version,
)

METADATA_NAMES = ('manifest.json', 'signature.json')
METADATA_LIMIT = 16 * 1024 * 1024
REVOCATION_LIMIT = 1024 * 1024
PUBLISHER = b64decode((Path(__file__).resolve().parents[1] / 'hardware/release-spki.txt').read_bytes().strip(), validate=True)
require(len(PUBLISHER) == 44 and PUBLISHER[:12].hex() == '302a300506032b6570032100', 'SIGNATURE_INVALID')
RELEASE_FINGERPRINT = sha256(PUBLISHER).hexdigest()
DEV_TEST_FINGERPRINT = sha256(b64decode('MCowBQYDK2VwAyEAj//dWlRcPzxt2z5xEUS4ZtO+8SxqL9PXHfjKUuWtjJ8=')).hexdigest()
require(RELEASE_FINGERPRINT != DEV_TEST_FINGERPRINT, 'SIGNATURE_INVALID')
DOMAINS = {'release', 'dev-test', 'local-authoring'}
HASH = re.compile('[0-9a-f]{64}')
SIGNATURE = re.compile('[0-9a-f]{128}')
EXTENSION_ID = re.compile('[a-z][a-z0-9_-]{0,95}')
REVOCATION_INVALID = 'EXTENSION_REVOCATION_INVALID'
STORAGE_LIMIT = 64 * 1024 * 1024


def storage_parent(storage, path, private=True, missing=False):
    drive, names = _private_path(str(path))
    parent = storage.root(drive)
    for index, name in enumerate(names[:-1]):
        parent, _ = storage.child(parent, name, True, missing=missing,
                                  private=private and index == len(names) - 2)
        if parent is None:
            break
    require(not private or len(names) > 1)
    return parent, names[-1]


def private_directory(stack, path, code):
    if not WINDOWS:
        info = path.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid()
                and info.st_mode & 0o077 == 0, code)
        return
    try:
        storage = _WindowsStorage(stack)
        parent, name = storage_parent(storage, path, private=False)
        storage.child(parent, name, True)
    except (Refusal, OSError, AttributeError) as error:
        raise Refusal(code) from error


def storage_read(storage, path, limit, *, private=True, optional=False):
    require(type(limit) is int and 0 <= limit <= STORAGE_LIMIT)
    parent, name = storage_parent(storage, path, private, optional)
    if parent is None:
        return None
    handle, length = storage.child(parent, name, False, private=private, missing=optional, read=True)
    if handle is None:
        return None
    require(length <= limit)
    if limit <= METADATA_LIMIT and private:
        return storage.read(handle, length, limit)
    data, count = c.create_string_buffer(length), _DWORD()
    if length:
        require(storage.kernel.ReadFile(handle, data, length, c.byref(count), None) and count.value == length)
    require(storage.inspect(handle, False, private) == length)
    return data.raw


def rename_handle(storage, handle, parent, target, replace):
    encoded = target.encode('utf-16-le')
    record = c.create_string_buffer(c.sizeof(_RenameInfo) + len(encoded))
    rename = _RenameInfo.from_buffer(record)
    rename.flags = 3 if replace else 0
    rename.root, rename.length = parent, len(encoded)
    c.memmove(c.addressof(record) + _RenameInfo.name.offset, encoded, len(encoded))
    status = storage.nt.NtSetInformationFile(handle, (_PTR * 2)(), record, len(record), 65)
    if status == c.c_int32(0xC0000035).value:  # STATUS_OBJECT_NAME_COLLISION
        raise FileExistsError
    require(status == 0)


def storage_write(storage, parent, name, data, replace):
    existing = storage.child(parent, name, False, missing=True, read=True)[0] if replace else None
    handle, _ = storage.child(parent, os.urandom(16).hex() + '.tmp', False, _FILE_CREATE, staging=True)
    published = False
    try:
        count = _DWORD()
        require(storage.kernel.WriteFile(handle, data, len(data), c.byref(count), None) and count.value == len(data))
        require(storage.kernel.FlushFileBuffers(handle) and storage.inspect(handle, False) == len(data))
        rename_handle(storage, handle, parent, name, existing is not None)
        published = True
    finally:
        if not published:
            require(storage.kernel.SetFileInformationByHandle(handle, 4, c.byref(_DWORD(1)), 4))


def storage_remove(storage, parent, name, path, directory, recursive=False, missing=True):
    if directory and recursive:
        with ExitStack() as children:
            pinned = _WindowsStorage(children)
            handle, _ = pinned.child(parent, name, True, missing=missing)
            if handle is None:
                return
            with os.scandir(path) as entries:
                for entry in entries:
                    storage_remove(pinned, handle, leaf(entry.name), entry.path,
                                   entry.is_dir(follow_symlinks=False), True)
    with ExitStack() as removal:
        pinned = _WindowsStorage(removal)
        handle, _ = pinned.child(parent, name, directory, missing=missing, staging=True)
        if handle is not None:
            # Delete the opened entry, including a read-only file, without traversing a link.
            require(pinned.kernel.SetFileInformationByHandle(handle, 21, c.byref(_DWORD(17)), 4))


def storage_command(request, data):
    require(WINDOWS)
    op, path = request['op'], request['path']
    with ExitStack() as stack:
        storage = _WindowsStorage(stack)
        if op == 'read':
            return storage_read(storage, path, request['maxBytes'], private=request['private'],
                                optional=request['optional'])
        private_parent = op not in ('move', 'remove') or not request['directory']
        parent, name = storage_parent(storage, path, private=private_parent)
        if op == 'write':
            storage_write(storage, parent, name, data, request['replace'])
        elif op == 'append':
            handle, size = storage.child(parent, name, False, staging=True)
            require(size + len(data) <= request['maxBytes'] <= REVOCATION_LIMIT)
            seek = storage.kernel.SetFilePointerEx
            seek.argtypes = [_PTR, c.c_int64, _PTR, _DWORD]
            seek.restype = _DWORD
            require(seek(handle, size, None, 0))
            count = _DWORD()
            require(storage.kernel.WriteFile(handle, data, len(data), c.byref(count), None) and count.value == len(data))
            require(storage.kernel.FlushFileBuffers(handle) and storage.inspect(handle, False) == size + len(data))
        elif op == 'move':
            target = leaf(request['target'])
            existing = storage.child(parent, target, request['directory'], missing=True)[0]
            if existing is not None and not request['replace']:
                raise FileExistsError
            require(not request['directory'] or not request['replace'])
            handle, _ = storage.child(parent, name, request['directory'], staging=True)
            rename_handle(storage, handle, parent, target, existing is not None)
        elif op == 'remove':
            storage_remove(storage, parent, name, path, request['directory'], request['recursive'], request['optional'])
        else:
            raise Refusal('PATH_DENIED')
    return b''


def storage_main():
    require(sys.flags.isolated and sys.flags.no_site and sys.dont_write_bytecode)
    if sys.argv[1:2] == ['--audit']:
        require(WINDOWS and len(sys.argv) == 7)
        audit_on_windows(*sys.argv[2:])
        return
    require(len(sys.argv) == 1)
    header = sys.stdin.buffer.readline(65537)
    require(len(header) <= 65536 and header.endswith(b'\n'))
    request = json.loads(header)
    data = sys.stdin.buffer.read(STORAGE_LIMIT + 1)
    require(type(request['size']) is int and len(data) == request['size'] <= STORAGE_LIMIT
            and (request['op'] in ('write', 'append') or not data))
    result = storage_command(request, data)
    if result is None:
        sys.exit(4)
    sys.stdout.buffer.write(result)


class JobLimits(c.Structure):
    _fields_ = [
        ('process_time', c.c_int64), ('job_time', c.c_int64), ('flags', _DWORD),
        ('min_working_set', c.c_size_t), ('max_working_set', c.c_size_t),
        ('active_processes', _DWORD), ('affinity', c.c_size_t), ('priority', _DWORD),
        ('scheduling_class', _DWORD),
    ]


class JobMemoryLimits(c.Structure):
    _fields_ = [
        ('basic', JobLimits), ('io_counters', c.c_uint64 * 6),
        ('process_memory', c.c_size_t), ('job_memory', c.c_size_t),
        ('peak_process_memory', c.c_size_t), ('peak_job_memory', c.c_size_t),
    ]


def limit_audit_memory(storage, resource, limits):
    require(resource == 0 and limits == (256 << 20, 256 << 20))
    kernel = storage.kernel
    create = kernel.CreateJobObjectW
    create.argtypes, create.restype = [_PTR, c.c_wchar_p], _PTR
    assign = kernel.AssignProcessToJobObject
    assign.argtypes, assign.restype = [_PTR, _PTR], _DWORD
    configure = kernel.SetInformationJobObject
    configure.argtypes, configure.restype = [_PTR, _DWORD, _PTR, _DWORD], _DWORD
    job = create(None, None)
    require(job)
    storage.stack.callback(kernel.CloseHandle, job)
    config = JobMemoryLimits()
    config.basic.flags = 0x100  # JOB_OBJECT_LIMIT_PROCESS_MEMORY
    config.process_memory = limits[0]
    require(configure(job, 9, c.byref(config), c.sizeof(config)))  # JobObjectExtendedLimitInformation
    require(assign(job, kernel.GetCurrentProcess()))


def audit_on_windows(script, root, entry, callable_name, digest):
    with ExitStack() as stack:
        storage = _WindowsStorage(stack)
        manifest = storage_read(storage, Path(root) / 'manifest.json', METADATA_LIMIT)
        require(sha256(manifest).hexdigest() == digest, 'INVALID_MANIFEST')
        parent, name = storage_parent(storage, root)
        snapshot, _ = storage.child(parent, name, True)
        payload, _ = storage.child(snapshot, 'payload', True)
        directories = {(): payload}
        for record in json.loads(manifest)['files']:
            names = payload_parts(record['path'])
            if not names[-1].lower().endswith('.py'):
                continue
            for length in range(1, len(names)):
                prefix = tuple(names[:length])
                if prefix not in directories:
                    directories[prefix], _ = storage.child(directories[prefix[:-1]], prefix[-1], True)
            storage.child(directories[tuple(names[:-1])], names[-1], False, read=True)
        # The same scanner requests its memory budget through the Win32 job on Windows.
        resource = ModuleType('resource')
        resource.RLIMIT_AS = 0
        resource.setrlimit = lambda kind, limits: limit_audit_memory(storage, kind, limits)
        sys.modules['resource'] = resource
        sys.argv = [script, root, entry, callable_name]
        runpy.run_path(script, run_name='__main__')


def payload_parts(path):
    require(not re.search(r'[\x00-\x1f\x7f-\x9f]', path))
    public_path(path)
    return parts(path)


def check_file_version(directory, name, file, before):
    require(version(before) == version(os.fstat(file.fileno())) ==
            version((directory.held / name).lstat()), 'INPUT_CHANGED')


def check_directory_version(directory):
    directory.check()
    require(version(directory.identity) == version(directory.held.stat()), 'INPUT_CHANGED')


def copy_file(directory, name, target, reserve, check, limit=None):
    check()
    file, before = directory.open(name)
    with file:
        size = before.st_size
        require(limit is None or size <= limit, 'BUDGET_EXCEEDED')
        require(shutil.disk_usage(target.parent).free >= size + reserve, 'DISK_FULL')
        with target.open('xb') as output:
            require(stream(file, size, check, output, public=True, empty=True)['bytes'] == size, 'INPUT_CHANGED')
        check_file_version(directory, name, file, before)
    target.chmod(0o400)


def copy_payload(source, target, reserve, check):
    check()
    with ExitStack() as stack:
        directory = Directory(stack, source)
        target.mkdir(mode=0o700)
        with os.scandir(directory.held) as entries:
            for entry in entries:
                payload_parts(entry.name)
                if stat.S_ISDIR(entry.stat(follow_symlinks=False).st_mode):
                    copy_payload(source / entry.name, target / entry.name, reserve, check)
                else:
                    copy_file(directory, entry.name, target / entry.name, reserve, check)
        check_directory_version(directory)


def copy_snapshot(root, destination, reserve, check):
    with ExitStack() as stack:
        directory = Directory(stack, root)
        require(set(os.listdir(directory.held)) == {*METADATA_NAMES, 'payload'}, 'INVALID_MANIFEST')
        for name in METADATA_NAMES:
            copy_file(directory, name, destination / name, reserve, check, METADATA_LIMIT)
        copy_payload(root / 'payload', destination / 'payload', reserve, check)
        check_directory_version(directory)


def unique_object(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs), 'INVALID_MANIFEST')
    return result


def metadata(directory, name, limit=METADATA_LIMIT, private=False):
    if private and WINDOWS:
        return private_metadata(directory.path / leaf(name), limit)
    file, before = directory.open(name)
    with file:
        require(before.st_size <= limit, 'BUDGET_EXCEEDED')
        require(not private or before.st_mode & 0o077 == 0, REVOCATION_INVALID)
        raw = file.read(before.st_size + 1)
        require(len(raw) == before.st_size, 'INPUT_CHANGED')
        check_file_version(directory, name, file, before)
        public_bytes(raw)
        return raw


def private_metadata(path, limit):
    try:
        with ExitStack() as stack:
            data = storage_read(_WindowsStorage(stack), path, limit)
            public_bytes(data)
            return data
    except AttributeError as error:
        raise Refusal('PATH_DENIED') from error


def load_key(pem, code):
    try:
        from cryptography.exceptions import UnsupportedAlgorithm
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    except ImportError as error:
        raise Refusal('VERIFIER_UNAVAILABLE') from error

    require(isinstance(pem, str) and re.fullmatch(
        r'-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\r?\n?', pem), code)
    try:
        key = serialization.load_pem_public_key(pem.encode('ascii'))
        require(isinstance(key, Ed25519PublicKey), code)
        der = key.public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
        return key, sha256(der).hexdigest()
    except (ValueError, UnsupportedAlgorithm) as error:
        raise Refusal(code) from error


def verify_signature(key, signature, message, code):
    from cryptography.exceptions import InvalidSignature

    require(isinstance(signature, str) and SIGNATURE.fullmatch(signature), code)
    try:
        key.verify(bytes.fromhex(signature), message)
    except InvalidSignature as error:
        raise Refusal(code) from error


def authenticate(raw, signature, spec):
    digest = sha256(raw).hexdigest()
    key, fingerprint = load_key(spec['publicKeyPem'], 'SIGNATURE_INVALID')
    domain = {RELEASE_FINGERPRINT: 'release', DEV_TEST_FINGERPRINT: 'dev-test'}.get(fingerprint, 'local-authoring')
    trust = spec['trust']
    require(fingerprint == trust['keyFingerprint'] and domain == trust['trustDomain'], 'SIGNATURE_INVALID')
    require(isinstance(signature, dict) and set(signature) == {
        'algorithm', 'key_fingerprint', 'signature', 'manifest_sha256'
    } and signature['algorithm'] == 'Ed25519' and signature['manifest_sha256'] == digest
        and spec['manifest_sha256'] == digest and signature['key_fingerprint'] == fingerprint, 'SIGNATURE_INVALID')
    verify_signature(key, signature['signature'], raw, 'SIGNATURE_INVALID')
    if 'trialAuthorization' in spec:
        grant = dict(schema='gis.extension.trial.v1', root=str(Path(spec['snapshotDirectory']).parent),
                     manifest_sha256=digest, checkpoint=trust['revocationCheckpoint'])
        verify_signature(key, spec['trialAuthorization'], encode(grant), 'SIGNATURE_INVALID')


def encode(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()


def decode_record(raw):
    value = json.loads(raw.decode('utf-8'), object_pairs_hook=unique_object)
    require(isinstance(value, dict) and raw == encode(value), REVOCATION_INVALID)
    return value


def match_target(target, identity):
    require(isinstance(target, dict) and {'by', 'value'} <= target.keys(), REVOCATION_INVALID)
    by, value = target['by'], target['value']
    require(isinstance(value, str), REVOCATION_INVALID)
    if by == 'snapshotId':
        require(set(target) <= {'by', 'value', 'trustDomain'} and HASH.fullmatch(value)
                and ('trustDomain' not in target or target['trustDomain'] in DOMAINS), REVOCATION_INVALID)
        return value == identity[by] and target.get('trustDomain', identity['trustDomain']) == identity['trustDomain']
    require(set(target) == {'by', 'value'}, REVOCATION_INVALID)
    if by == 'trustDomain':
        require(value in DOMAINS, REVOCATION_INVALID)
    elif by in ('pluginDigest', 'keyFingerprint'):
        require(HASH.fullmatch(value), REVOCATION_INVALID)
    else:
        require(by == 'releaseId' and re.fullmatch('[a-z0-9][a-z0-9._-]{0,95}', value)
                and '..' not in value, REVOCATION_INVALID)
    return identity.get(by) == value


def check_revocations(store, trust, identity, check):
    key, authority = load_key(trust['revocationPublicKeyPem'], REVOCATION_INVALID)
    pin = trust['revocationCheckpoint']
    log = store.name + '.revocations.jsonl'
    try:
        require(isinstance(pin, dict) and set(pin) == {'schema', 'authority', 'logId', 'sequence', 'logSha256'}
                and pin['schema'] == 'gis.plugin.checkpoint.v2' and pin['authority'] == authority
                and type(pin['sequence']) is int and 0 <= pin['sequence'] < REVOCATION_LIMIT // 65
                and HASH.fullmatch(pin['logId']) and HASH.fullmatch(pin['logSha256']), REVOCATION_INVALID)
        encoded = encode(pin)
        with ExitStack() as stack:
            directory = Directory(stack, store.parent)
            raw = metadata(directory, log, REVOCATION_LIMIT, private=True)
            checkpoint = metadata(directory, log + '.checkpoint', 4096, private=True)
            floor = metadata(directory, log + '.floor', REVOCATION_LIMIT, private=True)
            pins = Directory(stack, store.parent / '.gis-revocation-pins')
            if WINDOWS:
                private_directory(stack, pins.path, REVOCATION_INVALID)
            else:
                require(pins.identity.st_mode & 0o077 == 0 and pins.identity.st_uid == os.getuid(), REVOCATION_INVALID)
            require(metadata(pins, sha256(log.encode()).hexdigest(), REVOCATION_LIMIT, private=True)
                    == floor, REVOCATION_INVALID)
            pins.check()
            directory.check()
        slot = sha256(encoded).hexdigest().encode() + b'\n'
        require(checkpoint == encoded and sha256(raw).hexdigest() == pin['logSha256']
                and len(floor) == (pin['sequence'] + 1) * len(slot) and floor.endswith(slot), REVOCATION_INVALID)
        first, *rows, tail = raw.split(b'\n')
        require(not tail and len(rows) == pin['sequence'] and first == encode({
            'schema': 'gis.plugin.revocations.v2', 'authority': authority, 'logId': pin['logId'],
        }), REVOCATION_INVALID)
        previous = sha256(first + b'\n').hexdigest()
        revoked = False
        for sequence, row in enumerate(rows, 1):
            check()
            record = decode_record(row)
            signature = record.pop('signature')
            require(set(record) == {'schema', 'previous', 'sequence', 'target'}
                    and record['schema'] == 'gis.plugin.revocation.v2' and record['previous'] == previous
                    and type(record['sequence']) is int and record['sequence'] == sequence, REVOCATION_INVALID)
            verify_signature(key, signature, encode(record), REVOCATION_INVALID)
            revoked |= match_target(record['target'], identity)
            previous = sha256(row + b'\n').hexdigest()
    except Refusal as error:
        if str(error) in ('CANCELLED', REVOCATION_INVALID):
            raise
        raise Refusal(REVOCATION_INVALID) from error
    except (OSError, KeyError, TypeError, ValueError, RecursionError) as error:
        raise Refusal(REVOCATION_INVALID) from error
    require(not revoked, 'EXTENSION_REVOKED')


def check_active(store, extension_id, snapshot_id):
    try:
        if WINDOWS:
            raw = private_metadata(store / 'active.json', METADATA_LIMIT)
        else:
            with ExitStack() as stack:
                directory = Directory(stack, store)
                raw = metadata(directory, 'active.json')
        active = json.loads(raw.decode('utf-8'), object_pairs_hook=unique_object)
        require(set(active) == {'format', 'extensions'} and active['format'] == 'gis.extension.active.v1'
                and isinstance(active['extensions'], dict), 'INVALID_ACTIVE')
        row = active['extensions'][extension_id]
        require(isinstance(row, dict) and set(row) == {'snapshot_id', 'enabled', 'previous_snapshot_ids'}
                and row['enabled'] is True and row['snapshot_id'] == snapshot_id
                and isinstance(row['previous_snapshot_ids'], list)
                and all(HASH.fullmatch(item) for item in row['previous_snapshot_ids']), 'EXTENSION_NOT_ACTIVE')
    except (Refusal, OSError, KeyError, TypeError, ValueError, RecursionError) as error:
        raise Refusal('EXTENSION_NOT_ACTIVE') from error


def inventory(raw, spec, image):
    manifest = json.loads(raw.decode(), object_pairs_hook=unique_object)
    require(set(manifest) == {'format', 'descriptor', 'files', 'payload_sha256'}
            and manifest['format'] == 'gis.extension.snapshot.v1', 'INVALID_MANIFEST')
    descriptor = manifest['descriptor']
    require(descriptor['snapshot_id'] == spec['snapshot_id']
            and descriptor.get('trustDomain') == spec['trust']['trustDomain']
            and EXTENSION_ID.fullmatch(descriptor['extension_id'])
            and descriptor['image_profile'] == {'gis-oci-cpu': 'cpu', 'sci': 'sci'}[image], 'INVALID_MANIFEST')
    if 'trialAuthorization' in spec:
        approval = descriptor['approval']
        require(set(approval) == {'approved_by', 'approved_at', 'review_digest', 'payload_sha256'}
                and approval['approved_by'] == 'trial-only' and approval['approved_at'] == descriptor['created_at']
                and HASH.fullmatch(approval['review_digest']), 'INVALID_MANIFEST')
    files = manifest['files']
    require(isinstance(files, list) and files, 'INVALID_MANIFEST')
    encoded = json.dumps(files, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()
    require(sha256(encoded).hexdigest() == manifest['payload_sha256'] == descriptor['approval']['payload_sha256'],
            'INVALID_MANIFEST')
    tree = {}
    for entry in files:
        require(set(entry) == {'path', 'size_bytes', 'sha256'} and type(entry['size_bytes']) is int
                and 0 <= entry['size_bytes'] < 2**53 and re.fullmatch('[0-9a-f]{64}', entry['sha256']),
                'INVALID_MANIFEST')
        *parents, name = payload_parts(entry['path'])
        node = tree
        for component in parents:
            node = node.setdefault(component, {})
            require(isinstance(node, dict), 'INVALID_MANIFEST')
        require(name not in node, 'INVALID_MANIFEST')
        node[name] = (entry['size_bytes'], entry['sha256'])
    return tree, {entry['path']: entry['sha256'] for entry in files}, descriptor


@dataclass(frozen=True)
class StagedPayload:
    """Private file inventory and the Host trust state required for each invocation."""

    files: dict
    store: Path
    extension_id: str
    identity: dict
    trust: dict
    trial: bool

    def authorize(self, check):
        if not self.trial:
            check_active(self.store, self.extension_id, self.identity['snapshotId'])
        check_revocations(self.store, self.trust, self.identity, check)


def check_payload(root, payload, check):
    """Verify the private payload and live execution authorization."""
    check_files(root, payload.files, check)
    payload.authorize(check)


def check_files(root, tree, check):
    with ExitStack() as stack:
        directory = Directory(stack, root)
        require(set(os.listdir(directory.held)) == tree.keys(), 'INVALID_PAYLOAD')
        for name, expected in tree.items():
            check()
            if isinstance(expected, dict):
                check_files(root / name, expected, check)
                continue
            size, digest = expected
            file, before = directory.open(name)
            with file:
                require(before.st_size == size, 'INVALID_PAYLOAD')
                measured = stream(file, size, check, public=True, empty=True)
                require(measured == dict(bytes=size, sha256=digest), 'INVALID_PAYLOAD')
                check_file_version(directory, name, file, before)
        check_directory_version(directory)


def stage_extension(config, target, reserve, check):
    """Require a live published selection or a signed grant confined to a private offline trial."""
    spec = config['extensionSnapshot']
    try:
        fields = {'snapshotDirectory', 'snapshot_id', 'publicKeyPem', 'manifest_sha256', 'trust'}
        require(isinstance(spec, dict) and set(spec) in (fields, fields | {'trialAuthorization'})
                and HASH.fullmatch(spec['snapshot_id']) and HASH.fullmatch(spec['manifest_sha256']), 'CONFIG')
        trust = spec['trust']
        require(isinstance(trust, dict) and set(trust) == {
            'trustDomain', 'keyFingerprint', 'revocationPublicKeyPem', 'revocationCheckpoint',
        } and trust['trustDomain'] in DOMAINS and HASH.fullmatch(trust['keyFingerprint']), 'CONFIG')
        root = Path(spec['snapshotDirectory'])
        require(root.is_absolute() and root.name == spec['snapshot_id']
                and not re.search(r'[\x00-\x1f\x7f-\x9f]', str(root)), 'CONFIG')
        public_path(root)
        trial = 'trialAuthorization' in spec
        if trial:
            require(trust['trustDomain'] == 'local-authoring' and root.parent.name.startswith('.stage-')
                    and config.get('root') == str(root.parent) and config.get('mode') in ('L1_BWRAP', 'L1_OCI')
                    and config.get('inputs') == [] and not any(config.get(option) for option in (
                        'sourceRoot', 'destination', 'workspace', 'deployment', 'postgis', 'artifactsOnly',
                    )), 'CONFIG')
            store = root
        else:
            require(root.parent.name == 'snapshots', 'CONFIG')
            store = root.parent.parent
        with ExitStack() as trial_handles:
            if trial:
                private_directory(trial_handles, root.parent, 'CONFIG')
            temporary = trial_handles.enter_context(TemporaryDirectory(dir=target.parent))
            staged = Path(temporary)
            copy_snapshot(root, staged, reserve, check)
            local = staged.resolve(strict=True)
            with ExitStack() as stack:
                directory = Directory(stack, local)
                raw = metadata(directory, 'manifest.json')
                signature = json.loads(metadata(directory, 'signature.json', 4096).decode(), object_pairs_hook=unique_object)
            authenticate(raw, signature, spec)
            files, hashes, descriptor = inventory(raw, spec, config['image'])
            identity = dict(trustDomain=descriptor['trustDomain'], snapshotId=spec['snapshot_id'],
                            keyFingerprint=signature['key_fingerprint'], pluginDigest=descriptor['approval']['payload_sha256'])
            payload = StagedPayload(files, store, descriptor['extension_id'], identity, trust, trial)
            check_payload(local / 'payload', payload, check)
            (staged / 'payload').rename(target)
        return payload, hashes
    except (KeyError, TypeError, AttributeError, ValueError, RecursionError) as error:
        raise Refusal('INVALID_MANIFEST') from error
    except OSError as error:
        raise Refusal('INVALID_PAYLOAD') from error


if __name__ == '__main__':
    try:
        storage_main()
    except FileExistsError:
        sys.exit(3)
    except (Refusal, OSError, KeyError, ValueError, TypeError, AttributeError, OverflowError):
        sys.exit(1)

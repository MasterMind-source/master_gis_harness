"""Host verification of a signed v1 extension and its task-local payload."""
from contextlib import ExitStack
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import stat
from tempfile import TemporaryDirectory

from files import Directory, Refusal, parts, public_bytes, public_path, require, stream, version

METADATA_NAMES = ('manifest.json', 'signature.json')
METADATA_LIMIT = 16 * 1024 * 1024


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


def metadata(directory, name):
    file, before = directory.open(name)
    with file:
        require(before.st_size <= METADATA_LIMIT, 'BUDGET_EXCEEDED')
        raw = file.read(before.st_size + 1)
        require(len(raw) == before.st_size, 'INPUT_CHANGED')
        check_file_version(directory, name, file, before)
        public_bytes(raw)
        return raw


def authenticate(raw, signature, spec):
    try:
        from cryptography.exceptions import InvalidSignature, UnsupportedAlgorithm
        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    except ImportError as error:
        raise Refusal('VERIFIER_UNAVAILABLE') from error

    digest = sha256(raw).hexdigest()
    require(isinstance(signature, dict) and set(signature) == {
        'algorithm', 'key_fingerprint', 'signature', 'manifest_sha256'
    } and signature['algorithm'] == 'Ed25519' and signature['manifest_sha256'] == digest
        and spec.get('manifest_sha256', digest) == digest
        and re.fullmatch('[0-9a-f]{128}', signature['signature']), 'SIGNATURE_INVALID')
    pem = spec['publicKeyPem']
    require(re.fullmatch(r'-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\r?\n?', pem),
            'SIGNATURE_INVALID')
    try:
        key = serialization.load_pem_public_key(pem.encode('ascii'))
        require(isinstance(key, Ed25519PublicKey), 'SIGNATURE_INVALID')
        der = key.public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
        require(sha256(der).hexdigest() == signature['key_fingerprint'], 'SIGNATURE_INVALID')
        key.verify(bytes.fromhex(signature['signature']), raw)
    except (ValueError, InvalidSignature, UnsupportedAlgorithm) as error:
        raise Refusal('SIGNATURE_INVALID') from error


def inventory(raw, spec, image):
    manifest = json.loads(raw.decode(), object_pairs_hook=unique_object)
    require(set(manifest) == {'format', 'descriptor', 'files', 'payload_sha256'}
            and manifest['format'] == 'gis.extension.snapshot.v1', 'INVALID_MANIFEST')
    descriptor = manifest['descriptor']
    require(descriptor['snapshot_id'] == spec['snapshot_id']
            and descriptor['image_profile'] == {'gis-oci-cpu': 'cpu', 'sci': 'sci'}[image], 'INVALID_MANIFEST')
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
    return tree, {entry['path']: entry['sha256'] for entry in files}


def check_payload(root, tree, check):
    """Verify the complete private payload against the signed inventory."""
    with ExitStack() as stack:
        directory = Directory(stack, root)
        require(set(os.listdir(directory.held)) == tree.keys(), 'INVALID_PAYLOAD')
        for name, expected in tree.items():
            check()
            if isinstance(expected, dict):
                check_payload(root / name, expected, check)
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
    """Expose only the payload from a fully copied and authenticated task snapshot."""
    spec = config['extensionSnapshot']
    try:
        require(isinstance(spec, dict) and set(spec) <= {
            'snapshotDirectory', 'snapshot_id', 'publicKeyPem', 'manifest_sha256'
        } and re.fullmatch('[0-9a-f]{64}', spec['snapshot_id']), 'CONFIG')
        root = Path(spec['snapshotDirectory'])
        require(root.name == spec['snapshot_id'] and not re.search(r'[\x00-\x1f\x7f-\x9f]', str(root)), 'CONFIG')
        public_path(root)
        with TemporaryDirectory(dir=target.parent) as temporary:
            staged = Path(temporary)
            copy_snapshot(root, staged, reserve, check)
            local = staged.resolve(strict=True)
            with ExitStack() as stack:
                directory = Directory(stack, local)
                raw = metadata(directory, 'manifest.json')
                signature = json.loads(metadata(directory, 'signature.json').decode(), object_pairs_hook=unique_object)
            authenticate(raw, signature, spec)
            tree, hashes = inventory(raw, spec, config['image'])
            check_payload(local / 'payload', tree, check)
            (staged / 'payload').rename(target)
        return tree, hashes
    except (KeyError, TypeError, AttributeError, ValueError, RecursionError) as error:
        raise Refusal('INVALID_MANIFEST') from error
    except OSError as error:
        raise Refusal('INVALID_PAYLOAD') from error

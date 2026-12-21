"""Host verification of a signed v1 extension and its task-local payload."""
from base64 import b64decode
from contextlib import ExitStack
from dataclasses import dataclass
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
    file, before = directory.open(name)
    with file:
        require(before.st_size <= limit, 'BUDGET_EXCEEDED')
        require(not private or before.st_mode & 0o077 == 0, REVOCATION_INVALID)
        raw = file.read(before.st_size + 1)
        require(len(raw) == before.st_size, 'INPUT_CHANGED')
        check_file_version(directory, name, file, before)
        public_bytes(raw)
        return raw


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
            if os.name == 'posix':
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
            stage = root.parent.lstat()
            require(stat.S_ISDIR(stage.st_mode) and stage.st_uid == os.getuid()
                    and stage.st_mode & 0o077 == 0, 'CONFIG')
            store = root
        else:
            require(root.parent.name == 'snapshots', 'CONFIG')
            store = root.parent.parent
        with TemporaryDirectory(dir=target.parent) as temporary:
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

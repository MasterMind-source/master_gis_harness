"""Host-only signed inventory, private staging, and launch policy checks."""
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import socket
import sys
import tempfile
import unittest
from unittest.mock import patch

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'host'))
from extension import authenticate, check_payload, copy_snapshot, stage_extension
from files import Refusal, Snapshot
from runner import SCI_ID, command, launcher_env


def sha(data):
    return hashlib.sha256(data).hexdigest()


def encode(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()


def public(key, encoding=serialization.Encoding.PEM):
    return key.public_key().public_bytes(encoding, serialization.PublicFormat.SubjectPublicKeyInfo)


class Extensions(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.base = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        self.key = Ed25519PrivateKey.generate()
        self.root = self.base / ('1' * 64)
        self.payload = self.root / 'payload'
        self.payload.mkdir(parents=True)
        self.source = self.payload / 'main.py'
        self.source.write_bytes(b'pass')
        self.task = self.base / 'task'
        self.task.mkdir()
        self.spec = dict(snapshotDirectory=str(self.root), snapshot_id=self.root.name,
                         publicKeyPem=public(self.key).decode())
        self.cfg = dict(mode='L1_OCI', image='sci', engine='docker', python='/usr/bin/python3',
                        memoryBytes=2**30, extensionSnapshot=self.spec)
        self.sign()

    def sign(self, name='main.py', data=b'pass', **changes):
        files = [dict(path=name, size_bytes=len(data), sha256=sha(data))]
        payload_sha256 = sha(encode(files))
        descriptor = dict(snapshot_id=self.root.name, image_profile='sci', approval=dict(payload_sha256=payload_sha256))
        descriptor.update(changes)
        raw = encode(dict(format='gis.extension.snapshot.v1', descriptor=descriptor, files=files, payload_sha256=payload_sha256))
        (self.root / 'manifest.json').write_bytes(raw)
        signature = dict(algorithm='Ed25519', key_fingerprint=sha(public(self.key, serialization.Encoding.DER)),
                         signature=self.key.sign(raw).hex(), manifest_sha256=sha(raw))
        (self.root / 'signature.json').write_bytes(encode(signature))

    def stage(self):
        return stage_extension(self.cfg, self.task / 'extension', 1, lambda: None)

    def argv(self, **changes):
        return command(self.cfg | changes, self.task, 'task', False, [], 'digest')

    def test_inspect_tag_then_create_only_by_id_and_relabel_only_task_directories(self):
        tree, hashes = self.stage()
        check_payload(self.task / 'extension', tree, lambda: None)
        self.assertEqual(hashes, {'main.py': sha(b'pass')})
        with (patch('runner.control', return_value=encode([dict(Id=SCI_ID, RepoDigests=[])])) as control,
              patch('runner.os.getuid', return_value=1234), patch('runner.os.getgid', return_value=5678)):
            args = self.argv()
            control.assert_called_once_with('docker', 'image', 'inspect', 'gis-oci-sci:v9')
        self.assertEqual(args[args.index('--user') + 1], '1234:5678')
        self.assertIn('--network=none', args)
        self.assertIn('--pull=never', args)
        self.assertIn(SCI_ID, args)
        self.assertNotIn('gis-oci-sci:v9', args)
        self.assertIn(f'--volume={self.task}/extension:/extension:ro,Z', args)
        self.assertNotIn(str(self.root), ' '.join(args))
        self.assertTrue(all(arg.startswith(f'--volume={self.task}/') for arg in args if arg.startswith('--volume=')))
        args = self.argv(mode='L1_BWRAP', image='gis-oci-cpu')
        i = args.index('/extension')
        self.assertEqual(args[i-2:i], ['--ro-bind', str(self.task / 'extension')])
        self.assertIn('--unshare-all', args)

    def test_oci_refuses_root_uid_or_gid_before_contacting_engine(self):
        for engine in ('docker', 'podman'):
            for uid, gid in ((0, 5678), (1234, 0), (0, 0)):
                with (self.subTest(engine=engine, uid=uid, gid=gid),
                      patch('runner.os.getuid', return_value=uid), patch('runner.os.getgid', return_value=gid),
                      patch('runner.control') as control, self.assertRaisesRegex(Refusal, 'OCI_NON_ROOT_REQUIRED')):
                    self.argv(engine=engine)
                control.assert_not_called()

    def test_verification_succeeds_after_the_shared_snapshot_disappears(self):
        manifest = (self.root / 'manifest.json').read_bytes()
        signature = (self.root / 'signature.json').read_bytes()
        self.spec['manifest_sha256'] = sha(manifest)

        def remove_source(root, destination, reserve, check):
            copy_snapshot(root, destination, reserve, check)
            self.assertEqual((destination / 'manifest.json').read_bytes(), manifest)
            self.assertEqual((destination / 'signature.json').read_bytes(), signature)
            self.assertEqual((destination / 'payload' / 'main.py').read_bytes(), b'pass')
            root.rename(self.base / 'former-snapshot')

        def verify_after_copy(raw, detached, spec):
            self.assertFalse(self.root.exists())
            authenticate(raw, detached, spec)

        with (patch('extension.copy_snapshot', side_effect=remove_source),
              patch('extension.authenticate', side_effect=verify_after_copy) as verify):
            _, hashes = self.stage()
        verify.assert_called_once_with(manifest, json.loads(signature), self.spec)
        self.assertEqual(hashes, {'main.py': sha(b'pass')})
        self.assertEqual(list(self.task.iterdir()), [self.task / 'extension'])

    def test_modifying_any_staged_file_rejects_the_snapshot(self):
        self.spec['manifest_sha256'] = sha((self.root / 'manifest.json').read_bytes())
        for relative, contents, code in (
            ('manifest.json', b'{}', 'SIGNATURE_INVALID'),
            ('signature.json', b'{}', 'SIGNATURE_INVALID'),
            ('payload/main.py', b'fail', 'INVALID_PAYLOAD'),
        ):
            def alter_copy(root, destination, reserve, check):
                copy_snapshot(root, destination, reserve, check)
                file = destination / relative
                file.chmod(0o600)
                file.write_bytes(contents)

            with (self.subTest(relative=relative), patch('extension.copy_snapshot', side_effect=alter_copy),
                  self.assertRaisesRegex(Refusal, code)):
                self.stage()
            self.assertEqual(list(self.task.iterdir()), [])

    def test_mismatched_tag_even_with_matching_repo_digest_and_no_host_fallback(self):
        record = dict(Id='sha256:' + 'a' * 64, RepoDigests=['gis-oci-sci@' + SCI_ID])
        with patch('runner.control', return_value=encode([record])), self.assertRaisesRegex(Refusal, 'IMAGE_MISMATCH'):
            self.argv()
        for changes in (dict(mode='L1_BWRAP'), dict(image='gis-oci-sci:v9'), dict(image=SCI_ID)):
            with self.subTest(changes=changes), self.assertRaisesRegex(Refusal, 'CONFIG'):
                self.argv(**changes)

    def test_raw_manifest_tamper_with_updated_unsigned_digest_and_wrong_anchor(self):
        raw = (self.root / 'manifest.json').read_bytes() + b'\n'
        (self.root / 'manifest.json').write_bytes(raw)
        path = self.root / 'signature.json'
        path.write_bytes(encode(json.loads(path.read_bytes()) | dict(manifest_sha256=sha(raw))))
        with self.assertRaisesRegex(Refusal, 'SIGNATURE_INVALID'):
            self.stage()
        self.sign()
        with patch.dict(sys.modules, {'cryptography.exceptions': None}), self.assertRaisesRegex(Refusal, 'VERIFIER_UNAVAILABLE'):
            self.stage()
        self.spec['publicKeyPem'] = public(Ed25519PrivateKey.generate()).decode()
        with self.assertRaisesRegex(Refusal, 'SIGNATURE_INVALID'):
            self.stage()

    def test_signed_paths_profile_and_id_are_checked(self):
        for name in ('/abs', '../x', 'a/../x', 'a\\b', 'a//b', 'a\0b', 'a\nb', 'a\x7fb'):
            self.sign(name)
            with self.subTest(name=name), self.assertRaisesRegex(Refusal, 'PATH_DENIED'):
                self.stage()
        for changes in (dict(snapshot_id='2' * 64), dict(image_profile='cpu')):
            self.sign(**changes)
            with self.assertRaisesRegex(Refusal, 'INVALID_MANIFEST'):
                self.stage()

    def test_missing_extra_symlink_fifo_socket_hardlink_and_same_size_tamper(self):
        for extra in (self.root / 'extra', self.payload / 'extra'):
            extra.touch()
            with self.assertRaises(Refusal):
                self.stage()
            extra.unlink()
        self.source.unlink()
        with self.assertRaises(Refusal):
            self.stage()
        original = self.base / 'original'
        original.write_bytes(b'pass')
        sock = self.stack.enter_context(socket.socket(socket.AF_UNIX))
        for create in (lambda: self.source.symlink_to(original), lambda: os.mkfifo(self.source),
                       lambda: sock.bind(str(self.source)), lambda: os.link(original, self.source),
                       lambda: self.source.write_bytes(b'longer'), lambda: self.source.write_bytes(b'fail')):
            create()
            with self.assertRaises(Refusal):
                self.stage()
            self.source.unlink()

    def test_linked_ancestor_and_payload(self):
        alias = self.base / 'alias'
        alias.symlink_to(self.base)
        self.spec['snapshotDirectory'] = str(alias / self.root.name)
        with self.assertRaises(Refusal):
            self.stage()
        self.spec['snapshotDirectory'] = str(self.root)
        self.payload.rename(self.base / 'tree')
        self.payload.symlink_to(self.base / 'tree')
        with self.assertRaises(Refusal):
            self.stage()

    def test_secret_files_are_refused_even_when_signed_or_aliased(self):
        for name in ('.env', '.env.production', 'credentials.env', 'ed25519-private.pem', '.ssh/id_rsa', 'private.key'):
            self.sign(name)
            with self.subTest(name=name), self.assertRaisesRegex(Refusal, 'SECRET_DENIED'):
                self.stage()
        data = b'-----BEGIN PRIVATE KEY-----'
        self.sign(data=data)
        self.source.write_bytes(data)
        with self.assertRaisesRegex(Refusal, 'SECRET_DENIED'):
            self.stage()
        with self.assertRaisesRegex(Refusal, 'SECRET_DENIED'):
            Snapshot(self.stack, self.payload, self.task, [dict(name='data', path='main.py', maxBytes=64)],
                     64, 1, lambda: None)

    def test_secret_mounts_and_python_environment(self):
        key = self.base / 'ed25519-private.pem'
        key.touch()
        for kind, path in [('whitebox', key), ('runtime', self.base)]:
            with self.assertRaisesRegex(Refusal, 'SECRET_DENIED'):
                command(dict(mode='L1_BWRAP', python='/usr/bin/python3', deployment=dict(kind=kind, root=str(path))),
                        self.task, 'job', False, [], 'digest')
        runtime = self.base / 'deps'
        runtime.mkdir()
        (runtime / 'asset').write_bytes(b'-----BEGIN PRIVATE KEY-----')
        with self.assertRaisesRegex(Refusal, 'SECRET_DENIED'):
            command(dict(mode='L1_BWRAP', python='/usr/bin/python3', deployment=dict(kind='deps', root=str(runtime))),
                    self.task, 'job', False, [], 'digest')
        for changes in (dict(env={'API_KEY': 'test'}), dict(mounts=[str(key)]), dict(ACCESS_TOKEN='test')):
            with self.assertRaises(Refusal):
                self.argv(**changes)
        names = ['PYTHONPATH', 'PYTHONSTARTUP', 'PYTHONUSERBASE', 'PYTHONINSPECT', 'PYTHONHOME', 'API_SECRET']
        with patch.dict(os.environ, dict.fromkeys(names, '/untrusted')):
            self.assertFalse(set(names).intersection(launcher_env()))
            self.assertNotIn('/untrusted', self.argv(mode='L1_BWRAP', image='gis-oci-cpu'))

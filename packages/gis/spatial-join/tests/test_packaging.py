"""Packed worker validation rejects the release defect before native execution."""
import hashlib
import io
from pathlib import Path
import runpy
import tarfile

import pytest


verify_packed_backend = runpy.run_path(str(Path(__file__).resolve().parents[1]/'test-isolated.py'))['verify_packed_backend']


@pytest.mark.parametrize('worker', [None, b'changed worker', b'approved worker'])
def test_packed_worker_must_exist_and_match_source(tmp_path, worker):
    source = tmp_path/'source'
    (source/'src').mkdir(parents=True)
    (source/'src/backend.py').write_bytes(b'approved worker')
    archive = tmp_path/'artifact.tgz'
    with tarfile.open(archive, 'w:gz') as packed:
        if worker is not None:
            entry = tarfile.TarInfo('package/lib/backend.py')
            entry.size = len(worker)
            packed.addfile(entry, io.BytesIO(worker))
    with tarfile.open(archive) as packed:
        if worker is None:
            with pytest.raises(RuntimeError, match='missing lib/backend.py'):
                verify_packed_backend(packed, source)
        elif worker != b'approved worker':
            with pytest.raises(RuntimeError, match='differs from src/backend.py'):
                verify_packed_backend(packed, source)
        else:
            digest = hashlib.sha256(worker).hexdigest()
            assert verify_packed_backend(packed, source) == {'sourceSha256': digest, 'packedSha256': digest}

"""Run the installed Python worker with real PDAL and synthetic LAS bytes."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest


@pytest.fixture
def worker(tmp_path):
    artifact = Path(os.environ['GIS_TEST_ARTIFACT']).resolve(strict=True)
    backend = artifact / 'lib/backend.py'
    root = tmp_path / 'workspace'
    staging = tmp_path / 'staging'
    root.mkdir()
    staging.mkdir()
    source = root / 'source.las'
    subprocess.run(['node', str(Path(__file__).with_name('fixture.mjs')), str(source)], check=True)
    job = {
        'request': {'input': source.name, 'output': 'out.las', 'dimension': 'Intensity', 'minimum': 20, 'maximum': 30},
        'root': str(root), 'identity': {'sessionId': 'backend-session', 'callId': 'backend-call'},
        'maxFileBytes': 1024 * 1024, 'maxPoints': 100, 'timeoutMs': 30_000,
    }

    def invoke(**overrides):
        job['request'].update(overrides)
        path = staging / 'job.json'
        path.write_text(json.dumps(job))
        result = subprocess.run([sys.executable, '-I', '-B', str(backend), str(path)], cwd=staging,
                                capture_output=True, text=True, timeout=30)
        assert result.returncode == 0, result.stderr
        return json.loads(result.stdout)

    return source, root / 'out.las', invoke


def test_intensity_boundaries_preserve_complete_records(worker):
    source, output, invoke = worker
    before = source.read_bytes()
    receipt = invoke()
    assert receipt['qc'] == 'VERIFIED_READBACK', receipt
    assert receipt['input']['pointCount'] == 4
    assert receipt['output']['pointCount'] == 2
    assert receipt['output']['bounds'] == [1, 2, 2, 3, 4, 5]
    actual = output.read_bytes()
    assert receipt['output']['sha256'] == hashlib.sha256(actual).hexdigest()
    assert actual[227:] == before[247:287]
    assert before == source.read_bytes()


@pytest.mark.parametrize('offset,byte', [(104, 128), (100, 1), (25, 4)])
def test_rejects_compressed_vlr_and_unverified_layouts(worker, offset, byte):
    source, output, invoke = worker
    altered = bytearray(source.read_bytes())
    altered[offset] = byte
    source.write_bytes(altered)
    assert invoke()['error'] == 'FORMAT_UNSUPPORTED'
    assert not output.exists()
    assert source.read_bytes() == altered


def test_empty_range_leaves_no_output(worker):
    source, output, invoke = worker
    before = source.read_bytes()
    assert invoke(minimum=11, maximum=19)['error'] == 'EMPTY_RESULT'
    assert not output.exists()
    assert source.read_bytes() == before

"""Host acceptance entry includes the actual package build, tarball and native lifecycle."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile


def test_isolated_packed_native_tools():
    repo = Path(__file__).resolve().parents[4]
    # Git supplies the controlling checkout; never infer a sibling task or mutable env.
    common = Path(subprocess.check_output(['git','-C',str(repo),'rev-parse','--path-format=absolute','--git-common-dir'],text=True).strip())
    host = Path(os.environ.get('OVERLAY_TEST_HOST', str(common.parent)))
    with tempfile.TemporaryDirectory(prefix='overlay-acceptance-',dir=os.environ['GIS_TASK_OUTPUT']) as directory:
        output = Path(directory)
        child = subprocess.run([sys.executable,'-B',str(Path(__file__).with_name('test-isolated.py')),'--host',str(host),'--output',str(output)],text=True,capture_output=True,timeout=180)
        report_path = output/'overlay-results.json'
        report = json.loads(report_path.read_text()) if report_path.exists() else {}
        evidence = Path(os.environ['GIS_TASK_OUTPUT'])/'pytest-native-evidence.json'
        evidence.write_text(json.dumps(dict(report,stdout=child.stdout,stderr=child.stderr,returncode=child.returncode),indent=2)+'\n')
        assert child.returncode == 0, child.stdout + child.stderr
        assert report['instanceRemoved'] is True
        assert len(report['runs']) == 5 and all(run['returncode']==0 for run in report['runs'])
        assert 'package/lib/backend.py' in report['artifact']['files']
        assert report['sourceHashes'] and len(report['artifact']['sha256']) == 64

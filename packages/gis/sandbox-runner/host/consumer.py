"""Trusted first process in the compute namespace. No worker runs before verification."""
import hashlib
import json
import os
from pathlib import Path
import resource
import shutil
import sys

frozen = Path('/app/manifest.json').read_bytes()
if hashlib.sha256(frozen).hexdigest() != sys.argv[1]:
    sys.exit(121)
manifest = json.loads(frozen)
if hashlib.sha256(Path('/app/backend.py').read_bytes()).hexdigest() != manifest['backend']:
    sys.exit(121)
for mount in ('/', '/output'):
    if manifest['oci'] and shutil.disk_usage(mount).free < manifest['reserve']:
        sys.exit(120)
for directory, files in manifest['files'].items():
    if set(os.listdir(directory)) != files.keys():
        sys.exit(121)
    for name, digest in files.items():
        path = Path(directory) / name
        if path.is_symlink() or not path.is_file():
            sys.exit(121)
        with path.open('rb') as file:
            if hashlib.file_digest(file, 'sha256').hexdigest() != digest:
                sys.exit(121)
resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
limit = manifest['outputBytes']
resource.setrlimit(resource.RLIMIT_FSIZE, (limit, limit))
os.execv(manifest['python'], [manifest['python'], '-I', '-B', '/app/backend.py', *sys.argv[2:]])

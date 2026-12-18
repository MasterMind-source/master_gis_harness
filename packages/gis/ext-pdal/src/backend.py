"""Check the installed PDAL pair before running the fixed statistics pipeline."""
import hashlib
import json
from pathlib import Path
import resource
import subprocess
import sys

job = json.load(sys.stdin)
binary = '/usr/bin/pdal'
for path, expected in [(binary, job['binarySha256']), ('/usr/lib64/libpdalcpp.so.19', job['librarySha256'])]:
    with open(path, 'rb') as file:
        if hashlib.file_digest(file, 'sha256').hexdigest() != expected:
            sys.exit(1)

for key, value in [(resource.RLIMIT_AS, 536870912), (resource.RLIMIT_CPU, 30),
                   (resource.RLIMIT_FSIZE, 1048576), (resource.RLIMIT_NOFILE, 64)]:
    resource.setrlimit(key, (value, value))
if job['probe']:
    print(json.dumps({flag: subprocess.check_output([binary, '--' + flag], text=True)
                      for flag in ('version', 'drivers')}))
else:
    metadata = Path('/tmp/metadata.json')
    subprocess.run([binary, 'pipeline', '/input/pipeline.json', '--stream', '--metadata', str(metadata)],
                   check=True, stdout=subprocess.DEVNULL)
    sys.stdout.buffer.write(metadata.read_bytes())

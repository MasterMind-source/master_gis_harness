"""Generate or check a GIS build lock from a staged local CPU image and pinned inputs.

Stage and validate gis-oci-cpu:v7 for the target architecture before running this
command. The scientific requirements must already be resolved for that target.
The command inspects the configured Docker image store and reads lock inputs without pulling images.
"""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
CPU_IMAGE = 'gis-oci-cpu:v7'
PIN = re.compile(r'([a-zA-Z0-9][\w.-]*)==[a-zA-Z0-9][\w.+!-]*(?:\s+--hash=sha256:[a-f0-9]{64})+', re.ASCII)


def scientific_digest(path):
    data = path.read_bytes()
    names = set()
    for line in data.decode('utf-8').replace('\\\r\n', ' ').replace('\\\n', ' ').splitlines():
        pin = line.partition('#')[0].strip()
        if not pin:
            continue
        match = PIN.fullmatch(pin)
        if not match:
            raise ValueError(f'{path.name} requires exact package pins with SHA-256 wheel hashes')
        name = re.sub(r'[-_.]+', '-', match[1]).lower()
        if name in names:
            raise ValueError(f'{path.name} has duplicate package pins')
        names.add(name)
    if not names:
        raise ValueError(f'{path.name} contains no package pins')
    return hashlib.sha256(data).hexdigest()


def base_id(arch):
    try:
        inspected = subprocess.run(
            ['docker', 'image', 'inspect', '--format', '{{.Os}} {{.Architecture}} {{.Id}}', CPU_IMAGE],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            text=True, timeout=15, check=True,
        )
    except (OSError, subprocess.SubprocessError) as error:
        raise ValueError(f'Cannot inspect the local {CPU_IMAGE} image') from error
    fields = inspected.stdout.split()
    if len(fields) != 3 or fields[:2] != ['linux', arch] or not re.fullmatch(r'sha256:[a-f0-9]{64}', fields[2]):
        raise ValueError(f'{CPU_IMAGE} must have a valid image ID for linux/{arch}')
    return fields[2]


def generate(root, arch):
    """Return the fields consumed by build.py for this OCI architecture."""
    requirements = 'requirements.lock' if arch == 'amd64' else f'requirements.{arch}.lock'
    scientific = scientific_digest(root / 'gis-oci-sci' / requirements)
    gpu = root / 'gis-oci-gpu'
    try:
        records, wheels = runpy.run_path(str(gpu / 'wheel_lock.py'))['read_lock']()
    except (SystemExit, ValueError) as error:
        raise ValueError('Invalid GPU wheel lock syntax') from error
    if not records or not wheels:
        raise ValueError('GPU wheel lock requires distribution and pure-wheel pins')
    return dict(targetArch=arch, scientificRequirementsSha256=scientific,
                gpuWheelsSha256=hashlib.sha256((gpu / 'wheels.txt').read_bytes()).hexdigest(), gpuBaseId=base_id(arch))


def main(argv=None, *, root=HERE):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--target-arch', required=True, metavar='ARCH', help='OCI architecture, e.g. amd64 or arm64')
    parser.add_argument('--check', action='store_true', help='verify the existing lock against current inputs')
    args = parser.parse_args(argv)
    arch = args.target_arch
    if not re.fullmatch(r'[a-z][a-z0-9]{1,15}', arch):
        parser.error('invalid OCI architecture')
    path = root / 'build-locks' / f'{arch}.json'
    try:
        expected = generate(root, arch)
        if args.check:
            if json.loads(path.read_bytes()) != expected:
                raise ValueError(f'{path.name} differs from the inspected image or lock inputs')
            return
        data = json.dumps(expected, indent=2) + '\n'
        with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', newline='\n', dir=path.parent,
                                         delete=False) as staged:
            temporary = Path(staged.name)
            try:
                staged.write(data)
                staged.close()
                os.replace(temporary, path)
            finally:
                temporary.unlink(missing_ok=True)
    except (OSError, ValueError) as error:
        parser.exit(1, f'{error}\n')


if __name__ == '__main__':
    main()

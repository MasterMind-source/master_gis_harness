"""Generate or check a GIS build lock from a staged local CPU image and pinned inputs.

Stage and validate gis-oci-cpu:v7 for the target architecture before running this
command. For the first ARM64 lock, run build.py gis-oci-cpu OUTPUT --bootstrap-lock
on native Linux ARM64, validate the isolated image, then use --target-arch arm64
--bootstrap-lock here. Promote the verified ID to gis-oci-cpu:v7 before normal
--check or GPU builds. Scientific requirements must already be resolved for the target.
The command inspects the configured Docker image store and reads lock inputs without pulling images.
"""

import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import runpy
import subprocess
import sys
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


def base_id(arch, image=CPU_IMAGE):
    try:
        inspected = subprocess.run(
            ['docker', 'image', 'inspect', '--format', '{{.Os}} {{.Architecture}} {{.Id}}', image],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            text=True, timeout=15, check=True,
        )
    except (OSError, subprocess.SubprocessError) as error:
        raise ValueError(f'Cannot inspect the local {image} image') from error
    fields = inspected.stdout.split()
    if len(fields) != 3 or fields[:2] != ['linux', arch] or not re.fullmatch(r'sha256:[a-f0-9]{64}', fields[2]):
        raise ValueError(f'{image} must have a valid image ID for linux/{arch}')
    return fields[2]


def generate(root, arch, *, bootstrap=False):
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
    image = f'gis-oci-cpu:bootstrap-{arch}' if bootstrap else CPU_IMAGE
    return dict(targetArch=arch, scientificRequirementsSha256=scientific,
                gpuWheelsSha256=hashlib.sha256((gpu / 'wheels.txt').read_bytes()).hexdigest(), gpuBaseId=base_id(arch, image))


def main(argv=None, *, root=HERE):
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument('--target-arch', required=True, metavar='ARCH', help='OCI architecture, e.g. amd64 or arm64')
    parser.add_argument('--check', action='store_true', help='verify the existing lock against current inputs')
    parser.add_argument('--bootstrap-lock', action='store_true',
                        help='create or check the first arm64 lock against gis-oci-cpu:bootstrap-arm64')
    args = parser.parse_args(argv)
    arch = args.target_arch
    if not re.fullmatch(r'[a-z][a-z0-9]{1,15}', arch):
        parser.error('invalid OCI architecture')
    if args.bootstrap_lock and (arch != 'arm64' or sys.platform != 'linux'
                                or platform.machine().lower() not in ('arm64', 'aarch64')):
        parser.error('--bootstrap-lock requires --target-arch arm64 on a native Linux arm64 host')
    path = root / 'build-locks' / f'{arch}.json'
    try:
        expected = generate(root, arch, bootstrap=args.bootstrap_lock)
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
                if args.bootstrap_lock:
                    os.link(temporary, path)  # Never replace an existing lock during bootstrap.
                else:
                    os.replace(temporary, path)
            finally:
                temporary.unlink(missing_ok=True)
    except (OSError, ValueError) as error:
        status = 'LIMITED: ' if arch == 'arm64' else ''
        parser.exit(1, f'{status}{error}\n')


if __name__ == '__main__':
    main()

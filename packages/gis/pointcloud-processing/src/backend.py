"""Private worker for the PDAL LAS 1.2 range recipe on Linux."""
import contextlib
import hashlib
import json
import math
import os
from pathlib import Path
import re
import resource
import stat
import struct
import subprocess
import sys


PDAL = '/usr/bin/pdal'
SETPRIV = '/usr/bin/setpriv'
ENOSYS = '/usr/bin/enosys'
VERSION = '2.9.3'
HEADER_SIZE = 227
RECORD_SIZE = 20
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
NAME = re.compile(r'[A-Za-z0-9_. -]+')


class Refusal(Exception):
    """Failure with a stable code and no published artifact."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def path_parts(path):
    if not isinstance(path, str) or not 1 <= len(path) <= 1024:
        raise Refusal('PATH_DENIED', 'Use a workspace-relative LAS path.')
    parts = path.split('/')
    if any(part in ('.', '..') or not NAME.fullmatch(part) for part in parts):
        raise Refusal('PATH_DENIED', 'Use a normalized workspace-relative LAS path.')
    if not parts[-1].lower().endswith('.las') or parts[-1].lower().endswith('.copc.las'):
        raise Refusal('FORMAT_UNSUPPORTED', 'Use a plain uncompressed .las filename.')
    return parts


@contextlib.contextmanager
def directory(parts, parent=None):
    """Pin the directory after opening every component without following links."""
    fd = os.dup(parent) if parent is not None else os.open('/', DIRECTORY)
    try:
        for part in parts:
            try:
                child = os.open(part, DIRECTORY, dir_fd=fd)
            except OSError as error:
                raise Refusal('PATH_DENIED', 'Workspace directories must exist and contain no symbolic links.') from error
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


def new_destination(parent, name):
    try:
        os.stat(name, dir_fd=parent, follow_symlinks=False)
    except FileNotFoundError:
        return
    raise Refusal('OUTPUT_EXISTS', 'Choose a fresh output filename.')


def snapshot(parent, name, target, max_bytes, stack):
    """Copy bounded source bytes while retaining the read-only source descriptor."""
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    except OSError as error:
        raise Refusal('PATH_DENIED', 'Use an existing regular input file without links.') from error
    source = stack.enter_context(os.fdopen(fd, 'rb', buffering=0))
    before = os.fstat(fd)
    if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
        raise Refusal('PATH_DENIED', 'Input must be a regular file with one directory entry.')
    if before.st_size > max_bytes:
        raise Refusal('BUDGET_EXCEEDED', 'Input exceeds the configured file size limit.')
    with target.open('xb') as copy:
        remaining = before.st_size
        while remaining:
            block = source.read(min(remaining, 1024 * 1024))
            if not block:
                raise Refusal('INPUT_CHANGED', 'Input changed while being copied.')
            copy.write(block)
            remaining -= len(block)
    unchanged(fd, parent, name, before)
    return fd, before


def unchanged(fd, parent, name, before):
    def revision(info):
        return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns, info.st_nlink

    try:
        current = os.stat(name, dir_fd=parent, follow_symlinks=False)
    except FileNotFoundError as error:
        raise Refusal('INPUT_CHANGED', 'Source was removed during filtering.') from error
    if revision(current) != revision(before) or revision(os.fstat(fd)) != revision(before):
        raise Refusal('INPUT_CHANGED', 'Source changed during filtering.')


def layout(path, max_points):
    with path.open('rb') as file:
        header = file.read(HEADER_SIZE)
    if len(header) != HEADER_SIZE or header[:4] != b'LASF' or header[24:26] != b'\x01\x02':
        raise Refusal('FORMAT_UNSUPPORTED', 'Input must be LAS 1.2.')
    size, offset, vlrs, point_format, length, points = struct.unpack_from('<HIIBHI', header, 94)
    if (size, offset, vlrs, point_format, length) != (HEADER_SIZE, HEADER_SIZE, 0, 0, RECORD_SIZE):
        raise Refusal('FORMAT_UNSUPPORTED', 'Use uncompressed point format 0 without VLRs or extra dimensions.')
    if not 0 < points <= max_points:
        raise Refusal('BUDGET_EXCEEDED', 'Point count must be nonzero and within the configured limit.')
    if path.stat().st_size != HEADER_SIZE + points * RECORD_SIZE:
        raise Refusal('FORMAT_UNSUPPORTED', 'Point records must exactly match the LAS header.')
    scale_offset = struct.unpack_from('<6d', header, 131)
    if header[104] != 0 or not all(math.isfinite(value) for value in scale_offset) or min(scale_offset[:3]) <= 0:
        raise Refusal('FORMAT_UNSUPPORTED', 'LAS scales must be positive and offsets must be finite.')
    return points, scale_offset


def inspect_records(path, count, scale_offset, request=None):
    """Read complete records and hash the ordered subset, including attributes."""
    lows = [math.inf] * 3
    highs = [-math.inf] * 3
    total = 0
    selected = 0
    ordered = hashlib.sha256()
    digest = hashlib.sha256()
    with path.open('rb') as file:
        digest.update(file.read(HEADER_SIZE))
        while block := file.read(RECORD_SIZE * 4096):
            digest.update(block)
            for start in range(0, len(block), RECORD_SIZE):
                record = block[start:start + RECORD_SIZE]
                x, y, z, intensity = struct.unpack_from('<iiiH', record)
                xyz = [value * scale_offset[i] + scale_offset[i + 3] for i, value in enumerate((x, y, z))]
                if not all(map(math.isfinite, xyz)):
                    raise Refusal('FORMAT_UNSUPPORTED', 'All LAS coordinates must be finite.')
                for i, value in enumerate(xyz):
                    lows[i] = min(lows[i], value)
                    highs[i] = max(highs[i], value)
                total += 1
                if request:
                    value = xyz[2] if request['dimension'] == 'Z' else intensity
                    if not request['minimum'] <= value <= request['maximum']:
                        continue
                selected += 1
                ordered.update(record)
    if total != count:
        raise Refusal('OUTPUT_QC_FAILED', 'Read-back count differs from the LAS header.')
    info = {'pointCount': count, 'sizeBytes': HEADER_SIZE + count * RECORD_SIZE,
            'sha256': digest.hexdigest(), 'bounds': lows + highs}
    return info, selected, ordered.digest()


def prepare_confinement():
    try:
        subprocess.run(
            [ENOSYS, '-s', 'socket', '-s', 'socketpair', '-s', 'io_uring_setup',
             '-s', 'setsid', '-s', 'setpgid', '--dump=no-network.bpf'],
            env={'PATH': '/usr/bin', 'LC_ALL': 'C'}, stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True,
        )
    except (OSError, subprocess.CalledProcessError) as error:
        raise Refusal('BACKEND_UNAVAILABLE', 'The runtime must provide the Linux seccomp filter compiler.') from error


def pdal(*args):
    # A fixed environment keeps user plugin paths and network-backed PROJ lookups out of the recipe.
    env = {'PATH': '/usr/bin', 'HOME': os.getcwd(), 'TMPDIR': os.getcwd(), 'XDG_CACHE_HOME': os.getcwd(),
           'LC_ALL': 'C', 'PROJ_NETWORK': 'OFF', 'GDAL_CONFIG_FILE': '/dev/null', 'GDAL_PAM_ENABLED': 'NO',
           'GDAL_DRIVER_PATH': 'disable', 'PDAL_DRIVER_PATH': '', 'OMP_NUM_THREADS': '1'}
    argv = [SETPRIV, '--nnp', '--seccomp-filter', str(Path('no-network.bpf').resolve()), '--landlock-access', 'fs']
    for access, path in (
        ('execute,read-file', PDAL),
        ('execute,read-file,read-dir', '/usr/lib64'),
        ('read-file,read-dir', '/usr/share'),
        ('read-file,read-dir', '/etc'),
        ('read-file', '/dev/null'),
        ('read-file,read-dir,write-file,make-reg,truncate', os.getcwd()),
    ):
        argv.extend(('--landlock-rule', f'path-beneath:{access}:{path}'))
    try:
        with open('pdal.stdout', 'wb') as stdout, open('pdal.stderr', 'wb') as stderr:
            subprocess.run([*argv, PDAL, *args], env=env, stdin=subprocess.DEVNULL, stdout=stdout, stderr=stderr, check=True)
    except FileNotFoundError as error:
        raise Refusal('BACKEND_UNAVAILABLE', 'Install the configured PDAL host runtime.') from error
    except subprocess.CalledProcessError as error:
        if error.returncode in (126, 127):
            raise Refusal('BACKEND_UNAVAILABLE', 'PDAL execution or Linux confinement is unavailable.') from error
        raise Refusal('PROCESS_FAILED', 'PDAL failed while executing the fixed LAS recipe.') from error
    with open('pdal.stderr', 'rb') as stderr:
        if stderr.read(8193).__len__() > 8192:
            raise Refusal('BUDGET_EXCEEDED', 'PDAL diagnostics exceed the read limit.')
    with open('pdal.stdout', 'rb') as stdout:
        result = stdout.read(64 * 1024 + 1)
    if len(result) > 64 * 1024:
        raise Refusal('BUDGET_EXCEEDED', 'PDAL diagnostics exceed the read limit.')
    return result


def verify_readback(path, info):
    stats = json.loads(pdal('info', '--driver', 'readers.las', '--stats', '--dimensions', 'X,Y,Z', str(path)))
    axes = {entry['name']: entry for entry in stats['stats']['statistic']}
    for index, axis in enumerate('XYZ'):
        coordinate = axes[axis]
        if coordinate['count'] != info['pointCount'] or any(
            not math.isclose(coordinate[key], info['bounds'][offset + index], rel_tol=1e-9, abs_tol=1e-9)
            for key, offset in (('minimum', 0), ('maximum', 3))
        ):
            raise Refusal('OUTPUT_QC_FAILED', 'PDAL read-back count or bounds differ from the LAS records.')


def validate(request):
    if not isinstance(request, dict) or set(request) != {'input', 'output', 'dimension', 'minimum', 'maximum'}:
        raise Refusal('INVALID_ARGUMENT', 'Supply exactly input, output, dimension, minimum, and maximum.')
    dimension = request['dimension']
    low, high = request['minimum'], request['maximum']
    if dimension not in ('Z', 'Intensity') or any(
        type(value) not in (int, float) or not -1e100 <= value <= 1e100 for value in (low, high)
    ) or low > high:
        raise Refusal('INVALID_ARGUMENT', 'Use an ordered finite Z or Intensity range.')
    if dimension == 'Intensity' and not 0 <= low <= high <= 65535:
        raise Refusal('INVALID_ARGUMENT', 'Intensity bounds must be between 0 and 65535.')
    return path_parts(request['input']), path_parts(request['output'])


def publish(path, parent, name):
    # An unnamed inode allows atomic no-overwrite publication on the destination filesystem.
    fd = os.open('.', os.O_TMPFILE | os.O_RDWR, 0o600, dir_fd=parent)
    with os.fdopen(fd, 'wb') as output, path.open('rb') as source:
        while block := source.read(1024 * 1024):
            output.write(block)
        output.flush()
        os.fsync(fd)
        Path('publishing').touch(exist_ok=False)
        try:
            os.link(f'/proc/self/fd/{fd}', name, dst_dir_fd=parent, follow_symlinks=True)
        except FileExistsError as error:
            raise Refusal('OUTPUT_EXISTS', 'Destination was created by another operation.') from error
        except OSError as error:
            raise Refusal('PATH_DENIED', 'The destination filesystem must support exclusive LAS publication.') from error


def run(job):
    request = job['request']
    input_parts, output_parts = validate(request)
    max_bytes, max_points = job['maxFileBytes'], job['maxPoints']
    # Limits are inherited by every PDAL subprocess. Input and output share the LAS size ceiling.
    resource.setrlimit(resource.RLIMIT_FSIZE, (max(max_bytes, 64 * 1024),) * 2)
    resource.setrlimit(resource.RLIMIT_AS, (1024 * 1024 * 1024,) * 2)
    resource.setrlimit(resource.RLIMIT_CPU, (max(1, int(job['timeoutMs'] / 1000)),) * 2)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    with contextlib.ExitStack() as stack:
        root_parts = Path(job['root']).parts[1:]
        root = stack.enter_context(directory(root_parts))
        source = stack.enter_context(directory(input_parts[:-1], root))
        destination = stack.enter_context(directory(output_parts[:-1], root))
        new_destination(destination, output_parts[-1])
        staged_input, staged_output = Path('input.las'), Path('output.las')
        source_fd, before = snapshot(source, input_parts[-1], staged_input, max_bytes, stack)
        count, scale_offset = layout(staged_input, max_points)
        input_info, kept, expected = inspect_records(staged_input, count, scale_offset, request)
        if not kept:
            raise Refusal('EMPTY_RESULT', 'The range retained no points. No output was created.')
        prepare_confinement()
        if not re.search(rb'(?m)^pdal 2\.9\.3 \(git-version: Release\)\s*$', pdal('--version')):
            raise Refusal('VERSION_UNSUPPORTED', 'The LAS recipe requires PDAL 2.9.3 Release.')
        params = {key: request[key] for key in ('dimension', 'minimum', 'maximum')}
        limits = f"{params['dimension']}[{params['minimum']}:{params['maximum']}]"
        pipeline = [
            {'type': 'readers.las', 'filename': str(staged_input)},
            {'type': 'filters.range', 'limits': limits},
            {'type': 'writers.las', 'filename': str(staged_output), 'minor_version': 2,
             'dataformat_id': 0, 'compression': False, 'forward': 'scale,offset'},
        ]
        Path('pipeline.json').write_text(json.dumps({'pipeline': pipeline}), encoding='utf-8')
        pdal('pipeline', 'pipeline.json')
        try:
            out_count, out_scale_offset = layout(staged_output, max_points)
            output_info, _, actual = inspect_records(staged_output, out_count, out_scale_offset)
            if kept != out_count or expected != actual or scale_offset != out_scale_offset:
                raise Refusal('OUTPUT_QC_FAILED', 'Read-back points or coordinate encoding differ from the expected subset.')
            verify_readback(staged_output, output_info)
        except (Refusal, ValueError, KeyError, TypeError, OSError) as error:
            raise Refusal('OUTPUT_QC_FAILED', 'The new LAS failed point, attribute, or bounds verification.') from error
        unchanged(source_fd, source, input_parts[-1], before)
        with open(PDAL, 'rb') as binary:
            backend_hash = hashlib.file_digest(binary, 'sha256').hexdigest()
        receipt = {
            'tool': 'pointcloud.filter', 'qc': 'VERIFIED_READBACK', 'scientificValidation': 'UNVERIFIED',
            'input': {'path': request['input'], **input_info}, 'output': {'path': request['output'], **output_info},
            'removed': count - out_count,
            'provenance': {**job['identity'], 'backend': 'PDAL', 'version': VERSION,
                           'binarySha256': backend_hash, 'recipe': 'las-range/v1', 'parameters': params},
        }
        serialized = json.dumps(receipt, allow_nan=False, separators=(',', ':'))
        if len(serialized) > 8192:
            raise Refusal('BUDGET_EXCEEDED', 'The receipt exceeds the tool output limit.')
        # Refuse if the destination directory was replaced after it was opened.
        with directory(root_parts + tuple(output_parts[:-1])) as current:
            if not os.path.samestat(os.fstat(current), os.fstat(destination)):
                raise Refusal('PATH_DENIED', 'The output directory changed during filtering.')
        publish(staged_output, destination, output_parts[-1])
        return serialized


def main():
    try:
        with open(sys.argv[1], encoding='utf-8') as file:
            job = json.load(file)
        print(run(job), flush=True)
    except Refusal as error:
        print(json.dumps({'error': error.code, 'message': str(error)}), flush=True)
    except OSError:
        # The runner consults the publication marker if a post-publication write fails.
        raise SystemExit(1)


if __name__ == '__main__':
    main()

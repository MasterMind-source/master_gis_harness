"""Audit the publisher's original COLMAP PINHOLE pose exports."""
import csv
from hashlib import file_digest
import json
from math import fsum, hypot, isfinite
from pathlib import Path
import re
import resource
import sys


sys.path.insert(0, str(Path(__file__).parent))
from profile_worker import ProfileRefusal, select_profile


PROFILE = json.loads(Path('/app/backend-profile.json').read_text())
LIMITS = PROFILE['limits']
MANIFEST_FIELDS = ['filename', 'group', 'bytes', 'sha256', 'width', 'height', 'datetime', 'lat', 'lon', 'alt_m', 'gps_valid']
FILENAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,119}\.JPG')
HASH = re.compile(r'[0-9a-f]{64}')
POSITIVE_INTEGER = re.compile(r'[1-9][0-9]{0,14}')


class Rejected(Exception):
    """A bounded reader failure reported to the host."""


def unsigned(value):
    if not POSITIVE_INTEGER.fullmatch(value):
        raise Rejected('INPUT_FORMAT')
    return int(value)


def dimensions(width, height):
    pair = unsigned(width), unsigned(height)
    if not all(0 < value <= 32768 for value in pair):
        raise Rejected('INPUT_FORMAT')
    return pair


def read_manifest(file):
    frames = {}
    csv.field_size_limit(4096)
    with file.open(encoding='utf-8-sig', newline='') as stream:
        reader = csv.DictReader(stream, strict=True)
        if reader.fieldnames != MANIFEST_FIELDS:
            raise Rejected('INPUT_FORMAT')
        for row in reader:
            if len(frames) >= LIMITS['maxRecords']:
                raise Rejected('BUDGET_EXCEEDED')
            if None in row or any(value is None for value in row.values()):
                raise Rejected('INPUT_FORMAT')
            name = row['filename']
            if not FILENAME.fullmatch(name) or name in frames or not HASH.fullmatch(row['sha256']):
                raise Rejected('INPUT_FORMAT')
            unsigned(row['bytes'])
            frames[name] = dimensions(row['width'], row['height'])
    return frames


def read_cameras(file, settings):
    cameras = {}
    for line in file.read_text(encoding='utf-8').splitlines():
        if not line.strip() or line.startswith('#'):
            continue
        if len(cameras) >= LIMITS['maxRecords']:
            raise Rejected('BUDGET_EXCEEDED')
        fields = line.split()
        if len(fields) != 8 or fields[1] != 'PINHOLE':
            raise Rejected('INPUT_FORMAT')
        identifier = unsigned(fields[0])
        width, height = dimensions(*fields[2:4])
        fx, fy, cx, cy = map(float, fields[4:])
        if (identifier in cameras or not all(isfinite(value) for value in (fx,fy,cx,cy))
                or min(fx,fy) <= 0 or not 0 <= cx <= width or not 0 <= cy <= height
                or abs(cx / width - 0.5) > settings['maxPrincipalPointOffsetFraction']
                or abs(cy / height - 0.5) > settings['maxPrincipalPointOffsetFraction']):
            raise Rejected('CAMERA_MISMATCH')
        cameras[identifier] = width, height
    return cameras


def camera_center(quaternion, translation, settings):
    norm = hypot(*quaternion)
    error = abs(norm-1)
    if not isfinite(norm) or error > settings['maxQuaternionNormError']:
        raise Rejected('ROTATION_INVALID')
    if any(not isfinite(value) or abs(value)>settings['maxTranslation'] for value in translation):
        raise Rejected('INPUT_FORMAT')
    w,x,y,z = [component/norm for component in quaternion]
    rotation = (
        (1-2*(y*y+z*z), 2*(x*y-w*z), 2*(x*z+w*y)),
        (2*(x*y+w*z), 1-2*(x*x+z*z), 2*(y*z-w*x)),
        (2*(x*z-w*y), 2*(y*z+w*x), 1-2*(x*x+y*y)),
    )
    center = [-fsum(rotation[axis][column]*translation[axis] for axis in range(3)) for column in range(3)]
    return center, error


def read_poses(file, manifest, cameras, settings):
    lines = file.read_text(encoding='utf-8').splitlines()
    while lines and lines[0].startswith('#'):
        lines.pop(0)
    if not lines or len(lines) % 2:
        raise Rejected('INPUT_FORMAT')
    used_names = set()
    used_ids = set()
    used_cameras = set()
    rows = []
    for header, observations in zip(lines[::2],lines[1::2]):
        if observations.strip():
            raise Rejected('OBSERVATIONS_UNSUPPORTED')
        if len(rows) >= LIMITS['maxRecords']:
            raise Rejected('BUDGET_EXCEEDED')
        fields = header.split()
        if len(fields) != 10:
            raise Rejected('INPUT_FORMAT')
        image_id, camera_id = unsigned(fields[0]), unsigned(fields[8])
        name = fields[9]
        if image_id in used_ids or name in used_names or not FILENAME.fullmatch(name):
            raise Rejected('INPUT_FORMAT')
        if name not in manifest or camera_id not in cameras or manifest[name] != cameras[camera_id]:
            raise Rejected('CAMERA_MISMATCH')
        center, error = camera_center(list(map(float,fields[1:5])),list(map(float,fields[5:8])),settings)
        rows.append(dict(imageId=image_id,cameraId=camera_id,name=name,center=center,quaternionNormError=error))
        used_names.add(name)
        used_ids.add(image_id)
        used_cameras.add(camera_id)
    if used_cameras != cameras.keys():
        raise Rejected('CAMERA_MISMATCH')
    return sorted(rows,key=lambda row:row['imageId']), sorted(set(manifest)-used_names)


def main():
    resource.setrlimit(resource.RLIMIT_CPU, (LIMITS['cpuSeconds'], LIMITS['cpuSeconds'] + 1))
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = LIMITS['addressSpaceBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_FSIZE, (LIMITS['maxResultBytes'], LIMITS['maxResultBytes']))
    if sys.implementation.name != 'cpython' or '.'.join(map(str,sys.version_info[:3])) != PROFILE['python']:
        raise Rejected('BACKEND_UNAVAILABLE')
    if sys.argv[1:] == ['--probe']:
        return dict(status='ready',python=PROFILE['python'])
    if sys.argv[1:]:
        raise Rejected('BACKEND_FAILED')
    input_dir = Path('/input')
    request = json.loads((input_dir/'request.json').read_text())
    if request.keys() != {'scene'} or request['scene'] not in PROFILE['scenes']:
        raise Rejected('INPUT_FORMAT')
    settings = select_profile()
    scene = PROFILE['scenes'][request['scene']]
    for name, identity in scene['files'].items():
        path = input_dir/name
        with path.open('rb') as file:
            if path.stat().st_size != identity['bytes'] or file_digest(file,'sha256').hexdigest() != identity['sha256']:
                raise Rejected('INPUT_FORMAT')
    manifest = read_manifest(input_dir/'images.csv')
    cameras = read_cameras(input_dir/'cameras.txt',settings)
    rows, missing = read_poses(input_dir/'images.txt',manifest,cameras,settings)
    if len(manifest) != scene['inventory'] or len(rows) != scene['registered']:
        raise Rejected('INPUT_FORMAT')
    if len(rows) / len(manifest) < settings['minRegistrationFraction']:
        raise Rejected('REGISTRATION_BELOW_PROFILE')
    with Path('/output/records.json').open('x',encoding='utf-8') as out:
        json.dump(dict(rows=rows,cameraCount=len(cameras),inventoryCount=len(manifest),missing=missing),
                  out,separators=(',',':'),allow_nan=False)
    return dict(status='ok',matched=len(rows))


if __name__ == '__main__':
    try:
        result = main()
    except (Rejected, ProfileRefusal) as error:
        result = dict(status='error',code=str(error))
    except (csv.Error, UnicodeError, ValueError):
        result = dict(status='error',code='INPUT_FORMAT')
    except (RuntimeError, OSError):
        result = dict(status='error',code='BACKEND_FAILED')
    print(json.dumps(result,separators=(',',':'),allow_nan=False))

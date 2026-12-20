"""Private worker for a fixed, bounded GIS operation."""
import hashlib
import json
import os
from pathlib import Path
import re
import resource
import tempfile
import stat
import subprocess
import struct
import sys
from contextlib import contextmanager


class Refusal(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def require(condition, code, message):
    if not condition:
        raise Refusal(code, message)


def parts(value, suffixes):
    require(isinstance(value, str) and 0 < len(value) <= 1024, 'PATH_DENIED', 'Use a bounded Session-relative path')
    names = value.split('/')
    require(all(len(n.encode()) <= 255 and n not in {'.', '..'} and re.fullmatch(r'[\w .-]+', n)
                and n.strip() == n for n in names), 'PATH_DENIED', 'Unsafe path components')
    require(Path(names[-1]).suffix.lower() in suffixes, 'FORMAT_UNSUPPORTED', 'Unsupported file extension')
    return names


@contextmanager
def directory(root, names=()):
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    parent = os.open(root, flags)
    try:
        for name in names:
            child = os.open(name, flags, dir_fd=parent)
            os.close(parent)
            parent = child
        yield parent
    finally:
        os.close(parent)


def identity(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def snapshot(root, names, maximum):
    with directory(root, names[:-1]) as parent:
        fd = os.open(names[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        with os.fdopen(fd, 'rb', buffering=0) as source:
            before = os.fstat(fd)
            require(stat.S_ISREG(before.st_mode) and before.st_nlink == 1, 'PATH_DENIED', 'Input must be a regular file without links')
            require(0 < before.st_size <= maximum, 'LIMIT_EXCEEDED', 'Input exceeds the byte budget or is empty')
            data = source.read(maximum + 1)
            current = os.stat(names[-1], dir_fd=parent, follow_symlinks=False)
            require(len(data) == before.st_size and identity(before) == identity(os.fstat(fd)) == identity(current),
                    'INPUT_CHANGED', 'Input changed during snapshot')
    return data


def digest(data):
    return hashlib.sha256(data).hexdigest()


def approved_executable(job):
    executable = Path(job['executable'])
    require(executable.is_absolute() and executable.resolve(strict=True) == executable and executable.is_file(),
            'BACKEND_UNAVAILABLE', 'The configured executable is unavailable or is a link')
    with executable.open('rb') as file:
        actual = hashlib.file_digest(file, 'sha256').hexdigest()
    require(actual == job['executableSha256'], 'BACKEND_UNAVAILABLE', 'Approved executable digest did not match')
    return str(executable)


def command(argv, data=None):
    env = {'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8', 'LC_ALL': 'C.UTF-8', 'HOME': str(Path.cwd()), 'TMPDIR': str(Path.cwd()), 'XDG_CACHE_HOME': str(Path.cwd() / 'cache'), 'XDG_CONFIG_HOME': str(Path.cwd() / 'config'), 'XDG_DATA_HOME': str(Path.cwd() / 'data'), 'QT_QPA_PLATFORM': 'offscreen', 'GDAL_PAM_ENABLED': 'NO', 'PROJ_NETWORK': 'OFF', 'OPENBLAS_NUM_THREADS': '1'}
    limit = 16 * 2 ** 20
    resource.setrlimit(resource.RLIMIT_FSIZE, (limit, limit))
    with tempfile.TemporaryFile() as stdout:
        result = subprocess.run(argv, input=data, stdin=subprocess.DEVNULL if data is None else None, stdout=stdout, stderr=subprocess.DEVNULL, env=env, check=False)
        stdout.seek(0)
        payload = stdout.read(1048577)
    require(result.returncode == 0 and 0 < len(payload) <= 1048576, 'BACKEND_ERROR', 'Approved backend failed or exceeded its response budget')
    return payload


def short_text(row, key):
    value = row.get(key)
    if not isinstance(value, str):
        return None
    return ''.join(c for c in value if c.isprintable())[:128] or None


def number(row, key, lower, upper):
    value = row.get(key)
    return value if type(value) in (float, int) and lower <= value <= upper else None


def jpeg_dimensions(data):
    """Read stored raster dimensions from the JPEG frame before invoking ExifTool."""
    require(data.startswith(b'\xff\xd8\xff') and data.endswith(b'\xff\xd9'),
            'FILE_CORRUPT', 'JPEG start or end marker is invalid')
    offset = 2
    dimensions = None
    while offset + 4 <= len(data) - 2 and data[offset] == 255:
        offset += 1
        while offset < len(data) and data[offset] == 255:
            offset += 1
        if offset + 3 > len(data):
            break
        marker = data[offset]
        length = int.from_bytes(data[offset + 1:offset + 3], 'big')
        end = offset + 1 + length
        if marker == 218 and dimensions and length >= 8 and end < len(data) - 2:
            return dimensions
        if marker in (0, 1, *range(208, 219)) or length < 2 or end > len(data) - 2:
            break
        if marker in (192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207):
            if length < 11 or dimensions is not None:
                break
            height, width = struct.unpack_from('>HH', data, offset + 4)
            if not width or not height or length != 8 + 3 * data[offset + 8]:
                break
            dimensions = (width, height)
        offset = end
    raise Refusal('FILE_CORRUPT', 'JPEG frame dimensions or the scan header are missing or invalid')


def signed_coordinate(row, key, limit, positive, negative):
    value = number(row, key, -limit, limit)
    ref = short_text(row, key + 'Ref')
    if value is None or ref not in (positive, negative):
        return None
    if ref == positive:
        return value if value >= 0 else None
    return -abs(value)


def metadata(exiftool, image):
    selectors = ['FileType', 'ImageWidth', 'ImageHeight', 'Make', 'Model', 'LensModel', 'DateTimeOriginal', 'FocalLength', 'GPSLatitude', 'GPSLatitudeRef', 'GPSLongitude', 'GPSLongitudeRef', 'GPSAltitude', 'GPSAltitudeRef', 'GPSMapDatum', 'GPSDateStamp', 'GPSTimeStamp', 'Error']
    result = json.loads(command([exiftool, '-config', '', '-j', '-n', '-fast2', *('-' + key for key in selectors), '--', str(image)]))
    require(isinstance(result, list) and len(result) == 1 and isinstance(result[0], dict), 'METADATA_PARSE_FAILED', 'Invalid ExifTool response')
    row = result[0]
    require(row.get('FileType') == 'JPEG' and 'Error' not in row, 'FILE_CORRUPT', 'ExifTool could not parse a JPEG image')
    width = number(row, 'ImageWidth', 1, 65535)
    height = number(row, 'ImageHeight', 1, 65535)
    require(type(width) is int and type(height) is int, 'FILE_CORRUPT', 'JPEG dimensions are missing')
    return {'width_px': width, 'height_px': height, 'make': short_text(row, 'Make'), 'model': short_text(row, 'Model'), 'lens_model': short_text(row, 'LensModel'), 'capture_time_raw': short_text(row, 'DateTimeOriginal'), 'capture_time_basis': 'unknown', 'focal_length_mm': number(row, 'FocalLength', 0.0001, 10000), 'gps_raw': {'latitude': signed_coordinate(row, 'GPSLatitude', 90, 'N', 'S'), 'latitude_ref': short_text(row, 'GPSLatitudeRef'), 'longitude': signed_coordinate(row, 'GPSLongitude', 180, 'E', 'W'), 'longitude_ref': short_text(row, 'GPSLongitudeRef'), 'altitude': number(row, 'GPSAltitude', -100000, 100000), 'altitude_ref': number(row, 'GPSAltitudeRef', 0, 1), 'map_datum': short_text(row, 'GPSMapDatum'), 'date': short_text(row, 'GPSDateStamp'), 'time': short_text(row, 'GPSTimeStamp')}}


def run(job, exiftool):
    require(command([exiftool, '-config', '', '-ver']).decode().strip() == job['version'], 'BACKEND_UNAVAILABLE', 'Configured ExifTool version did not match')
    args = job['args']
    require(args['cameraModelRef'] is None and args['controlDatasetRef'] is None, 'MODEL_UNSUPPORTED', 'The JPEG inspection slice does not import external calibration or control points')
    image_ids = set()
    output = []
    intake = args.get('detail', 'full') == 'intake'
    total = 0
    for i, item in enumerate(args['images']):
        image_id = item['imageId']
        require(re.fullmatch('[A-Za-z0-9][A-Za-z0-9_.-]{0,63}', image_id) and image_id not in image_ids, 'INVALID_ARGUMENT', 'Use a distinct bounded image ID for each image')
        image_ids.add(image_id)
        path = parts(item['path'], {'.jpg', '.jpeg'})
        data = snapshot(job['root'], path, args['limits']['maxBytes'] - total)
        dimensions = jpeg_dimensions(data)
        total += len(data)
        copy = Path.cwd() / f'image-{i}.jpg'
        copy.write_bytes(data)
        row = metadata(exiftool, copy)
        require(dimensions == (row['width_px'], row['height_px']), 'METADATA_PARSE_FAILED',
                'ExifTool dimensions disagree with the stored JPEG frame')
        image_sha = digest(data)
        require(digest(snapshot(job['root'], path, len(data))) == image_sha, 'INPUT_CHANGED', 'JPEG changed while being inspected')
        identity = {'image_id': image_id, 'source': {'path': item['path'], 'sha256': image_sha, 'bytes': len(data)}}
        if intake:
            gps = row['gps_raw']
            output.append({**identity, **{key: row[key] for key in ('make', 'model', 'width_px', 'height_px')}, 'gps_latitude': gps['latitude'], 'gps_longitude': gps['longitude'], 'gps_map_datum': gps['map_datum']})
        else:
            output.append({**identity, 'metadata': row, 'camera_model': {'model_id': None, 'parameters': None, 'source_ref': None, 'completeness': 'unknown'}, 'qc': {'structural': 'PASS', 'scientific': 'UNVERIFIED', 'missing': [key for key, value in row.items() if value is None], 'limitations': ['CALIBRATION_NOT_VERIFIED', 'EXIF_TIME_AND_POSITION_ARE_OBSERVATIONS']}})
    result = {'status': 'SUCCEEDED', 'images': output}
    if intake:
        result.update(detail='intake', gps_units='signed_decimal_degrees', scientific_validation='UNVERIFIED')
    else:
        result.update(camera_model_ref=None, control_dataset_ref=None)
    result['backend'] = {'name': 'ExifTool', 'version': job['version'], 'sha256': job['executableSha256']}
    result['receipt'] = {'tool': 'photo.camera.inspect', 'pluginVersion': '0.2.0', 'session_id': job['sessionId'], 'call_id': job['callId']}
    return result


def main():
    try:
        with open(sys.argv[1], encoding='utf-8') as file:
            job = json.load(file)
        reply = run(job, approved_executable(job))
    except Refusal as error:
        reply = {'status': 'error', 'code': error.code, 'message': str(error)}
    except (FileNotFoundError, PermissionError, NotADirectoryError, OSError):
        reply = {'status': 'error', 'code': 'PATH_DENIED', 'message': 'A Session file or directory could not be opened safely'}
    except (ValueError, RuntimeError):
        reply = {'status': 'error', 'code': 'BACKEND_ERROR', 'message': 'The approved backend could not verify its result'}
    print(json.dumps(reply, ensure_ascii=True, allow_nan=False, separators=(',', ':')))


if __name__ == '__main__':
    main()

"""Execute the fixed CPU match database recipe inside the isolated worker."""
from contextlib import closing
from hashlib import sha256
import io
import json
from pathlib import Path
import resource
import sqlite3
import struct
import sys
from zipfile import ZipFile

PROFILE = json.loads(Path('/app/backend-profile.json').read_text())
LIMITS = PROFILE['limits']
DATABASE = Path('/output/matches.db')
PAIR_STRIDE = 2147483647


class Refusal(Exception):
    pass


def require(condition, code):
    if not condition:
        raise Refusal(code)


def load_backend():
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = LIMITS['addressSpaceBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    for kind, value in (
        (resource.RLIMIT_AS, as_limit),
        (resource.RLIMIT_CPU, LIMITS['cpuSeconds']),
        (resource.RLIMIT_CORE, 0),
    ):
        resource.setrlimit(kind, (value, value))
    require(sys.version_info[:2] == (3, 14), 'BACKEND_UNAVAILABLE')
    target = Path('/tmp/site')
    target.mkdir()
    for wheel in PROFILE['wheels']:
        with (Path('/wheels') / wheel['filename']).open('rb') as file:
            payload = file.read(wheel['bytes'] + 1)
        require(len(payload) == wheel['bytes'] and sha256(payload).hexdigest() == wheel['sha256'],
                'BACKEND_UNAVAILABLE')
        with ZipFile(io.BytesIO(payload)) as bundle:
            bundle.extractall(target)
        del payload
    resource.setrlimit(resource.RLIMIT_FSIZE, (LIMITS['maxDatabaseBytes'], LIMITS['maxDatabaseBytes']))
    sys.path.insert(0, str(target))
    import pycolmap
    import numpy
    require(pycolmap.__version__ == PROFILE['version'] and not pycolmap.has_cuda
            and PROFILE['revision'][:7] in pycolmap.COLMAP_build and numpy.__version__ == '2.4.6',
            'BACKEND_UNAVAILABLE')
    return pycolmap


def jpeg_dimensions(path):
    with path.open('rb') as image:
        require(image.read(2) == b'\xff\xd8', 'INVALID_IMAGE')
        while marker := image.read(2):
            require(len(marker) == 2 and marker[0] == 255, 'INVALID_IMAGE')
            while marker[1] == 255:
                byte = image.read(1)
                require(byte, 'INVALID_IMAGE')
                marker = b'\xff' + byte
            kind = marker[1]
            require(kind not in (0, 1, *range(208, 219)), 'INVALID_IMAGE')
            length = image.read(2)
            require(len(length) == 2 and int.from_bytes(length, 'big') >= 2, 'INVALID_IMAGE')
            segment = image.read(int.from_bytes(length, 'big') - 2)
            require(len(segment) == int.from_bytes(length, 'big') - 2, 'INVALID_IMAGE')
            if kind in (192, 193, 194):
                require(len(segment) >= 6 and segment[0] == 8 and segment[5] in (1, 3), 'INVALID_IMAGE')
                height, width = struct.unpack('>HH', segment[1:5])
                return width, height
    raise Refusal('INVALID_IMAGE')


def readback(expected_names, camera):
    with closing(sqlite3.connect(DATABASE)) as sql:
        sql.execute('PRAGMA trusted_schema=OFF')
        sql.execute('PRAGMA secure_delete=ON')
        sql.execute('PRAGMA journal_mode=DELETE').fetchone()
        sql.execute('DELETE FROM pose_priors')
        sql.commit()
        sql.execute('VACUUM')
        require(sql.execute('PRAGMA quick_check').fetchone() == ('ok',)
                and not sql.execute('PRAGMA foreign_key_check').fetchone(), 'OUTPUT_QC_FAILED')
        require(sql.execute('SELECT count(*) FROM pose_priors').fetchone() == (0,), 'OUTPUT_QC_FAILED')
        cameras = sql.execute('SELECT camera_id, model, width, height, params FROM cameras').fetchall()
        require(len(cameras) == 1, 'OUTPUT_QC_FAILED')
        camera_id, model, width, height, params = cameras[0]
        require((model, width, height) == (1, camera['width'], camera['height'])
                and struct.unpack('<4d', params) == tuple(camera[key] for key in ('fx', 'fy', 'cx', 'cy')),
                'OUTPUT_QC_FAILED')
        rows = sql.execute('''
            SELECT images.image_id, images.name, images.camera_id, keypoints.rows, keypoints.cols, length(keypoints.data),
                   descriptors.rows, descriptors.cols, length(descriptors.data)
            FROM images LEFT JOIN keypoints USING(image_id) LEFT JOIN descriptors USING(image_id)
            ORDER BY images.name''').fetchall()
        require([row[1] for row in rows] == expected_names, 'OUTPUT_QC_FAILED')
        geometry = sql.execute(
            'SELECT pair_id, rows, cols, data, config FROM two_view_geometries ORDER BY pair_id').fetchall()
        require(any(config in (2, 3, 4, 5, 6) and count >= 15
                    for _, count, _, _, config in geometry), 'INSUFFICIENT_MATCHES')
        counts = {}
        inventory = []
        for image_id, name, row_camera, count, axes, size, desc, bins, desc_size in rows:
            require(row_camera == camera_id and isinstance(count, int) and 0 <= count <= 6000
                    and desc == count and axes in (2, 4, 6) and bins == 128
                    and (size or 0) == count * axes * 4 and (desc_size or 0) == count * 128, 'OUTPUT_QC_FAILED')
            counts[image_id] = count
            inventory.append({'name': name, 'keypoints': count})
        verified = []
        for pair_id, count, cols, blob, config in geometry:
            if config not in (2, 3, 4, 5, 6) or count < 15:
                continue
            left, right = divmod(pair_id, PAIR_STRIDE)
            require(left in counts and right in counts and left < right and cols == 2
                    and isinstance(blob, bytes) and len(blob) == count * 8
                    and all(a < counts[left] and b < counts[right] for a, b in struct.iter_unpack('<II', blob)),
                    'OUTPUT_QC_FAILED')
            verified.append(count)
        return {'status': 'ok', 'images': inventory, 'verified_pairs': len(verified), 'inliers': sum(verified)}


def run(col):
    spec = json.loads(Path('/input/request.json').read_text())
    camera = spec['camera']
    images = Path('/input/images')
    names = sorted(path.name for path in images.iterdir())
    require(LIMITS['minImages'] <= len(names) <= LIMITS['maxImages'], 'INVALID_IMAGE')
    for name in names:
        require(jpeg_dimensions(images / name) == (camera['width'], camera['height']), 'CAMERA_DIMENSIONS_MISMATCH')
    options = col.FeatureExtractionOptions({
        'num_threads': 1, 'max_image_size': LIMITS['workingImageSize'], 'use_gpu': False,
        'sift': {'max_num_features': LIMITS['maxFeatures']},
    })
    reader = col.ImageReaderOptions(camera_model='PINHOLE',
        camera_params=','.join(str(camera[key]) for key in ('fx', 'fy', 'cx', 'cy')))
    col.extract_features(DATABASE, images, image_names=names, camera_mode=col.CameraMode.SINGLE,
                         reader_options=reader, extraction_options=options, device=col.Device.cpu)
    col.match_exhaustive(DATABASE, device=col.Device.cpu,
        matching_options=col.FeatureMatchingOptions(num_threads=1, use_gpu=False, max_num_matches=6000),
        verification_options=col.TwoViewGeometryOptions({'ransac': {'random_seed': 0, 'num_threads': 1}}))
    return readback(names, camera)


if __name__ == '__main__':
    try:
        backend = load_backend()
        if sys.argv[1:] == ['--probe']:
            result = {'status': 'ready', 'build': backend.COLMAP_build, 'sqlite': sqlite3.sqlite_version}
        else:
            result = run(backend)
    except Refusal as error:
        result = {'status': 'error', 'code': str(error)}
    except (ImportError, OSError, ValueError, sqlite3.Error, RuntimeError, struct.error):
        result = {'status': 'error', 'code': 'BACKEND_FAILED'}
    print(json.dumps(result, separators=(',', ':')), flush=True)

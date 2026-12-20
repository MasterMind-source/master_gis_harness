"""Execute the fixed COLMAP MVS preparation recipe inside the isolated worker."""
from collections import Counter
from math import hypot, isfinite, sqrt
import shutil
from hashlib import sha256
import io
import json
from pathlib import Path
import resource
import struct
import sys
from zipfile import ZipFile

PROFILE = json.loads(Path(__file__).with_name('backend-profile.json').read_text())
LIMITS = PROFILE['limits']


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
    resource.setrlimit(resource.RLIMIT_FSIZE, (LIMITS['maxOutputBytes'], LIMITS['maxOutputBytes']))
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


SOURCE = Path('/input/images')
MODEL = Path('/input/model')
OUTPUT = Path('/output')
MAX_SIDE = LIMITS['maxDimension']


def rows(path):
    with path.open(encoding='ascii') as stream:
        for line in stream:
            if not line.lstrip().startswith('#'):
                yield line.split()


def numbers(fields, size):
    values = [float(field) for field in fields]
    require(len(values) == size and all(isfinite(value) for value in values), 'INVALID_MODEL')
    return values


def positive_id(field):
    result = int(field)
    require(0 < result < 2**31, 'INVALID_MODEL')
    return result


def validate_radial_domain(width, height, focal, cx, cy, radial):
    """All stored pixels must have a ray on the monotonic branch of SIMPLE_RADIAL."""
    if radial < 0:
        corner = hypot(max(cx, width - cx), max(cy, height - cy)) / focal
        require(corner < 2 / (3 * sqrt(-3 * radial)), 'INVALID_MODEL')


def validate_input():
    names = {item.name for item in SOURCE.iterdir()}
    require(LIMITS['minImages'] <= len(names) <= LIMITS['maxImages'], 'INVALID_IMAGE')
    cameras = {}
    for row in rows(MODEL / 'cameras.txt'):
        if not row:
            continue
        camera_id, model, width, height, *params = row
        camera_id = positive_id(camera_id)
        require(camera_id not in cameras and model in ('PINHOLE', 'SIMPLE_RADIAL'), 'INVALID_MODEL')
        width, height = int(width), int(height)
        require(0 < width <= 8192 and 0 < height <= 8192 and width * height <= LIMITS['maxImagePixels'],
                'LIMIT_EXCEEDED')
        if model == 'PINHOLE':
            fx, fy, cx, cy = numbers(params, 4)
        else:
            fx, cx, cy, radial = numbers(params, 4)
            fy = fx
            require(abs(radial) <= 1, 'INVALID_MODEL')
        require(0 < fx <= 100_000 and 0 < fy <= 100_000 and 0 <= cx < width and 0 <= cy < height, 'INVALID_MODEL')
        if model == 'SIMPLE_RADIAL':
            validate_radial_domain(width, height, fx, cx, cy, radial)
        cameras[camera_id] = (width, height)
        require(len(cameras) <= len(names), 'INVALID_MODEL')
    seen = set()
    images = {}
    linked = {}
    total = 0
    image_rows = iter(rows(MODEL / 'images.txt'))
    for row in image_rows:
        if not row:
            continue
        require(len(row) == 10, 'INVALID_MODEL')
        image_id = positive_id(row[0])
        quaternion = numbers(row[1:5], 4)
        require(abs(sum(value**2 for value in quaternion) - 1) < 1e-6, 'INVALID_MODEL')
        numbers(row[5:8], 3)
        camera_id, name = positive_id(row[8]), row[9]
        require(image_id not in images and name in names - seen and camera_id in cameras, 'INVALID_MODEL')
        require(jpeg_dimensions(SOURCE / name) == cameras[camera_id], 'INVALID_IMAGE')
        seen.add(name)
        images[image_id] = camera_id
        observations = next(image_rows)
        require(len(observations) % 3 == 0, 'INVALID_MODEL')
        total += len(observations) // 3
        require(total <= LIMITS['maxObservations'], 'LIMIT_EXCEEDED')
        count = 0
        for offset in range(0, len(observations), 3):
            numbers(observations[offset:offset + 2], 2)
            point = int(observations[offset + 2])
            if point != -1:
                linked[(image_id, offset // 3)] = positive_id(point)
                count += 1
        require(count > 0, 'INVALID_MODEL')
    require(names == seen and set(images.values()) == set(cameras), 'INVALID_MODEL')
    points = set()
    for row in rows(MODEL / 'points3D.txt'):
        if not row:
            continue
        point, *fields = row
        point = positive_id(point)
        require(point not in points and len(fields) >= 11 and (len(fields) - 7) % 2 == 0, 'INVALID_MODEL')
        points.add(point)
        require(len(points) <= LIMITS['maxPoints'], 'LIMIT_EXCEEDED')
        numbers(fields[:3], 3)
        require(all(0 <= int(value) <= 255 for value in fields[3:6]), 'INVALID_MODEL')
        require(numbers(fields[6:7], 1)[0] >= 0, 'INVALID_MODEL')
        track_images = set()
        for offset in range(7, len(fields), 2):
            image_id, index = map(int, fields[offset:offset + 2])
            require(linked.pop((image_id, index), None) == point, 'INVALID_MODEL')
            require(image_id not in track_images, 'INVALID_MODEL')
            track_images.add(image_id)
        require(len(track_images) >= 2, 'INVALID_MODEL')
    require(points and not linked, 'INVALID_MODEL')


def remap_error(np, input_camera, prepared_camera, original_xy, prepared_xy):
    fx, fy, cx, cy = prepared_camera.params
    rays = (prepared_xy - [cx, cy]) / [fx, fy]
    if input_camera.model.name == 'SIMPLE_RADIAL':
        focal, ox, oy, radial = input_camera.params
        projected = focal * rays * (1 + radial * np.sum(rays * rays, axis=1, keepdims=True)) + [ox, oy]
    else:
        fx, fy, ox, oy = input_camera.params
        projected = rays * [fx, fy] + [ox, oy]
    return np.linalg.norm(projected - original_xy, axis=1)


def inspect_models(original, prepared):
    import numpy as np

    original_points = set(original.points3D.keys())
    require(prepared.is_valid() and set(original.images.keys()) == set(prepared.images.keys())
            and original_points == set(prepared.points3D.keys()), 'OUTPUT_QC_FAILED')
    records = []
    remap_max = 0.0
    for image_id, before in original.images.items():
        after = prepared.image(image_id)
        camera = after.camera
        require(before.name == after.name and camera.model.name == 'PINHOLE'
                and len(before.points2D) == len(after.points2D)
                and np.allclose(before.cam_from_world().matrix(), after.cam_from_world().matrix(), atol=1e-10, rtol=1e-10),
                'OUTPUT_QC_FAILED')
        require(0 < max(camera.width, camera.height) <= MAX_SIDE
                and jpeg_dimensions(OUTPUT / 'images' / after.name) == (camera.width, camera.height),
                'OUTPUT_QC_FAILED')
        require(all(isfinite(value) for value in camera.params) and camera.params[0] > 0 and camera.params[1] > 0,
                'OUTPUT_QC_FAILED')
        linked_before, linked_after = [], []
        for first, second in zip(before.points2D, after.points2D, strict=True):
            require(first.point3D_id == second.point3D_id and np.isfinite(second.xy).all(), 'OUTPUT_QC_FAILED')
            if first.point3D_id in original_points:
                linked_before.append(first.xy)
                linked_after.append(second.xy)
        require(linked_before, 'OUTPUT_QC_FAILED')
        error = remap_error(np, before.camera, camera, np.asarray(linked_before), np.asarray(linked_after))
        # COLMAP's text serialization and iterative undistortion must agree within a hundredth of a stored pixel.
        require(np.isfinite(error).all() and error.max() <= 0.01, 'OUTPUT_QC_FAILED')
        remap_max = max(remap_max, float(error.max()))
        records.append(dict(name=after.name, input_camera_model=before.camera.model.name,
                            input_width=before.camera.width, input_height=before.camera.height,
                            width=camera.width, height=camera.height))
    observations = 0
    for point_id, before in original.points3D.items():
        after = prepared.point3D(point_id)
        before_track = Counter((item.image_id, item.point2D_idx) for item in before.track.elements)
        after_track = Counter((item.image_id, item.point2D_idx) for item in after.track.elements)
        require(before_track == after_track and np.allclose(before.xyz, after.xyz, atol=1e-10, rtol=1e-10),
                'OUTPUT_QC_FAILED')
        observations += after.track.length()
    return dict(status='ok', images=sorted(records, key=lambda row: row['name']),
                sparse_points=prepared.num_points3D(), observations=observations,
                remap_max_px=remap_max)


def run(col):
    try:
        validate_input()
    except (ValueError, StopIteration, UnicodeError, OverflowError) as error:
        raise Refusal('INVALID_MODEL') from error
    original = col.Reconstruction(MODEL)
    require(original.is_valid() and original.num_reg_images() == len(list(SOURCE.iterdir())), 'INVALID_MODEL')
    options = col.UndistortCameraOptions(max_image_size=MAX_SIDE, blank_pixels=0.0)
    col.undistort_images(OUTPUT, MODEL, SOURCE, output_type='COLMAP', copy_policy=col.FileCopyType.copy,
                         undistort_options=options, jpeg_quality=95, num_threads=1)
    sparse = OUTPUT / 'sparse'
    # COLMAP also creates stereo job configuration. This recipe publishes the image/model workspace.
    prepared = col.Reconstruction(sparse)
    for item in sparse.iterdir():
        require(item.is_file() and item.suffix == '.bin', 'OUTPUT_QC_FAILED')
        item.unlink()
    prepared.write_text(sparse)
    for item in OUTPUT.iterdir():
        if item.name in ('images', 'sparse'):
            continue
        if item.is_dir():
            shutil.rmtree(item)
        else:
            item.unlink()
    result = inspect_models(original, col.Reconstruction(sparse))
    # The sandbox accepts flat worker outputs. The Host owns the published directories.
    for folder in (OUTPUT / 'images', sparse):
        for item in folder.iterdir():
            item.rename(OUTPUT / (folder.name + '-' + item.name))
        folder.rmdir()
    return result


if __name__ == '__main__':
    try:
        col = load_backend()
        if sys.argv[1:] == ['--probe']:
            print(json.dumps(dict(status='ready', build=col.COLMAP_build)))
        else:
            print(json.dumps(run(col), allow_nan=False))
    except Refusal as error:
        print(json.dumps(dict(status='error', code=str(error))))
    except (ImportError, OSError, RuntimeError, ValueError):
        print(json.dumps(dict(status='error', code='BACKEND_FAILED')))

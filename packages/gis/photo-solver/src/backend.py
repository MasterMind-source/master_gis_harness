"""Bounded two-view SIFT matching in the isolated CPU worker."""
from hashlib import sha256
import csv
import io
import json
from pathlib import Path
import resource
import struct
import sys
from zipfile import ZipFile

PROFILE = json.loads(Path(__file__).with_name('backend-profile.json').read_text())
LIMITS = PROFILE['limits']
THRESHOLD = 3.0
FIELDS = ('reference_index', 'target_index', 'reference_x', 'reference_y', 'target_x', 'target_y',
          'distance_l2', 'forward_error_px', 'backward_error_px')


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
    resource.setrlimit(resource.RLIMIT_FSIZE, (LIMITS['maxCsvBytes'], LIMITS['maxCsvBytes']))
    sys.path.insert(0, str(target))
    import cv2
    import numpy
    require(cv2.__version__ == PROFILE['version'] and numpy.__version__ == PROFILE['numpy'],
            'BACKEND_UNAVAILABLE')
    cv2.setNumThreads(1)
    cv2.setRNGSeed(0)
    cv2.ocl.setUseOpenCL(False)
    return cv2, numpy


def jpeg_size(path):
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
                require(0 < width <= LIMITS['maxWidth'] and 0 < height <= LIMITS['maxHeight']
                        and width * height <= LIMITS['maxImagePixels'], 'LIMIT_EXCEEDED')
                return width, height
    raise Refusal('INVALID_IMAGE')


def features(cv, name):
    path = Path('/input/images') / name
    width, height = jpeg_size(path)
    image = cv.imread(str(path), cv.IMREAD_GRAYSCALE | cv.IMREAD_IGNORE_ORIENTATION)
    require(image is not None and image.shape == (height, width) and image.dtype.name == 'uint8',
            'INVALID_IMAGE')
    scale = min(1, LIMITS['workingMaxSide'] / max(width, height))
    work_width, work_height = max(1, round(width * scale)), max(1, round(height * scale))
    if (work_width, work_height) != (width, height):
        image = cv.resize(image, (work_width, work_height), interpolation=cv.INTER_AREA)
    try:
        found, descriptors = cv.SIFT_create(nfeatures=LIMITS['maxFeatures']).detectAndCompute(image, None)
    except cv.error as error:
        require(error.code != -4, 'LIMIT_EXCEEDED')
        raise
    require(descriptors is not None and len(found) >= 16, 'INSUFFICIENT_MATCHES')
    retained = found[:LIMITS['maxFeatures']]
    # Map resized pixel-center coordinates back to the stored JPEG raster.
    points = [((key.pt[0] + 0.5) * width / work_width - 0.5,
               (key.pt[1] + 0.5) * height / work_height - 0.5) for key in retained]
    return (width, height), (work_width, work_height), points, descriptors[:len(retained)]


def ratio_matches(rows):
    return {best.queryIdx: best for best, second in (row for row in rows if len(row) == 2)
            if best.distance < 0.75 * second.distance}


def occupied(points, shape):
    width, height = shape
    return len({(int(x * 4 / width), int(y * 4 / height)) for x, y in points})


def reprojection_errors(np, transform, source, target):
    mapped = np.c_[source, np.ones(len(source))] @ transform.T
    with np.errstate(divide='ignore', invalid='ignore'):
        return np.linalg.norm(mapped[:, :2] / mapped[:, 2:] - target, axis=1)


def inspect_tie_points(np, path, model, dimensions, count):
    """Recompute geometric residuals and coverage from the persisted CSV rows."""
    with path.open(newline='') as file:
        reader = csv.reader(file)
        require(tuple(next(reader, [])) == FIELDS, 'OUTPUT_QC_FAILED')
        rows = list(reader)
    require(len(rows) == count and all(len(row) == len(FIELDS) for row in rows), 'OUTPUT_QC_FAILED')
    values = np.asarray(rows, dtype=float)
    source, target = values[:, 2:4], values[:, 4:6]
    require(np.isfinite(values).all() and (values >= 0).all()
            and (source < dimensions[0]).all() and (target < dimensions[1]).all(), 'OUTPUT_QC_FAILED')
    forward = reprojection_errors(np, model, source, target)
    backward = reprojection_errors(np, np.linalg.inv(model), target, source)
    residuals = values[:, 7:9]
    require((residuals <= THRESHOLD).all()
            and np.allclose(residuals, np.column_stack((forward, backward)), atol=1e-7, rtol=0),
            'OUTPUT_QC_FAILED')
    grid = [occupied(source, dimensions[0]), occupied(target, dimensions[1])]
    require(min(grid) >= 4, 'INSUFFICIENT_MATCHES')
    residual = residuals.max(axis=1)
    return grid, dict(p50=float(np.percentile(residual, 50)),
                      p95=float(np.percentile(residual, 95)), max=float(residual.max()))


def run(cv, np):
    size_a, work_a, keys_a, desc_a = features(cv, 'reference.jpg')
    size_b, work_b, keys_b, desc_b = features(cv, 'target.jpg')
    matcher = cv.BFMatcher(cv.NORM_L2)
    forward = ratio_matches(matcher.knnMatch(desc_a, desc_b, k=2))
    reverse = ratio_matches(matcher.knnMatch(desc_b, desc_a, k=2))
    mutual = [(i, match.trainIdx, match.distance) for i, match in sorted(forward.items())
              if match.trainIdx in reverse and reverse[match.trainIdx].trainIdx == i]
    require(len(mutual) >= 16, 'INSUFFICIENT_MATCHES')
    points_a = np.asarray([keys_a[i] for i, _, _ in mutual])
    points_b = np.asarray([keys_b[j] for _, j, _ in mutual])
    model, mask = cv.findHomography(points_a, points_b, cv.RANSAC, THRESHOLD,
                                    maxIters=4000, confidence=0.999)
    require(model is not None and mask is not None and np.isfinite(model).all()
            and np.linalg.matrix_rank(model) == 3, 'GEOMETRY_UNDERDETERMINED')
    model = model / np.linalg.norm(model)
    if model.flat[np.argmax(np.abs(model))] < 0:
        model = -model
    forward_error = reprojection_errors(np, model, points_a, points_b)
    backward_error = reprojection_errors(np, np.linalg.inv(model), points_b, points_a)
    keep = mask.ravel().astype(bool) & (forward_error <= THRESHOLD) & (backward_error <= THRESHOLD)
    count = int(keep.sum())
    used_a, used_b = points_a[keep], points_b[keep]
    grids = [occupied(used_a, size_a), occupied(used_b, size_b)]
    require(count >= 16 and min(grids) >= 4, 'INSUFFICIENT_MATCHES')
    destination = Path('/output/tie-points.csv')
    with destination.open('x', newline='') as file:
        writer = csv.writer(file, lineterminator='\n')
        writer.writerow(FIELDS)
        for k in np.flatnonzero(keep):
            i, j, distance = mutual[k]
            values = (*points_a[k], *points_b[k], distance, forward_error[k], backward_error[k])
            writer.writerow((i, j, *(f'{float(value):.10f}' for value in values)))
    grids, residual = inspect_tie_points(np, destination, model, [size_a, size_b], count)
    return dict(status='ok', dimensions=[size_a, size_b], working_dimensions=[work_a, work_b],
                detected=[len(keys_a), len(keys_b)],
                ratio_candidates=[len(forward), len(reverse)], mutual=len(mutual), inliers=count,
                coverage_cells=grids, homography=model.tolist(),
                residual_px=residual, points_sha256=sha256(destination.read_bytes()).hexdigest())


if __name__ == '__main__':
    try:
        backend, numpy = load_backend()
        if sys.argv[1:] == ['--probe']:
            result = dict(status='ready', build=f'OpenCV {backend.__version__} / NumPy {numpy.__version__}')
        else:
            result = run(backend, numpy)
    except Refusal as error:
        result = dict(status='error', code=str(error))
    except (ImportError, OSError, MemoryError):
        result = dict(status='error', code='BACKEND_UNAVAILABLE')
    except Exception:
        result = dict(status='error', code='BACKEND_FAILED')
    print(json.dumps(result, allow_nan=False))

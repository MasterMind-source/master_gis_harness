"""Clean a bounded, geometry-only triangle OBJ using exact decimal coordinates."""

from collections import defaultdict
from hashlib import sha256
import json
from pathlib import Path
import platform
import re
import resource
import sys

PROFILE = json.loads(Path(__file__).with_name('backend-profile.json').read_text())
LIMITS = PROFILE['limits']
PLACES = LIMITS['decimalPlaces']
SCALE = 10 ** PLACES
BOUND = LIMITS['maxAbsCoordinate'] * SCALE
DECIMAL = re.compile(r'([+-]?)([0-9]{1,10})(?:\.([0-9]{1,9}))?')
INDEX = re.compile(r'[1-9][0-9]{0,4}')
OBJECT_NAME = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}')


class Rejection(ValueError):
    """A fixed failure code safe to return through the tool."""


def coordinate(text):
    match = DECIMAL.fullmatch(text)
    if not match:
        raise Rejection('INVALID_COORDINATE')
    sign, whole, fraction = match.groups()
    value = int(whole) * SCALE + int((fraction or '').ljust(PLACES, '0'))
    if value > BOUND:
        raise Rejection('INVALID_COORDINATE')
    return -value if sign == '-' else value


def decimal(value):
    """Encode a scaled integer without rounding or signed zero."""
    whole, fraction = divmod(abs(value), SCALE)
    text = f'{whole}.{fraction:0{PLACES}d}'.rstrip('0').rstrip('.') if fraction else str(whole)
    return '-' + text if value < 0 else text


def parse_mesh(source):
    vertices, faces = [], []
    object_name = None
    with source.open(encoding='utf-8', newline='\n') as stream:
        for record in stream:
            if len(record) > LIMITS['maxLineCharacters']:
                raise Rejection('BUDGET_EXCEEDED')
            record = record.partition('#')[0].strip(' \t\r\n')
            if not record:
                continue
            kind, *fields = re.split(r'[ \t]+', record)
            if kind == 'o' and not vertices and object_name is None:
                if len(fields) != 1 or not OBJECT_NAME.fullmatch(fields[0]):
                    raise Rejection('INVALID_OBJ')
                object_name = fields[0]
            elif kind == 'v' and not faces:
                if len(fields) != 3:
                    raise Rejection('INVALID_OBJ')
                if len(vertices) >= LIMITS['maxVertices']:
                    raise Rejection('BUDGET_EXCEEDED')
                vertices.append(tuple(map(coordinate, fields)))
            elif kind == 'f':
                if len(fields) != 3 or any(not INDEX.fullmatch(field) for field in fields):
                    raise Rejection('INVALID_OBJ')
                if len(faces) >= LIMITS['maxFaces']:
                    raise Rejection('BUDGET_EXCEEDED')
                face = tuple(int(field) - 1 for field in fields)
                if max(face) >= len(vertices):
                    raise Rejection('INVALID_OBJ')
                faces.append(face)
            else:
                raise Rejection('INVALID_OBJ')
    if not faces:
        raise Rejection('EMPTY_SURFACE')
    return object_name, vertices, faces


def collinear(a, b, c):
    ux, uy, uz = (b[j] - a[j] for j in range(3))
    vx, vy, vz = (c[j] - a[j] for j in range(3))
    return uy*vz == uz*vy and uz*vx == ux*vz and ux*vy == uy*vx


def edge_counts(faces):
    incidence = defaultdict(lambda: [0, 0])
    for a, b, c in faces:
        for start, end in ((a, b), (b, c), (c, a)):
            if start < end:
                incidence[start, end][0] += 1
            else:
                incidence[end, start][1] += 1
    # Two incident faces should traverse their shared edge in opposite directions.
    return {
        'edges': len(incidence),
        'boundaryEdges': sum(a + b == 1 for a, b in incidence.values()),
        'nonManifoldEdges': sum(a + b > 2 for a, b in incidence.values()),
        'orientationConflicts': sum((a == 2 and b == 0) or (a == 0 and b == 2) for a, b in incidence.values()),
    }


def clean(source, destination):
    object_name, original, faces = parse_mesh(source)
    unique = list(dict.fromkeys(original))
    canonical = {vertex: i for i, vertex in enumerate(unique)}
    vertex_map = [canonical[vertex] for vertex in original]
    kept_original, kept_remapped = [], []
    repeated, straight = 0, 0
    for face in faces:
        a, b, c = remapped = tuple(vertex_map[index] for index in face)
        if a == b or b == c or a == c:
            repeated += 1
        elif collinear(unique[a], unique[b], unique[c]):
            straight += 1
        else:
            kept_original.append(face)
            kept_remapped.append(remapped)
    if not kept_remapped:
        raise Rejection('EMPTY_SURFACE')
    statistics = {
        'objectName': object_name,
        'inputVertices': len(original),
        'outputVertices': len(unique),
        'mergedVertices': len(original) - len(unique),
        'inputFaces': len(faces),
        'outputFaces': len(kept_remapped),
        'removedRepeatedIndexFaces': repeated,
        'removedCollinearFaces': straight,
        'beforeNondegenerateEdges': edge_counts(kept_original),
        'afterEdges': edge_counts(kept_remapped),
        'maxCoordinateDisplacement': 0,
    }
    with destination.open('x', encoding='ascii', newline='\n') as stream:
        if object_name is not None:
            stream.write(f'o {object_name}\n')
        for x, y, z in unique:
            stream.write(f'v {decimal(x)} {decimal(y)} {decimal(z)}\n')
        for a, b, c in kept_remapped:
            stream.write(f'f {a+1} {b+1} {c+1}\n')
    read_name, read_vertices, read_faces = parse_mesh(destination)
    if (read_name, read_vertices, read_faces) != (object_name, unique, kept_remapped):
        raise Rejection('OUTPUT_QC_FAILED')
    axes = list(zip(*read_vertices, strict=True))
    bounds = {'min': [min(axis) / SCALE for axis in axes], 'max': [max(axis) / SCALE for axis in axes]}
    mesh_hash = sha256(destination.read_bytes()).hexdigest()
    return statistics, bounds, mesh_hash


def main():
    if sys.implementation.name != 'cpython' or sys.version_info[:2] != (3, 14):
        raise Rejection('BACKEND_UNAVAILABLE')
    identity = {'version': PROFILE['version'], 'python': platform.python_version()}
    if sys.argv[1:] == ['--probe']:
        return {'status': 'ready', **identity}
    result_limit = LIMITS['maxResultBytes']
    resource.setrlimit(resource.RLIMIT_FSIZE, (result_limit, result_limit))
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = LIMITS['maxMemoryBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
    resource.setrlimit(resource.RLIMIT_CPU, (LIMITS['cpuSeconds'], LIMITS['cpuSeconds']))
    statistics, bounds, mesh_hash = clean(Path('/input/source.obj'), Path('/output/mesh.obj'))
    return {'status': 'ok', **identity, 'statistics': statistics, 'bounds': bounds, 'meshSha256': mesh_hash}


if __name__ == '__main__':
    try:
        reply = main()
    except Rejection as error:
        reply = {'status': 'error', 'code': str(error)}
    except UnicodeError:
        reply = {'status': 'error', 'code': 'INVALID_OBJ'}
    except OSError:
        reply = {'status': 'error', 'code': 'BACKEND_FAILED'}
    print(json.dumps(reply, ensure_ascii=True))

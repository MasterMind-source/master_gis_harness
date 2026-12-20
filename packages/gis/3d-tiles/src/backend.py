"""Validate the local dependency closure and Cartesian bounds of an explicit tileset."""

import json
import math
from pathlib import Path, PurePosixPath
import platform
import re
import resource
import struct
import sys

PROFILE = json.loads(Path(__file__).with_name('backend-profile.json').read_text())
LIMITS = PROFILE['limits']
TOLERANCE = LIMITS['boundsToleranceM']
SEGMENT = r'[A-Za-z0-9][A-Za-z0-9_-]{0,63}'
GLB_URI = re.compile(rf'(?:{SEGMENT}/){{0,4}}{SEGMENT}\.glb')
IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]
GLB_TYPES = {5121: ('B', 1), 5123: ('H', 2), 5125: ('I', 4)}
ROOT_KEYS = {'asset', 'geometricError', 'root'}
TILE_KEYS = {'boundingVolume', 'geometricError', 'transform', 'refine', 'content', 'children'}
GLTF_KEYS = {'asset', 'scene', 'scenes', 'nodes', 'meshes', 'materials', 'accessors', 'bufferViews', 'buffers'}


class Rejection(ValueError):
    """Fixed failure code for the host tool result."""


def require(condition, code):
    if not condition:
        raise Rejection(code)


def read_object(obj, keys, required, code):
    require(isinstance(obj, dict) and required <= obj.keys() <= keys, code)
    return obj


def object_pairs(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs), 'INVALID_JSON')
    return result


def bad_constant(_):
    raise Rejection('INVALID_JSON')


def finite_float(token):
    value = float(token)
    require(math.isfinite(value), 'INVALID_JSON')
    return value


def read_json(raw):
    try:
        return json.loads(raw.decode('utf-8'), object_pairs_hook=object_pairs, parse_constant=bad_constant, parse_float=finite_float)
    except (UnicodeError, json.JSONDecodeError, RecursionError, ValueError) as error:
        if isinstance(error, Rejection):
            raise
        raise Rejection('INVALID_JSON') from None


def metric(value, code):
    require(type(value) in (int, float) and -LIMITS['maxAbsCoordinateM'] <= value <= LIMITS['maxAbsCoordinateM'], code)
    return value


def vector(items, count, code):
    require(isinstance(items, list) and len(items) == count, code)
    return tuple(metric(value, code) for value in items)


def index(items, number):
    require(isinstance(items, list) and type(number) is int and 0 <= number < len(items), 'INVALID_GLB')
    result = items[number]
    require(isinstance(result, dict), 'INVALID_GLB')
    return result


def sum_xyz(a, b):
    return tuple(x + y for x, y in zip(a, b, strict=True))


def tile_offset(tile):
    matrix = vector(tile.get('transform', IDENTITY), 16, 'UNSUPPORTED_TRANSFORM')
    require(matrix[:12] == tuple(IDENTITY[:12]) and matrix[15] == 1, 'UNSUPPORTED_TRANSFORM')
    return matrix[12:15]


def box(volume):
    read_object(volume, {'box'}, {'box'}, 'UNSUPPORTED_BOX')
    values = vector(volume['box'], 12, 'UNSUPPORTED_BOX')
    require(all(values[i] == 0 for i in (4, 5, 6, 8, 9, 10)), 'UNSUPPORTED_BOX')
    require(all(values[i] > 0 for i in (3, 7, 11)), 'UNSUPPORTED_BOX')
    center, half = values[:3], (values[3], values[7], values[11])
    return tuple(x-h for x,h in zip(center, half, strict=True)), sum_xyz(center, half)


def check_inside(inner_min, inner_max, outer):
    low, high = outer
    overrun = max(0, *(l-a for l,a in zip(low,inner_min,strict=True)),
                  *(b-h for b,h in zip(inner_max,high,strict=True)))
    require(overrun <= TOLERANCE, 'BOUNDS_MISMATCH')
    return overrun


def read_glb(path):
    data = path.read_bytes()
    require(len(data) >= 28, 'INVALID_GLB')
    magic, version, byte_length = struct.unpack_from('<4sII', data)
    require(magic == b'glTF' and version == 2 and byte_length == len(data), 'INVALID_GLB')
    json_length, json_kind = struct.unpack_from('<I4s', data, 12)
    cursor = 20 + json_length
    require(json_kind == b'JSON' and json_length % 4 == 0 and cursor + 8 <= len(data), 'INVALID_GLB')
    bin_length, bin_kind = struct.unpack_from('<I4s', data, cursor)
    require(bin_kind == b'BIN\x00' and bin_length % 4 == 0 and cursor + 8 + bin_length == len(data), 'INVALID_GLB')
    require(json_length <= LIMITS['maxGlbJsonBytes'], 'BUDGET_EXCEEDED')
    doc = read_json(data[20:cursor])
    read_object(doc, GLTF_KEYS, {'asset', 'scenes', 'nodes', 'meshes', 'accessors', 'bufferViews', 'buffers'}, 'UNSUPPORTED_GLB')
    require(isinstance(doc['asset'], dict) and doc['asset'].get('version') == '2.0', 'UNSUPPORTED_GLB')
    require(isinstance(doc['buffers'], list) and len(doc['buffers']) == 1, 'UNSUPPORTED_GLB')
    buffer = read_object(doc['buffers'][0], {'name', 'byteLength'}, {'byteLength'}, 'UNSUPPORTED_GLB')
    used = buffer['byteLength']
    require(type(used) is int and 0 < used <= bin_length and bin_length-used < 4, 'INVALID_GLB')
    # The report describes local, static content only. No URI, extension, or texture lookup is performed.
    pending = [doc]
    while pending:
        node = pending.pop()
        if isinstance(node, dict):
            require(not any(key in {'uri', 'extensions', 'extensionsUsed', 'extensionsRequired', 'sparse'} or
                            key.endswith('Texture') for key in node), 'UNSUPPORTED_GLB')
            pending.extend(node.values())
        elif isinstance(node, list):
            pending.extend(node)
    return doc, memoryview(data)[cursor+8:cursor+8+used]


def records(doc, data, accessor_index, kind, component_types, remaining):
    acc = index(doc['accessors'], accessor_index)
    read_object(acc, {'bufferView','byteOffset','componentType','count','type','max','min','name','normalized'},
                {'bufferView','componentType','count','type'}, 'INVALID_GLB')
    component = acc['componentType']
    require(type(component) is int and component in component_types and acc['type'] == kind and
            acc.get('normalized', False) is False, 'UNSUPPORTED_GLB')
    count = acc['count']
    require(type(count) is int and count > 0, 'INVALID_GLB')
    require(count <= remaining, 'BUDGET_EXCEEDED')
    view = index(doc['bufferViews'], acc['bufferView'])
    read_object(view, {'buffer','byteOffset','byteLength','byteStride','target','name'}, {'buffer','byteLength'}, 'INVALID_GLB')
    require(type(view['buffer']) is int and view['buffer'] == 0, 'INVALID_GLB')
    code, dimension = component_types[component]
    element = struct.Struct('<' + code)
    start, offset = view.get('byteOffset', 0), acc.get('byteOffset', 0)
    size, stride = view['byteLength'], view.get('byteStride', element.size)
    require(all(type(n) is int and n >= 0 for n in (start,offset,size,stride)), 'INVALID_GLB')
    if 'byteStride' in view:
        require(kind == 'VEC3' and 4 <= stride <= 252 and stride % 4 == 0, 'INVALID_GLB')
    require(offset % dimension == 0 and stride >= element.size and stride % dimension == 0 and
            (start + offset) % dimension == 0 and start + size <= len(data) and
            offset + (count - 1) * stride + element.size <= size, 'INVALID_GLB')
    return count, (element.unpack_from(data, start + offset + j * stride) for j in range(count))


def node_transform(node):
    read_object(node, {'mesh','children','matrix','translation','name'}, set(), 'UNSUPPORTED_GLB')
    if 'matrix' not in node:
        offset = vector(node.get('translation', [0,0,0]), 3, 'UNSUPPORTED_TRANSFORM')
        return (0,1,2), (1,1,1), offset
    require('translation' not in node, 'UNSUPPORTED_TRANSFORM')
    matrix = vector(node['matrix'], 16, 'UNSUPPORTED_TRANSFORM')
    require(matrix[3:12:4] == (0,0,0) and matrix[15] == 1, 'UNSUPPORTED_TRANSFORM')
    rows = [matrix[i:12:4] for i in range(3)]
    require(all(sum(abs(v) for v in row) == 1 and set(row) <= {-1,0,1} for row in rows), 'UNSUPPORTED_TRANSFORM')
    axes = tuple(next(i for i,v in enumerate(row) if v) for row in rows)
    require(len(set(axes)) == 3, 'UNSUPPORTED_TRANSFORM')
    signs = tuple(row[axis] for row,axis in zip(rows,axes,strict=True))
    reversals = sum(axes[i] > axes[j] for i,j in ((0,1),(0,2),(1,2)))
    require(math.prod(signs) * (-1)**reversals == 1, 'UNSUPPORTED_TRANSFORM')
    return axes, signs, matrix[12:15]


def mesh_node(doc):
    require(isinstance(doc['scenes'], list) and len(doc['scenes']) == 1 and
            isinstance(doc['nodes'], list) and 0 < len(doc['nodes']) <= 8 and
            isinstance(doc['meshes'], list) and len(doc['meshes']) == 1, 'UNSUPPORTED_GLB')
    scene = index(doc['scenes'], doc.get('scene', 0))
    roots = scene.get('nodes')
    require(isinstance(roots, list) and len(roots) == 1, 'UNSUPPORTED_GLB')
    current = roots[0]
    transforms, seen = [], set()
    while True:
        node = index(doc['nodes'], current)
        require(current not in seen, 'UNSUPPORTED_GLB')
        seen.add(current)
        transforms.append(node_transform(node))
        if 'mesh' in node:
            require('children' not in node and len(seen) == len(doc['nodes']), 'UNSUPPORTED_GLB')
            mesh = index(doc['meshes'], node['mesh'])
            break
        children = node.get('children')
        require(isinstance(children, list) and len(children) == 1, 'UNSUPPORTED_GLB')
        current = children[0]
    axes, signs, offset = (0,1,2), (1,1,1), (0,0,0)
    for outer_axes, outer_signs, translation in reversed(transforms):
        offset = tuple(outer_signs[i]*offset[j]+translation[i] for i,j in enumerate(outer_axes))
        signs = tuple(outer_signs[i]*signs[j] for i,j in enumerate(outer_axes))
        axes = tuple(axes[j] for j in outer_axes)
    return mesh, axes, signs, offset


def content_bounds(path, vertex_room, triangle_room):
    doc, data = read_glb(path)
    mesh, axes, signs, translation = mesh_node(doc)
    read_object(mesh, {'primitives', 'name'}, {'primitives'}, 'UNSUPPORTED_GLB')
    primitives = mesh['primitives']
    require(isinstance(primitives, list) and 0 < len(primitives) <= 8, 'UNSUPPORTED_GLB')
    mins, maxs = [math.inf]*3, [-math.inf]*3
    vertices = triangles = 0
    for primitive in primitives:
        read_object(primitive, {'attributes','indices','material','mode'}, {'attributes'}, 'UNSUPPORTED_GLB')
        require(type(primitive.get('mode',4)) is int and primitive.get('mode',4) == 4 and isinstance(primitive['attributes'], dict) and
                'POSITION' in primitive['attributes'], 'UNSUPPORTED_GLB')
        count, points = records(doc, data, primitive['attributes']['POSITION'], 'VEC3', {5126: ('fff', 4)}, vertex_room-vertices)
        acc = index(doc['accessors'], primitive['attributes']['POSITION'])
        declared_min = vector(acc.get('min'), 3, 'INVALID_GLB')
        declared_max = vector(acc.get('max'), 3, 'INVALID_GLB')
        raw_min, raw_max = [math.inf]*3, [-math.inf]*3
        vertices += count
        triangle_indices = count
        if 'indices' in primitive:
            triangle_indices, indices = records(doc, data, primitive['indices'], 'SCALAR', GLB_TYPES, 3*(triangle_room-triangles))
            require(all(i < count for (i,) in indices), 'INVALID_GLB')
        require(triangle_indices >= 3 and triangle_indices % 3 == 0, 'INVALID_GLB')
        triangles += triangle_indices // 3
        require(triangles <= triangle_room, 'BUDGET_EXCEEDED')
        for point in points:
            for i, coordinate in enumerate(point):
                metric(coordinate, 'INVALID_GLB')
                raw_min[i] = min(raw_min[i], coordinate)
                raw_max[i] = max(raw_max[i], coordinate)
            x,y,z = (metric(signs[i]*point[axes[i]] + translation[i], 'INVALID_GLB') for i in range(3))
            # 3D Tiles applies the glTF Y-up to tile Z-up rotation after glTF node transforms.
            for axis, value in enumerate((x, -z, y)):
                mins[axis] = min(mins[axis], value)
                maxs[axis] = max(maxs[axis], value)
        for declared, actual in ((declared_min, raw_min), (declared_max, raw_max)):
            require(struct.unpack('<3f', struct.pack('<3f', *declared)) == tuple(actual), 'INVALID_GLB')
    return mins, maxs, vertices, triangles


def validate(root, declared):
    manifest = root/'tileset.json'
    require(0 < manifest.stat().st_size <= LIMITS['maxTilesetBytes'], 'BUDGET_EXCEEDED')
    require(0 < len(declared) <= LIMITS['maxContents'], 'BUDGET_EXCEEDED')
    bundle_bytes = manifest.stat().st_size
    for uri in sorted(declared):
        require(isinstance(uri, str) and GLB_URI.fullmatch(uri), 'UNSUPPORTED_CONTENT')
        size = (root/uri).stat().st_size
        bundle_bytes += size
        require(0 < size <= LIMITS['maxInputBytes'] and bundle_bytes <= LIMITS['maxBundleBytes'], 'BUDGET_EXCEEDED')
    tileset = read_object(read_json(manifest.read_bytes()), ROOT_KEYS, ROOT_KEYS, 'UNSUPPORTED_TILESET')
    asset = read_object(tileset['asset'], {'version', 'tilesetVersion'}, {'version'}, 'UNSUPPORTED_TILESET')
    require(asset['version'] == '1.1' and isinstance(asset.get('tilesetVersion', ''), str), 'UNSUPPORTED_TILESET')
    total_error = metric(tileset['geometricError'], 'INVALID_GEOMETRIC_ERROR')
    counts = dict(tiles=0, contents=0, vertices=0, triangles=0, maxDepth=0, maxBoundsOverrunM=0)
    seen, items = set(), []

    def walk(tile, depth, parent_error, parent_box, parent_offset):
        require(depth <= LIMITS['maxDepth'] and counts['tiles'] < LIMITS['maxTiles'], 'BUDGET_EXCEEDED')
        tile = read_object(tile, TILE_KEYS, {'geometricError','boundingVolume'}, 'UNSUPPORTED_TILESET')
        require(tile.get('refine', 'REPLACE') == 'REPLACE' and (depth or 'refine' in tile), 'UNSUPPORTED_TILESET')
        bounds = box(tile['boundingVolume'])
        offset = tile_offset(tile)
        world_offset = sum_xyz(parent_offset, offset)
        require(all(abs(n) <= LIMITS['maxAbsCoordinateM'] for n in world_offset), 'UNSUPPORTED_TRANSFORM')
        error = metric(tile['geometricError'], 'INVALID_GEOMETRIC_ERROR')
        require(0 <= error <= parent_error, 'INVALID_GEOMETRIC_ERROR')
        counts['tiles'] += 1
        counts['maxDepth'] = max(depth, counts['maxDepth'])
        if parent_box is not None:
            overrun = check_inside(sum_xyz(bounds[0], offset), sum_xyz(bounds[1], offset), parent_box)
            counts['maxBoundsOverrunM'] = max(overrun, counts['maxBoundsOverrunM'])
        if 'children' in tile:
            require('content' not in tile and isinstance(tile['children'], list) and tile['children'] and error > 0, 'UNSUPPORTED_TILESET')
            for child in tile['children']:
                walk(child, depth+1, error, bounds, world_offset)
            return
        require('content' in tile and error == 0, 'UNSUPPORTED_TILESET')
        content = read_object(tile['content'], {'uri'}, {'uri'}, 'UNSUPPORTED_CONTENT')
        uri = content['uri']
        require(isinstance(uri, str) and GLB_URI.fullmatch(uri), 'UNSUPPORTED_CONTENT')
        require(uri in declared and uri not in seen, 'CLOSURE_MISMATCH')
        seen.add(uri)
        counts['contents'] += 1
        mins,maxs,vertices,triangles = content_bounds(root.joinpath(*PurePosixPath(uri).parts),
            LIMITS['maxVertices']-counts['vertices'], LIMITS['maxTriangles']-counts['triangles'])
        absolute_min, absolute_max = sum_xyz(mins, world_offset), sum_xyz(maxs, world_offset)
        for corner in (absolute_min, absolute_max):
            for coordinate in corner:
                metric(coordinate, 'BOUNDS_MISMATCH')
        overrun = check_inside(mins, maxs, bounds)
        counts['maxBoundsOverrunM'] = max(overrun, counts['maxBoundsOverrunM'])
        counts['vertices'] += vertices
        counts['triangles'] += triangles
        items.append(dict(uri=uri, depth=depth, vertices=vertices, triangles=triangles,
                          minM=absolute_min, maxM=absolute_max))

    walk(tileset['root'], 0, total_error, None, (0,0,0))
    require(seen == declared and seen, 'CLOSURE_MISMATCH')
    return counts, items


def main():
    require(sys.implementation.name == 'cpython' and sys.version_info[:2] == (3,14), 'BACKEND_UNAVAILABLE')
    identity = dict(version=PROFILE['version'], python=platform.python_version())
    if sys.argv[1:] == ['--probe']:
        return dict(status='ready', **identity)
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = LIMITS['maxMemoryBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    for kind, limit in ((resource.RLIMIT_AS, as_limit),
                        (resource.RLIMIT_CPU, LIMITS['cpuSeconds']),
                        (resource.RLIMIT_FSIZE, LIMITS['maxResultBytes'])):
        resource.setrlimit(kind, (limit,limit))
    root = Path('/input')
    approved = read_json((root/'approved.json').read_bytes())
    require(isinstance(approved, list) and all(isinstance(uri, str) for uri in approved), 'UNSUPPORTED_CONTENT')
    declared = set(approved)
    require(len(declared) == len(approved), 'CLOSURE_MISMATCH')
    counts, items = validate(root, declared)
    report = dict(counts=counts, contents=items)
    with Path('/output/report.json').open('x') as stream:
        json.dump(report, stream, allow_nan=False, separators=(',', ':'))
    return dict(status='ok', counts=counts, **identity)


if __name__ == '__main__':
    try:
        result = main()
    except Rejection as error:
        result = dict(status='error', code=str(error))
    except MemoryError:
        result = dict(status='error', code='BUDGET_EXCEEDED')
    except OSError:
        result = dict(status='error', code='BACKEND_FAILED')
    print(json.dumps(result, allow_nan=False, ensure_ascii=True))

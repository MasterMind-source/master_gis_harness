"""Organize a bounded local scene with portable, byte-preserving GLB references."""

from hashlib import sha256
import json
import math
from pathlib import Path
import platform
import re
import resource
import struct
import sys

PROFILE = json.loads(Path(__file__).with_name('backend-profile.json').read_text())
LIMITS = PROFILE['limits']
SEGMENT = r'[A-Za-z0-9][A-Za-z0-9_-]{0,63}'
RESOURCE_URI = re.compile(rf'(?:{SEGMENT}/){{0,4}}{SEGMENT}\.glb')
IDENTIFIER = re.compile(SEGMENT)
FRAME_KEYS = {'id', 'kind', 'unit', 'upAxis', 'horizontalDatum', 'verticalDatum'}
SCENE_KEYS = {'schema_id', 'frame', 'camera', 'layers'}
CAMERA_KEYS = {'positionM', 'targetM', 'upHint', 'verticalFovDeg'}
LAYER_KEYS = {'id', 'resource', 'translationM', 'visible'}


class Rejection(ValueError):
    """Fixed failure code for the native tool result."""


def require(condition, code):
    if not condition:
        raise Rejection(code)


def exact_keys(obj, keys, code):
    require(isinstance(obj, dict) and obj.keys() == keys, code)
    return obj


def unique_object(pairs):
    value = dict(pairs)
    require(len(value) == len(pairs), 'INVALID_JSON')
    return value


def bad_constant(_):
    raise Rejection('INVALID_JSON')


def read_json(raw):
    try:
        return json.loads(raw.decode('utf-8'), object_pairs_hook=unique_object, parse_constant=bad_constant)
    except (UnicodeError, json.JSONDecodeError, RecursionError, ValueError) as error:
        if isinstance(error, Rejection):
            raise
        raise Rejection('INVALID_JSON') from None


def vector(items, bound, code):
    require(isinstance(items, list) and len(items) == 3 and all(
        type(value) in (int, float) and -bound <= value <= bound for value in items), code)
    return items


def cross(a, b):
    ax, ay, az = a
    bx, by, bz = b
    return ay*bz-az*by, az*bx-ax*bz, ax*by-ay*bx


def unit(vector_, minimum):
    length = math.hypot(*vector_)
    require(length >= minimum, 'INVALID_CAMERA')
    return [value/length for value in vector_]


def camera(request):
    pose = exact_keys(request, CAMERA_KEYS, 'INVALID_CAMERA')
    position = vector(pose['positionM'], LIMITS['maxAbsCoordinateM'], 'INVALID_CAMERA')
    target = vector(pose['targetM'], LIMITS['maxAbsCoordinateM'], 'INVALID_CAMERA')
    hint = unit(vector(pose['upHint'], 1, 'INVALID_CAMERA'), LIMITS['minCameraSine'])
    fov = pose['verticalFovDeg']
    require(type(fov) in (int,float) and 1 <= fov <= 120, 'INVALID_CAMERA')
    forward = unit([b-a for a,b in zip(position,target,strict=True)], LIMITS['minCameraDistanceM'])
    right = unit(cross(forward,hint), LIMITS['minCameraSine'])
    up = unit(cross(right,forward), LIMITS['minCameraSine'])
    return {**pose, 'forward':forward, 'right':right, 'up':up}


def gltf_index(items, ref):
    require(isinstance(items, list) and type(ref) is int and 0 <= ref < len(items)
            and isinstance(items[ref], dict), 'INVALID_GLB')
    return items[ref]


def read_accessor(model, data, ref, kind, formats):
    accessor = gltf_index(model.get('accessors'), ref)
    component = accessor.get('componentType')
    require(type(component) is int and component in formats and accessor.get('type') == kind
            and accessor.get('normalized', False) is False, 'UNSUPPORTED_GLB')
    fmt, alignment = formats[component]
    element = struct.Struct('<' + fmt)
    view = gltf_index(model.get('bufferViews'), accessor.get('bufferView'))
    require(type(view.get('buffer')) is int and view['buffer'] == 0, 'INVALID_GLB')
    start, offset = view.get('byteOffset', 0), accessor.get('byteOffset', 0)
    size, count = view.get('byteLength'), accessor.get('count')
    stride = view.get('byteStride', element.size)
    require(all(type(n) is int and n >= 0 for n in (start, offset, size, count, stride))
            and count > 0 and element.size <= stride <= 252 and stride % alignment == 0
            and (start + offset) % alignment == 0 and start + size <= len(data)
            and offset + (count - 1) * stride + element.size <= size, 'INVALID_GLB')
    if 'byteStride' in view:
        require(kind == 'VEC3' and stride % 4 == 0, 'INVALID_GLB')
    return count, (element.unpack_from(data, start + offset + i * stride) for i in range(count))


def check_geometry(meshes, model, data):
    positions = elements = 0
    for mesh in meshes:
        require(isinstance(mesh, dict) and isinstance(mesh.get('primitives'), list) and mesh['primitives'],
                'INVALID_GLB')
        for primitive in mesh['primitives']:
            require(isinstance(primitive, dict) and isinstance(primitive.get('attributes'), dict)
                    and 'POSITION' in primitive['attributes'], 'INVALID_GLB')
            count, points = read_accessor(model, data, primitive['attributes']['POSITION'], 'VEC3', {5126: ('3f', 4)})
            positions += count
            require(positions <= LIMITS['maxDecodedPositions'], 'BUDGET_EXCEEDED')
            require(all(all(abs(v) <= LIMITS['maxAbsCoordinateM'] for v in point) for point in points), 'INVALID_GLB')
            length = count
            if 'indices' in primitive:
                length, indices = read_accessor(model, data, primitive['indices'], 'SCALAR',
                                                {5121: ('B', 1), 5123: ('H', 2), 5125: ('I', 4)})
                require(length <= LIMITS['maxDecodedElements'] - elements, 'BUDGET_EXCEEDED')
                require(all(i < count for (i,) in indices), 'INVALID_GLB')
            elements += length
            require(elements <= LIMITS['maxDecodedElements'], 'BUDGET_EXCEEDED')
            mode = primitive.get('mode', 4)
            require(type(mode) is int and 0 <= mode <= 6, 'UNSUPPORTED_GLB')
            minimum = (1, 2, 2, 2, 3, 3, 3)[mode]
            require(length >= minimum and (mode not in (1, 4) or length % minimum == 0), 'INVALID_GLB')


def inspect_glb(path, expected):
    data = path.read_bytes()
    require(sha256(data).hexdigest() == expected, 'INPUT_CHANGED')
    require(len(data) >= 28, 'INVALID_GLB')
    magic, version, length = struct.unpack_from('<4sII', data)
    require(magic == b'glTF' and version == 2 and length == len(data), 'INVALID_GLB')
    json_length, json_type = struct.unpack_from('<I4s', data, 12)
    cursor = 20 + json_length
    require(json_type == b'JSON' and json_length % 4 == 0 and cursor + 8 <= len(data), 'INVALID_GLB')
    bin_length, bin_type = struct.unpack_from('<I4s', data, cursor)
    require(bin_type == b'BIN\0' and bin_length % 4 == 0 and cursor + 8 + bin_length == len(data), 'INVALID_GLB')
    model = read_json(data[20:cursor])
    require(isinstance(model,dict) and isinstance(model.get('asset'),dict)
            and model['asset'].get('version') == '2.0', 'UNSUPPORTED_GLB')
    require(not {'animations','skins','cameras','images','samplers','textures'} & model.keys(), 'UNSUPPORTED_GLB')
    buffers = model.get('buffers')
    require(isinstance(buffers,list) and len(buffers) == 1 and isinstance(buffers[0],dict), 'UNSUPPORTED_GLB')
    used = buffers[0].get('byteLength')
    require(type(used) is int and 0 < used <= bin_length and bin_length-used < 4, 'INVALID_GLB')
    pending = [model]
    while pending:
        item = pending.pop()
        if isinstance(item,dict):
            require('uri' not in item, 'EXTERNAL_RESOURCE')
            require(not {'extensions','extensionsUsed','extensionsRequired','sparse','targets'} & item.keys()
                    and not any(key.endswith('Texture') for key in item), 'UNSUPPORTED_GLB')
            pending.extend(item.values())
        elif isinstance(item,list):
            pending.extend(item)
    nodes, scenes, meshes = (model.get(field) for field in ('nodes','scenes','meshes'))
    require(isinstance(nodes,list) and nodes and isinstance(scenes,list) and len(scenes) == 1
            and isinstance(scenes[0],dict) and isinstance(meshes,list) and meshes and
            type(model.get('scene',0)) is int and model.get('scene',0) == 0, 'UNSUPPORTED_GLB')
    roots = scenes[0].get('nodes')
    require(isinstance(roots,list) and roots, 'INVALID_GLB')
    seen = set()
    used_meshes = set()
    pending = roots.copy()
    while pending:
        ref = pending.pop()
        require(type(ref) is int and 0 <= ref < len(nodes) and ref not in seen, 'INVALID_GLB')
        seen.add(ref)
        node = nodes[ref]
        require(isinstance(node,dict) and not {'camera','skin','weights'} & node.keys(), 'UNSUPPORTED_GLB')
        children = node.get('children',[])
        require(isinstance(children,list), 'INVALID_GLB')
        pending.extend(children)
        if 'mesh' in node:
            mesh = node['mesh']
            require(type(mesh) is int and 0 <= mesh < len(meshes), 'INVALID_GLB')
            used_meshes.add(mesh)
    require(len(seen) == len(nodes) and len(used_meshes) == len(meshes), 'INVALID_GLB')
    check_geometry(meshes, model, memoryview(data)[cursor+8:cursor+8+used])
    return len(data)


def prepare(root, approval):
    plan = exact_keys(read_json((root/'scene.json').read_bytes()), SCENE_KEYS, 'INVALID_SCENE')
    require(plan['schema_id'] == 'gis-harness/local-scene-plan@1.0', 'INVALID_SCENE')
    frame = exact_keys(plan['frame'], FRAME_KEYS, 'UNSUPPORTED_FRAME')
    expected = {'id':approval['frameId'], 'kind':'LOCAL_UNREFERENCED', 'unit':'m',
                'upAxis':'Z', 'horizontalDatum':None, 'verticalDatum':None}
    require(frame == expected, 'UNSUPPORTED_FRAME')
    pose = camera(plan['camera'])
    layers = plan['layers']
    require(isinstance(layers,list) and len(layers) > 0, 'INVALID_SCENE')
    require(len(layers) <= LIMITS['maxLayers'], 'BUDGET_EXCEEDED')
    by_uri = {asset['uri']:asset for asset in approval['resources']}
    seen_ids, used_uris, results = set(), set(), []
    for layer in layers:
        exact_keys(layer,LAYER_KEYS,'INVALID_SCENE')
        name,uri = layer['id'],layer['resource']
        require(isinstance(name,str) and IDENTIFIER.fullmatch(name) and name.lower() not in seen_ids, 'INVALID_LAYER')
        require(isinstance(uri,str) and RESOURCE_URI.fullmatch(uri), 'INVALID_LAYER')
        require(type(layer['visible']) is bool, 'INVALID_LAYER')
        placement = vector(layer['translationM'], LIMITS['maxAbsCoordinateM'], 'INVALID_LAYER')
        require(uri in by_uri, 'CLOSURE_MISMATCH')
        seen_ids.add(name.lower())
        used_uris.add(uri)
        results.append(dict(id=name, sourceUri=uri, translationM=placement, visible=layer['visible']))
    require(used_uris == by_uri.keys(), 'CLOSURE_MISMATCH')
    sizes = {}
    for uri, asset in by_uri.items():
        require(asset['frameId'] == frame['id'], 'UNSUPPORTED_FRAME')
        sizes[uri] = inspect_glb(root/uri, asset['sha256'])
    counts = dict(layers=len(results), visibleLayers=sum(layer['visible'] for layer in results),
                  inputResources=len(sizes), resources=len({asset['sha256'] for asset in by_uri.values()}))
    return dict(frame=frame, camera=pose, layers=results, sizes=sizes, counts=counts)


def main():
    require(sys.implementation.name == 'cpython' and sys.version_info[:2] == (3,14), 'BACKEND_UNAVAILABLE')
    identity = dict(version=PROFILE['version'], python=platform.python_version())
    if sys.argv[1:] == ['--probe']:
        return dict(status='ready', **identity)
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = LIMITS['maxMemoryBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    for kind, limit in ((resource.RLIMIT_AS,as_limit), (resource.RLIMIT_CPU,LIMITS['cpuSeconds']),
                        (resource.RLIMIT_FSIZE,LIMITS['maxResultBytes'])):
        resource.setrlimit(kind, (limit,limit))
    root = Path('/input')
    report = prepare(root, read_json((root/'approved.json').read_bytes()))
    with Path('/output/report.json').open('x', encoding='utf-8') as output:
        json.dump(report, output, allow_nan=False, separators=(',',':'))
    return dict(status='ok', counts=report['counts'], **identity)


if __name__ == '__main__':
    try:
        result = main()
    except Rejection as error:
        result = dict(status='error', code=str(error))
    except (OSError, MemoryError):
        result = dict(status='error', code='BACKEND_FAILED')
    print(json.dumps(result, allow_nan=False, ensure_ascii=True))

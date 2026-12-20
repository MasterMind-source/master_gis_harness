"""Admit the self-contained static GLB subset used by the offline viewer."""

import json
import math
from pathlib import Path
import platform
import resource
import struct
import sys

PROFILE = json.loads(Path(__file__).with_name('backend-profile.json').read_text())
LIMITS = PROFILE['limits']
CODES = {5120:'b',5121:'B',5122:'h',5123:'H',5125:'I',5126:'f'}
ARITY = {'SCALAR':1,'VEC2':2,'VEC3':3,'VEC4':4}


class Rejection(ValueError):
    """A fixed admission failure code."""


def require(condition, code='INVALID_GLB'):
    if not condition:
        raise Rejection(code)


def object_from_pairs(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs))
    return result


def bad_constant(_):
    raise Rejection('INVALID_GLB')


def decode(data):
    require(len(data) >= 28)
    magic, version, length = struct.unpack_from('<4sII', data)
    require(magic == b'glTF' and version == 2 and length == len(data))
    json_length, json_type = struct.unpack_from('<I4s', data, 12)
    offset = 20 + json_length
    require(json_type == b'JSON' and json_length % 4 == 0 and offset+8 <= len(data))
    bin_length, bin_type = struct.unpack_from('<I4s', data, offset)
    require(bin_type == b'BIN\0' and bin_length % 4 == 0 and offset+8+bin_length == len(data))
    try:
        doc = json.loads(data[20:offset].decode('utf-8'), object_pairs_hook=object_from_pairs, parse_constant=bad_constant)
    except (UnicodeError,json.JSONDecodeError,RecursionError,ValueError):
        raise Rejection('INVALID_GLB') from None
    require(isinstance(doc,dict) and isinstance(doc.get('asset'),dict) and doc['asset'].get('version') == '2.0',
            'UNSUPPORTED_GLB')
    require(not {'animations','skins','cameras','images','samplers','textures'} & doc.keys(), 'UNSUPPORTED_GLB')
    pending = [doc]
    while pending:
        item = pending.pop()
        if isinstance(item,dict):
            require('uri' not in item,'EXTERNAL_RESOURCE')
            require(not {'extensions','extensionsUsed','extensionsRequired','sparse','targets'} & item.keys()
                    and not any(key.endswith('Texture') for key in item), 'UNSUPPORTED_GLB')
            pending.extend(item.values())
        elif isinstance(item,list):
            pending.extend(item)
    buffers=doc.get('buffers')
    require(isinstance(buffers,list) and len(buffers)==1 and isinstance(buffers[0],dict),'UNSUPPORTED_GLB')
    used=buffers[0].get('byteLength')
    require(type(used) is int and 0 < used <= bin_length and bin_length-used < 4)
    return doc, memoryview(data)[offset+8:offset+8+used]


def index(items, n):
    require(isinstance(items,list) and type(n) is int and 0 <= n < len(items) and isinstance(items[n],dict))
    return items[n]


def vector(values, n, limit):
    require(isinstance(values,list) and len(values)==n and
            all(type(v) in (int,float) and -limit <= v <= limit for v in values))


def check_nodes(doc):
    scenes,nodes,meshes=(doc.get(key) for key in ('scenes','nodes','meshes'))
    require(isinstance(scenes,list) and len(scenes)==1 and type(doc.get('scene',0)) is int and doc.get('scene',0)==0
            and isinstance(meshes,list) and len(meshes)==1 and isinstance(nodes,list) and 1 <= len(nodes) <= 16,
            'UNSUPPORTED_GLB')
    roots=index(scenes,0).get('nodes')
    require(isinstance(roots,list) and len(roots)==1,'UNSUPPORTED_GLB')
    pending = [(roots[0], (0, 1, 2), (1, 1, 1), (0, 0, 0))]
    seen = set()
    selected = None
    while pending:
        ref, parent_axes, parent_signs, parent_offset = pending.pop()
        node=index(nodes,ref)
        require(ref not in seen)
        seen.add(ref)
        require(not {'weights','skin','camera','rotation','scale'} & node.keys(),'UNSUPPORTED_GLB')
        axes, signs, offset = (0, 1, 2), (1, 1, 1), (0, 0, 0)
        if 'matrix' in node:
            matrix=node['matrix']
            vector(matrix,16,LIMITS['maxLocalPositionM'])
            require('translation' not in node and matrix[3:12:4]==[0,0,0] and matrix[15]==1,'UNSUPPORTED_GLB')
            rows=[matrix[i:12:4] for i in range(3)]
            require(all(set(row)<={-1,0,1} and sum(map(abs,row))==1 for row in rows)
                    and all(sum(abs(row[i]) for row in rows)==1 for i in range(3)),'UNSUPPORTED_GLB')
            axes = tuple(next(i for i, v in enumerate(row) if v) for row in rows)
            signs = tuple(row[axis] for row, axis in zip(rows, axes, strict=True))
            offset = matrix[12:15]
        if 'translation' in node:
            offset = node['translation']
            vector(offset, 3, LIMITS['maxLocalPositionM'])
        placed_axes = tuple(axes[axis] for axis in parent_axes)
        placed_signs = tuple(parent_signs[i] * signs[axis] for i, axis in enumerate(parent_axes))
        placed_offset = tuple(parent_offset[i] + parent_signs[i] * offset[axis] for i, axis in enumerate(parent_axes))
        vector(list(placed_offset), 3, LIMITS['maxLocalPositionM'])
        children=node.get('children',[])
        require(isinstance(children,list) and len(children)<=len(nodes))
        pending.extend((child, placed_axes, placed_signs, placed_offset) for child in children)
        if 'mesh' in node:
            require(selected is None, 'UNSUPPORTED_GLB')
            selected = index(meshes, node['mesh']), placed_axes, placed_signs, placed_offset
    require(len(seen) == len(nodes) and selected is not None, 'UNSUPPORTED_GLB')
    return selected


def accessor(doc, data, number):
    record=index(doc['accessors'],number)
    component=record.get('componentType')
    kind=record.get('type')
    require(type(component) is int and component in CODES and isinstance(kind,str) and kind in ARITY,'UNSUPPORTED_GLB')
    code=CODES[component]
    width=struct.calcsize('<'+code)
    element=struct.Struct('<'+code*ARITY[kind])
    count=record.get('count')
    require(type(count) is int and count > 0)
    require(count<=3*LIMITS['maxTriangles'],'BUDGET_EXCEEDED')
    view=index(doc['bufferViews'],record.get('bufferView'))
    require(type(view.get('buffer')) is int and view['buffer']==0)
    start=view.get('byteOffset',0)
    relative=record.get('byteOffset',0)
    size=view.get('byteLength')
    stride=view.get('byteStride',element.size)
    require(all(type(n) is int and n>=0 for n in (start,relative,size,stride)))
    require(element.size<=stride<=252 and stride%width==0 and (start+relative)%width==0 and start+size<=len(data)
            and relative+(count-1)*stride+element.size<=size)
    items=(element.unpack_from(data,start+relative+i*stride) for i in range(count))
    if component==5126:
        require(all(all(math.isfinite(x) for x in row) for row in items))
        items=(element.unpack_from(data,start+relative+i*stride) for i in range(count))
    return record, count, items


def inspect(path):
    doc,data=decode(path.read_bytes())
    mesh, axes, signs, offset = check_nodes(doc)
    primitives=mesh.get('primitives')
    require(isinstance(primitives,list) and 1<=len(primitives)<=8,'UNSUPPORTED_GLB')
    require(isinstance(doc.get('accessors'),list) and len(doc['accessors'])<=LIMITS['maxAccessors'] and
            isinstance(doc.get('bufferViews'),list),'UNSUPPORTED_GLB')
    vertices=triangles=0
    mins, maxs = [math.inf] * 3, [-math.inf] * 3
    for primitive in primitives:
        require(isinstance(primitive,dict) and type(primitive.get('mode',4)) is int and primitive.get('mode',4)==4,
                'UNSUPPORTED_GLB')
        attributes=primitive.get('attributes')
        require(isinstance(attributes,dict) and 'POSITION' in attributes and len(attributes)<=8,'UNSUPPORTED_GLB')
        positions,count,points=accessor(doc,data,attributes['POSITION'])
        require(positions['type']=='VEC3' and positions['componentType']==5126 and not positions.get('normalized',False),
                'UNSUPPORTED_GLB')
        for point in points:
            require(all(abs(v) <= LIMITS['maxLocalPositionM'] for v in point), 'BUDGET_EXCEEDED')
            for i, axis in enumerate(axes):
                value = signs[i] * point[axis] + offset[i]
                require(abs(value) <= LIMITS['maxLocalPositionM'], 'BUDGET_EXCEEDED')
                mins[i], maxs[i] = min(mins[i], value), max(maxs[i], value)
        vertices+=count
        require(vertices<=LIMITS['maxVertices'],'BUDGET_EXCEEDED')
        for semantic,ref in attributes.items():
            if semantic!='POSITION':
                _, length, _=accessor(doc,data,ref)
                require(length==count)
        index_count=count
        if 'indices' in primitive:
            indices,index_count,items=accessor(doc,data,primitive['indices'])
            require(indices['type']=='SCALAR' and indices['componentType'] in {5121,5123,5125}
                    and not indices.get('normalized',False))
            require(all(i<count for (i,) in items))
        require(index_count >= 3 and index_count % 3 == 0)
        triangles+=index_count//3
        require(triangles<=LIMITS['maxTriangles'],'BUDGET_EXCEEDED')
    require(triangles>0)
    return (dict(primitives=len(primitives), vertices=vertices, triangles=triangles),
            dict(minM=mins, maxM=maxs))


def main():
    require(sys.implementation.name=='cpython' and sys.version_info[:2]==(3,14),'BACKEND_UNAVAILABLE')
    identity=dict(version=PROFILE['version'],python=platform.python_version())
    if sys.argv[1:]==['--probe']:
        return dict(status='ready',**identity)
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = LIMITS['maxMemoryBytes']
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    for kind,limit in ((resource.RLIMIT_AS,as_limit),(resource.RLIMIT_CPU,LIMITS['cpuSeconds'])):
        resource.setrlimit(kind,(limit,limit))
    counts, bounds = inspect(Path('/input/model.glb'))
    return dict(status='ok', counts=counts, bounds=bounds, **identity)


if __name__=='__main__':
    try:
        result=main()
    except Rejection as error:
        result=dict(status='error',code=str(error))
    except (OSError,MemoryError):
        result=dict(status='error',code='BACKEND_FAILED')
    print(json.dumps(result,ensure_ascii=True,allow_nan=False))

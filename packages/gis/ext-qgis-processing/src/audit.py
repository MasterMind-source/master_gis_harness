"""Parse only UTF-8 data. This module never loads a Processing artifact."""
import ast
import re
import sys
from xml.etree import ElementTree

NATIVE = {'native:fixgeometries', 'native:centroids', 'native:convexhull', 'native:dissolve', 'native:multiparttosingleparts'}
IMPORTS = {
    'qgis.core': {
        'QgsProcessingAlgorithm', 'QgsProcessingException', 'QgsProcessingParameterFeatureSource',
        'QgsProcessingParameterFeatureSink', 'QgsProcessingParameterDistance', 'QgsWkbTypes',
        'QgsGeometry', 'QgsPointXY', 'QgsFeature', 'QgsFeatureSink', 'QgsFields', 'QgsField',
    },
    'qgis.analysis': {'QgsNetworkDistanceStrategy', 'QgsGraph'},
    'math': {'pi', 'sqrt', 'hypot', 'sin', 'cos', 'radians', 'degrees', 'ceil', 'floor', 'isfinite', 'log', 'exp'},
    'statistics': {'mean', 'median', 'stdev', 'fmean'},
    'processing': {'run'},
}
METHODS = {
    'sourceCrs', 'fields', 'getFeatures',
    'geometry', 'area', 'length', 'buffer', 'centroid', 'convexHull', 'isEmpty', 'isGeosValid', 'makeValid', 'setGeometry',
    'attribute', 'attributes', 'setAttributes', 'setAttribute', 'featureCount', 'addFeature', 'finalize', 'isCanceled',
    'setProgress', 'wkbType', 'Point', 'LineString', 'Polygon', 'MultiPoint', 'MultiLineString', 'MultiPolygon', 'FastInsert',
}
ACCESSORS = {'parameterAsSource': 'INPUT', 'parameterAsDouble': 'DISTANCE', 'parameterAsSink': 'OUTPUT'}
FUNCTIONS = {'abs', 'min', 'max', 'round', 'len', 'float', 'int', 'enumerate', 'range', 'sum', 'zip'}
HOOKS = {'name', 'displayName', 'createInstance', 'initAlgorithm', 'processAlgorithm', 'group', 'groupId', 'shortHelpString'}


def check(condition):
    if not condition:
        raise ValueError('Unsupported Processing artifact')


def method(node, calls, imports):
    check(isinstance(node.ctx, ast.Load))
    owner = node.value.id if isinstance(node.value, ast.Name) else None
    call = calls.get(node)
    if node.attr in ACCESSORS:
        check(owner == 'self' and call and len(call.args) >= 3 and not call.keywords)
        params, key, context = call.args[:3]
        check(isinstance(params, ast.Name) and params.id == 'parameters'
              and isinstance(key, ast.Constant) and key.value == ACCESSORS[node.attr]
              and isinstance(context, ast.Name) and context.id == 'context')
    elif node.attr == 'addParameter':
        check(owner == 'self' and call)
    elif node.attr == 'run':
        check(owner == 'processing' and owner in imports and call and call.args
              and isinstance(call.args[0], ast.Constant) and call.args[0].value in NATIVE)
    else:
        check(node.attr in METHODS or owner in ('math', 'statistics') and owner in imports and node.attr in IMPORTS[owner])


def script(text):
    check(not re.search(r'coding[=:]', text))
    tree = ast.parse(text)
    imports = set()
    classes = []
    for item in tree.body:
        if isinstance(item, ast.ClassDef):
            classes.append(item)
        elif isinstance(item, (ast.Import, ast.ImportFrom)):
            for alias in item.names:
                check(not alias.asname)
                if isinstance(item, ast.ImportFrom):
                    check(not item.level and alias.name in IMPORTS.get(item.module, ()) and item.module != 'processing')
                else:
                    check(alias.name in ('math', 'statistics', 'processing'))
                imports.add(alias.name)
        else:
            check(isinstance(item, ast.Expr) and isinstance(item.value, ast.Constant) and isinstance(item.value.value, str))
    cls, = classes
    check(not cls.decorator_list and not cls.keywords and not getattr(cls, 'type_params', None) and len(cls.bases) == 1
          and isinstance(cls.bases[0], ast.Name) and cls.bases[0].id == 'QgsProcessingAlgorithm'
          and 'QgsProcessingAlgorithm' in imports and re.fullmatch('[A-Z][A-Za-z0-9_]*', cls.name)
          and cls.name not in imports)
    check(all(isinstance(fn, ast.FunctionDef) and fn.name in HOOKS and not fn.decorator_list and not getattr(fn, 'type_params', None)
              and all(isinstance(v, ast.Constant) for v in fn.args.defaults) for fn in cls.body))
    names = {fn.name for fn in cls.body}
    check(len(names) == len(cls.body) and HOOKS - names <= {'group', 'groupId', 'shortHelpString'})
    process = next(fn for fn in cls.body if fn.name == 'processAlgorithm')
    check([arg.arg for arg in process.args.args] == ['self', 'parameters', 'context', 'feedback'])
    allowed = imports | FUNCTIONS | {cls.name}
    calls = {node.func: node for node in ast.walk(tree) if isinstance(node, ast.Call)}
    for node in ast.walk(tree):
        check(isinstance(node, (
            ast.Module, ast.ClassDef, ast.FunctionDef, ast.arguments, ast.arg, ast.Import, ast.ImportFrom, ast.alias,
            ast.Expr, ast.Call, ast.keyword, ast.Return, ast.Assign, ast.Name, ast.Attribute, ast.Constant, ast.Load, ast.Store,
            ast.For, ast.If, ast.IfExp, ast.Raise, ast.Continue, ast.Break, ast.Tuple, ast.List, ast.Dict, ast.Subscript,
            ast.Compare, ast.cmpop, ast.BinOp, ast.operator, ast.UnaryOp, ast.unaryop, ast.BoolOp, ast.boolop,
        )))
        if isinstance(node, ast.Constant):
            check(isinstance(node.value, (int, float, str, type(None))))
            if isinstance(node.value, str):
                check(node.value in NATIVE or re.fullmatch(r'[\w .,-]{0,256}', node.value) and '..' not in node.value)
        elif isinstance(node, ast.Name):
            check(not node.id.startswith('_') and node.id not in {
                'eval', 'exec', 'compile', 'open', 'globals', 'locals', 'vars', 'getattr', 'setattr', 'type', 'dir', 'breakpoint',
            })
            if isinstance(node.ctx, ast.Store):
                check(node.id not in allowed and node.id not in {'self', 'parameters', 'context', 'feedback'})
        elif isinstance(node, ast.arg):
            check(not node.arg.startswith('_') and node.arg not in allowed)
        elif isinstance(node, ast.Attribute):
            method(node, calls, imports)
        elif isinstance(node, ast.Call):
            check(isinstance(node.func, ast.Attribute) or isinstance(node.func, ast.Name) and node.func.id in allowed)
            check(all(kw.arg and not kw.arg.startswith('_') for kw in node.keywords))
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            check(node in tree.body)
        elif isinstance(node, ast.FunctionDef):
            check(node in cls.body)
        elif isinstance(node, ast.ClassDef):
            check(node is cls)
        elif isinstance(node, ast.Subscript):
            check(isinstance(node.ctx, ast.Load))
    return cls.name


def option(node, depth=0):
    check(depth < 16 and node.tag == 'Option' and node.attrib.keys() <= {'name', 'type', 'value'}
          and not (node.text or '').strip() and not (node.tail or '').strip())
    kind = node.get('type')
    if kind in ('Map', 'List'):
        check('value' not in node.attrib)
    if kind == 'Map':
        result = {}
        for child in node:
            key = child.get('name', '')
            check(re.fullmatch(r'[A-Za-z_][A-Za-z_0-9]{0,80}|native:[a-z]+_[0-9]+', key) and key not in result)
            result[key] = option(child, depth + 1)
        return result
    if kind == 'List':
        check(all('name' not in child.attrib for child in node))
        return [option(child, depth + 1) for child in node]
    check(not len(node) and kind in (None, 'invalid', 'QString', 'int', 'double', 'bool'))
    value = node.get('value', '')
    check(re.fullmatch(r'[A-Za-z0-9 _.,-]{0,128}|native:[a-z]+(?:_[0-9]+)?', value) and '..' not in value)
    return value


def model(text):
    check(not any(token in text for token in ('<!', '<?', '&', '\x00')))
    root = ElementTree.fromstring(text)
    data = option(root)
    check(data.keys() <= {
        'children', 'designerParameterValues', 'groupBoxes', 'help', 'internal_version', 'modelVariables', 'model_group',
        'model_name', 'outputGroup', 'outputOrder', 'parameterDefinitions', 'parameterOrder', 'parameters',
    })
    children = data['children']
    sources = {}
    destinations = []
    check(0 < len(children) <= 16 and not data.get('modelVariables') and not data.get('designerParameterValues'))
    check(len(root.findall(".//Option[@name='alg_id']")) == len(children))
    for key, child in children.items():
        algorithm = child['alg_id']
        check(algorithm in NATIVE and key == child['id'] and key.startswith(algorithm + '_')
              and child['active'] == 'true' and not child.get('alg_config') and not child.get('dependencies'))
        check(set(child['params']) == {'INPUT'})
        binding, = child['params']['INPUT']
        check(binding == {'parameter_name': 'INPUT', 'source': '0'} or
              binding.get('child_id') in children and binding == {
                  'child_id': binding['child_id'], 'output_name': 'OUTPUT', 'source': '1'})
        sources[key] = binding.get('child_id')
        for name, output in (child.get('outputs') or {}).items():
            destinations.append(key)
            check(name == output['output_name'] == 'OUTPUT' and output['child_id'] == key and not output.get('default_value'))
    # Only a single connected vector chain can write the final sink.
    current, = destinations
    visited = set()
    while current:
        check(current not in visited)
        visited.add(current)
        current = sources[current]
    check(visited == children.keys())
    definitions = data['parameterDefinitions']
    check(len(definitions) == 2 and definitions['INPUT']['parameter_type'] == 'source'
          and sorted(item['parameter_type'] for item in definitions.values()) == ['sink', 'source']
          and all(not item.get('default') and not item.get('defaultGui') for item in definitions.values()))
    return {key: child['alg_id'] for key, child in children.items()}


def inspect_artifact(kind, data):
    check(0 < len(data) <= 256 * 1024)
    text = data.decode('utf-8')
    return {'qgis_script': script, 'qgis_model': model}[kind](text)


if __name__ == '__main__':
    try:
        inspect_artifact(sys.argv[1], sys.stdin.buffer.read(256 * 1024 + 1))
    except (ValueError, SyntaxError, KeyError, TypeError, AttributeError, RecursionError, ElementTree.ParseError):
        sys.exit(1)
    print('OK')

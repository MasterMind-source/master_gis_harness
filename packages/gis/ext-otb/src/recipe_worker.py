"""Verify the same builtin and asset snapshot bytes as the host before engine dispatch."""

from hashlib import sha256
from importlib.util import module_from_spec, spec_from_file_location
import json
import math
from pathlib import Path
import re
import tempfile


class RecipeRefusal(Exception):
    """Stable recipe diagnostic returned to the host."""


def require(condition, code):
    if not condition:
        raise RecipeRefusal(code)


def load_module(name, path):
    spec = spec_from_file_location(name, path)
    module = module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def bounded(spec, value):
    if 'choices' in spec and not any(value == choice and (type(value) is bool) == (type(choice) is bool)
                                     for choice in spec['choices']):
        return False
    kind = spec['type']
    if kind == 'boolean':
        return type(value) is bool
    if kind == 'string':
        return (isinstance(value, str) and spec['minLength'] <= len(value) <= spec['maxLength']
                and (re.fullmatch(r'EPSG:[1-9][0-9]{0,7}', value) is not None
                     if spec.get('syntax') == 'epsg' else 'choices' in spec))
    return (type(value) in (int, float) and math.isfinite(value) and spec['min'] <= value <= spec['max']
            and (kind != 'integer' or (value == int(value) and abs(value) <= 2**53 - 1)))


def constrained(spec, limit):
    if spec['type'] != limit['type'] or ('default' in spec and not bounded(limit, spec['default'])):
        return False
    if spec['type'] == 'string':
        return spec['minLength'] >= limit['minLength'] and spec['maxLength'] <= limit['maxLength']
    if spec['type'] in ('number', 'integer'):
        return spec['min'] >= limit['min'] and spec['max'] <= limit['max']
    return True


def pinned_recipe(staged, pack_id, recipe_id, snapshot, recipe_sha, supplied, family):
    for value in (pack_id, recipe_id):
        require(isinstance(value, str) and re.fullmatch(r'[a-z0-9][a-z0-9_-]{0,63}', value), 'INVALID_ARGUMENT')
    try:
        # This is the installed registry's resolver, staged by the host as a code resource.
        registry = load_module('asset_snapshot_resolver', staged / 'resolver.py')
        with tempfile.TemporaryDirectory(prefix='recipe-snapshot-') as temporary:
            root = Path(temporary)
            directory = root / 'snapshots' / snapshot
            assets = directory / 'assets' / pack_id
            assets.mkdir(parents=True)
            (directory / 'snapshot.json').write_bytes((staged / 'snapshot.json').read_bytes())
            (assets / (recipe_id + '.json')).write_bytes((staged / 'recipe.json').read_bytes())
            selected = registry.AssetSnapshotResolver(root, snapshot).resolve_recipe(recipe_id)
    except (OSError, ValueError, RuntimeError, TypeError, ImportError) as error:
        raise RecipeRefusal('ASSET_SNAPSHOT_DRIFT') from error
    recipe = selected['recipe']
    require(selected['source'] == 'snapshot' and selected['assetSnapshotDigest'] == snapshot
            and selected['sha256'] == recipe_sha, 'ASSET_SNAPSHOT_DRIFT')
    require(recipe['engine'] == family['engine'], 'CAPABILITY_NOT_APPROVED')
    algorithm = recipe['algorithm']
    operation = family['operations'].get(algorithm)
    require(operation is not None, 'CAPABILITY_NOT_APPROVED')
    limits = operation['parameters']
    require(all(name in limits and constrained(spec, limits[name]) for name, spec in recipe['parameters'].items()),
            'INVALID_PARAMETERS')
    try:
        return algorithm, registry.validate_recipe_parameters(recipe, supplied)
    except registry.AssetRegistryError as error:
        raise RecipeRefusal('INVALID_PARAMETERS') from error


def select(job, fallback, defaults, staged=Path('/input')):
    """Resolve a staged recipe before constructing any engine arguments."""
    definition = (staged / 'recipes.json').read_bytes()
    builtin = sha256(definition).hexdigest()
    selection = job['selection']
    snapshot = job['assetSnapshotDigest']
    recipe_sha = job['recipeSha256']
    require(job['fallback'] == fallback and job['builtinDigest'] == builtin
            and isinstance(snapshot, str) and re.fullmatch(r'[a-f0-9]{64}', snapshot)
            and snapshot == selection.get('assetSnapshotDigest', builtin), 'ASSET_SNAPSHOT_DRIFT')
    supplied = selection.get('params', {})
    require(isinstance(supplied, dict) and selection.keys() <= {'recipe', 'recipePack', 'assetSnapshotDigest', 'params'},
            'INVALID_PARAMETERS')
    family = json.loads(definition)
    if 'recipePack' in selection:
        require('assetSnapshotDigest' in selection, 'ASSET_SNAPSHOT_DRIFT')
        algorithm, supplied = pinned_recipe(staged, selection['recipePack'], selection.get('recipe'),
                                            snapshot, recipe_sha, supplied, family)
    else:
        require(snapshot == builtin == recipe_sha, 'ASSET_SNAPSHOT_DRIFT')
        algorithm = selection.get('recipe', fallback)
    operation = family['operations'].get(algorithm) if isinstance(algorithm, str) else None
    require(operation is not None, 'CAPABILITY_NOT_APPROVED')
    limits = operation['parameters']
    require(supplied.keys() <= limits.keys(), 'INVALID_PARAMETERS')
    values = {}
    for name, spec in limits.items():
        if name in supplied:
            value = supplied[name]
        elif algorithm == fallback and name in defaults:
            value = defaults[name]
        elif 'default' in spec:
            value = spec['default']
        else:
            require(not spec.get('required'), 'INVALID_PARAMETERS')
            continue
        require(bounded(spec, value), 'INVALID_PARAMETERS')
        values[name] = int(value) if spec['type'] == 'integer' else value
    require(job['algorithm'] == algorithm and job['values'] == values
            and all(bounded(limits[name], value) for name, value in job['values'].items()), 'ASSET_SNAPSHOT_DRIFT')
    return algorithm, operation, values


def arguments(operation, values):
    """Expand only placeholders in the shipped argv template."""
    preset = operation.get('preset')
    if preset == 'clamp-negative':
        values = {**values, 'preset': 'im1b1 < 0 ? 0 : im1b1'}
    elif preset == 'scale':
        values = {**values, 'preset': 'im1b1 * ' + str(values['scale'])}
    return [arg.format_map(values) for arg in operation['argv']]

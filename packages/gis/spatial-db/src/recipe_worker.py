"""Resolve and verify the shipped template contract and pinned Recipe before querying."""
from hashlib import sha256
from importlib.util import module_from_spec, spec_from_file_location
import json
from pathlib import Path
import re
from tempfile import TemporaryDirectory

FIELDS = {'recipe', 'recipePack', 'assetSnapshotDigest', 'params'}


class RecipeRefusal(Exception):
    """Stable diagnostic without recipe data."""


def require(condition, code):
    if not condition:
        raise RecipeRefusal(code)


def matches(pattern, value):
    return type(value) is str and re.fullmatch(pattern, value) is not None


def pinned_recipe(staged, app, pack, recipe, digest, recipe_sha):
    """Reconstruct a private snapshot from the exact files staged by the Host."""
    try:
        spec = spec_from_file_location('asset_snapshot_resolver', app / 'resolver.py')
        registry = module_from_spec(spec)
        spec.loader.exec_module(registry)
        with TemporaryDirectory(prefix='sql-recipe-') as scratch:
            directory = Path(scratch) / 'snapshots' / digest
            assets = directory / 'assets' / pack
            assets.mkdir(parents=True)
            index = (staged / 'snapshot.json').read_bytes()
            (directory / 'snapshot.json').write_bytes(index)
            (assets / (recipe + '.json')).write_bytes((staged / 'recipe.json').read_bytes())
            selected = registry.AssetSnapshotResolver(scratch, digest).resolve_recipe(recipe)
    except (OSError, ValueError, RuntimeError, TypeError, ImportError) as error:
        raise RecipeRefusal('ASSET_SNAPSHOT_DRIFT') from error
    require(selected['source'] == 'snapshot' and selected['assetSnapshotDigest'] == digest
            and selected['sha256'] == recipe_sha, 'ASSET_SNAPSHOT_DRIFT')
    pack_index = next(item for item in json.loads(index)['activePacks'] if item['packId'] == pack)
    require(all(matches(r'[a-z0-9][a-z0-9_-]{0,63}[.]json', file['path']) for file in pack_index['files']),
            'INVALID_PARAMETERS')
    return registry, selected['recipe']


def select(selection, job, staged=Path('/input'), app=Path(__file__).parent):
    """Return the independently validated template ID and its numeric bindings."""
    require(type(selection) is dict and selection.keys() <= FIELDS, 'INVALID_PARAMETERS')
    recipe = selection.get('recipe')
    require(matches(r'[a-z0-9][a-z0-9_-]{0,63}', recipe), 'CAPABILITY_NOT_APPROVED')
    values = selection.get('params', {})
    require(type(values) is dict, 'INVALID_PARAMETERS')
    definition = (app / 'recipes.json').read_bytes()
    builtin = sha256(definition).hexdigest()
    require(type(job) is dict and job.keys() == {'recipeAlgorithm', 'builtinDigest', 'assetSnapshotDigest', 'recipeSha256', 'values'}
            and job['builtinDigest'] == builtin, 'ASSET_SNAPSHOT_DRIFT')
    family = json.loads(definition)
    digest = job['assetSnapshotDigest']
    recipe_sha = job['recipeSha256']
    require(matches(r'[a-f0-9]{64}', digest) and matches(r'[a-f0-9]{64}', recipe_sha)
            and digest == selection.get('assetSnapshotDigest', builtin), 'ASSET_SNAPSHOT_DRIFT')
    algorithm = recipe
    manifest = None
    if 'recipePack' in selection:
        pack = selection['recipePack']
        require(matches(r'[a-z0-9][a-z0-9_-]{0,63}', pack), 'INVALID_PARAMETERS')
        require('assetSnapshotDigest' in selection, 'ASSET_SNAPSHOT_DRIFT')
        registry, manifest = pinned_recipe(staged, app, pack, recipe, digest, recipe_sha)
        require(manifest['engine'] == family['engine'], 'CAPABILITY_NOT_APPROVED')
        algorithm = manifest['algorithm']
    else:
        require(digest == builtin == recipe_sha, 'ASSET_SNAPSHOT_DRIFT')
    allowed = family['operations'].get(algorithm)
    require(allowed is not None, 'CAPABILITY_NOT_APPROVED')
    if manifest is not None:
        specs = manifest['parameters']
        require(specs.keys() == allowed.keys() and all(
            spec['type'] == 'number' and spec['min'] >= allowed[name][0] and spec['max'] <= allowed[name][1]
            for name, spec in specs.items()), 'INVALID_PARAMETERS')
        try:
            values = registry.validate_recipe_parameters(manifest, values)
        except registry.AssetRegistryError as error:
            raise RecipeRefusal('INVALID_PARAMETERS') from error
    require(valid_values(values, allowed), 'INVALID_PARAMETERS')
    if 'west' in allowed:
        require(values['west'] < values['east'] and values['south'] < values['north'], 'INVALID_PARAMETERS')
    require(job['recipeAlgorithm'] == algorithm and valid_values(job['values'], allowed)
            and job['values'] == values, 'ASSET_SNAPSHOT_DRIFT')
    return algorithm, values


def valid_values(values, allowed):
    return type(values) is dict and values.keys() == allowed.keys() and all(
        type(values[name]) in (int, float) and low <= values[name] <= high for name, (low, high) in allowed.items())

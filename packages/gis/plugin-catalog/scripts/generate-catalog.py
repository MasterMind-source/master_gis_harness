"""Generate the GIS catalog from the selected registry and static tool declarations."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def registrations(matrix, release_hosts):
    owners = {}
    for row in json.loads(matrix.read_text()):
        record = row.get('registration') or {}
        if record.get('status') == 'PASS':
            names = set(record.get('tools') or [])
            names.update(tool['name'] for tool in record.get('schemas') or [])
            if isinstance(record.get('tool'), str):
                names.add(record['tool'])
            owners[row['id']] = names
    for path in release_hosts:
        host = json.loads(path.read_text())
        if host.get('status') != 'PASS':
            raise ValueError(f'release host did not pass: {path.name}')
        for name, evidence in host['plugins'].items():
            tool = evidence.get('registration')
            if isinstance(tool, str):
                owners[f'gis-{name}'] = {tool}
    return owners


INTERNAL = ['map-layout', 'map-styling', 'raster-runtime']
ALIASES = {'spatial-join': 'gis-vector-spatial-join'}
PACKAGE = Path(__file__).resolve().parents[1]


def selected(path):
    if path.name != 'plugin-registry.current':
        return path
    version = path.read_text().strip()
    if not re.fullmatch(r'v[23]-[a-f0-9]{64}', version):
        raise ValueError('invalid registry pointer')
    registry = path.parent / 'registries' / version / 'registry.json'
    if digest(registry) != version[3:] or json.loads(registry.read_text())['generation'] != int(version[1]):
        raise ValueError('registry digest or generation mismatch')
    return registry


def generate(registry_file, worktree, matrix=None, release_hosts=()):
    registry_file = selected(registry_file)
    registry = json.loads(registry_file.read_text())
    design = registry['canonicalPlugins']
    all_ids = {row['id'] for row in design}
    if not all_ids or registry['counts']['canonicalPlugins'] != len(design) or len(design) != len(all_ids):
        raise ValueError('canonical ID count or uniqueness mismatch')
    static = json.loads(subprocess.check_output(['node', PACKAGE/'scripts/static-tools.mjs', worktree]))
    packages, observed = {}, {}
    manifests = {}
    for manifest in sorted((worktree/'packages/gis').glob('*/package.json')):
        directory = manifest.parent.name
        manifests[directory] = digest(manifest)
        if directory in INTERNAL:
            continue
        name = json.loads(manifest.read_text())['name']
        plugin = ALIASES.get(directory, 'gis-' + directory)
        if plugin in packages or name != '@deepseek-ai/dsh-' + plugin:
            raise ValueError(f'duplicate or mismatched canonical package: {manifest}')
        packages[plugin] = name
        observed[plugin] = static[directory]
    if packages.keys() != all_ids or not set(INTERNAL) <= static.keys():
        raise ValueError(f'manifest/registry mismatch: {all_ids ^ packages.keys()}')
    if matrix:
        for plugin, names in registrations(matrix, release_hosts).items():
            if plugin not in observed or not names.issubset(observed[plugin]):
                raise ValueError(f'host evidence disagrees with static declarations: {plugin}')
    seen = set()
    entries = []
    for row in sorted(design, key=lambda item: item['id']):
        plugin = row['id']
        tools = observed[plugin]
        if len(set(tools)) != len(tools) or seen.intersection(tools):
            raise ValueError(f'duplicate tool owner: {plugin}')
        seen.update(tools)
        subtype = row['subtype']
        entries.append(dict(id=plugin, name=row['name'], category=row['category'],
                            primaryClass=subtype.split('-')[0], professionalSubclass=subtype if subtype in ('III-A','III-B') else None,
                            designStatus=row['designStatus'], packageName=packages[plugin], tools=tools))
    if not seen:
        raise ValueError('empty static tool inventory')
    static_digest = hashlib.sha256(json.dumps(observed, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    return dict(schema=1, registryGeneration=registry['generation'], registrySha256=digest(registry_file),
                packageBaseline=hashlib.sha256(json.dumps(manifests, sort_keys=True).encode()).hexdigest(),
                toolSource='static', registrationSha256=[static_digest], entries=entries)


def literal(value):
    if isinstance(value, list):
        return '[' + ', '.join(map(literal, value)) + ']'
    if isinstance(value, dict):
        return '{ ' + ', '.join((key if key.isidentifier() else literal(key)) + ': ' + literal(item)
                                for key, item in value.items()) + ' }'
    if isinstance(value, str):
        return "'" + json.dumps(value, ensure_ascii=False)[1:-1].replace("'", "\\'").replace('\\"', '"') + "'"
    return json.dumps(value)


def render(catalog):
    prefix = {key: value for key, value in catalog.items() if key != 'entries'}
    lines = [literal(row) for row in catalog['entries']]
    return ('/** Generated from the selected registry, GIS manifests and static defineTool declarations. */\n'
            f'export const internalLibraries = {literal(INTERNAL)}\n'
            f'export const directoryAliases = {literal(ALIASES)}\n'
            '/** Static declarations by canonical owner. Runtime admission is evaluated separately. */\n'
            'export default {\n' +
            ''.join(f'  {key}: {literal(value)},\n' for key, value in prefix.items()) +
            '  entries: [\n    ' + ',\n    '.join(lines) + ',\n  ],\n}\n')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('registry', type=Path, nargs='?', default=PACKAGE.parents[3]/'.pi/coord/plugin-registry.current')
    parser.add_argument('worktree', type=Path, nargs='?', default=PACKAGE.parents[2])
    parser.add_argument('registration_matrix', type=Path, nargs='?')
    parser.add_argument('release_hosts', nargs='*', type=Path)
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    catalog = generate(args.registry, args.worktree, args.registration_matrix, args.release_hosts)
    target = PACKAGE/'src/catalog.generated.ts'
    if args.check:
        if target.read_text() != render(catalog):
            raise SystemExit('stale GIS catalog')
    else:
        target.write_text(render(catalog))
    print(json.dumps(dict(status='PASS', generation=catalog['registryGeneration'],
                          canonical=len(catalog['entries']), tools=sum(len(row['tools']) for row in catalog['entries']),
                          registrySha256=catalog['registrySha256'])))

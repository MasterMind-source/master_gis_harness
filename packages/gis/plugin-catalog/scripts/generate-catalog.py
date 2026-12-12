"""Project approved design and host registration evidence into the shipped catalog."""
import argparse
import hashlib
import json
from pathlib import Path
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


def generate(registry_file, worktree, matrix, release_hosts):
    registry = json.loads(registry_file.read_text())
    design = registry['canonicalPlugins']
    all_ids = {row['id'] for row in design}
    if registry['counts']['canonicalPlugins'] != len(design) or len(design) != len(all_ids):
        raise ValueError('canonical ID count or uniqueness mismatch')
    packages = {}
    for manifest in sorted((worktree/'packages/gis').glob('*/package.json')):
        name = json.loads(manifest.read_text())['name']
        plugin = name.removeprefix('@deepseek-ai/dsh-')
        if plugin == 'gis-spatial-join':
            plugin = 'gis-vector-spatial-join'
        if plugin in all_ids:
            if plugin in packages:
                raise ValueError(f'duplicate canonical package mapping: {plugin}')
            packages[plugin] = name
    observed = registrations(matrix, release_hosts)
    if not observed.keys() <= all_ids:
        raise ValueError(f'unknown registration owners: {observed.keys() - all_ids}')
    seen = set()
    entries = []
    for row in sorted(design, key=lambda item: item['id']):
        plugin = row['id']
        tools = sorted(observed.get(plugin, ()))
        if seen.intersection(tools) or (tools and plugin not in packages):
            raise ValueError(f'unresolved or duplicate tool owner: {plugin}')
        seen.update(tools)
        subtype = row['subtype']
        entries.append(dict(id=plugin, name=row['name'], category=row['category'],
                            primaryClass=subtype.split('-')[0], professionalSubclass=subtype if subtype in ('III-A','III-B') else None,
                            designStatus=row['designStatus'], packageName=packages.get(plugin), tools=tools))
    return dict(schema=1, registryGeneration=registry['generation'], registrySha256=digest(registry_file),
                packageBaseline=subprocess.check_output(['git', '-C', str(worktree), 'rev-parse', 'HEAD'], text=True).strip(),
                registrationSha256=[digest(path) for path in (matrix, *release_hosts)], entries=entries)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('registry', type=Path)
    parser.add_argument('worktree', type=Path)
    parser.add_argument('registration_matrix', type=Path)
    parser.add_argument('release_hosts', nargs='+', type=Path)
    args = parser.parse_args()
    catalog = generate(args.registry, args.worktree, args.registration_matrix, args.release_hosts)
    prefix = {key: value for key, value in catalog.items() if key != 'entries'}
    lines = [json.dumps(row, ensure_ascii=False, separators=(',',':')) for row in catalog['entries']]
    target = Path(__file__).resolve().parents[1]/'src/catalog.generated.ts'
    target.write_text('/** D14 designs and observed GIS tool registrations for this release. */\n'
                      'export default {\n' +
                      ''.join(f'  {key}: {json.dumps(value)},\n' for key, value in prefix.items()) +
                      '  entries: [\n    ' + ',\n    '.join(lines) + ',\n  ],\n}\n')

"""Generate the GIS catalog and audited capabilities from pinned designs and static tools."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess

from capabilities import audit, audit_extensions
from workflow_contracts import SNAPSHOT_TOOLS, package_workflows, workflow_contracts


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def read_design(path):
    def unique_fields(pairs):
        fields = dict(pairs)
        if len(fields) != len(pairs):
            raise ValueError(f'duplicate design field: {path.name}')
        return fields

    return json.loads(path.read_text(), object_pairs_hook=unique_fields)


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
SOURCE_COUNTS = {
    'core': dict(entries=30, packages=28, tools=53, workflowContracts=43),
    'lib': dict(entries=88, packages=86, tools=104, workflowContracts=67),
    'cloud': dict(entries=2, packages=2, tools=1, workflowContracts=0),
}
PLACEMENT_FLAGS = ('requiresSeparateAuthorization', 'requiresIsolatedMount')


def active_extensions(path, worktree, baseline_ids):
    active, seen, skill_ids = {}, set(baseline_ids), set()
    for slot in read_design(path)['extensions']:
        plugin, stage, status, directory = (slot[key] for key in ('id', 'stage', 'status', 'packagePath'))
        if plugin in seen:
            raise ValueError(f'duplicate canonical ID: {plugin}')
        if (not re.fullmatch(r'gis-[a-z0-9]+(?:-[a-z0-9]+)*', plugin)
                or type(stage) is not int or stage < 1 or status not in ('reserved', 'active')
                or not re.fullmatch(r'packages/gis/[a-z0-9]+(?:-[a-z0-9]+)*', directory)):
            raise ValueError(f'invalid V8 slot: {plugin}')
        seen.add(plugin)
        if status == 'reserved':
            if set(slot) != {'id', 'stage', 'status', 'packagePath'}:
                raise ValueError(f'reserved slot carries registration metadata: {plugin}')
            continue
        if (not all(isinstance(slot.get(key), str) and slot[key].strip() for key in ('name', 'category'))
                or slot.get('subtype') not in ('I', 'II', 'III-A', 'III-B')
                or slot.get('designStatus') not in ('DESIGNED', 'REVIEWED')):
            raise ValueError(f'incomplete active design: {plugin}')
        skills = slot.get('skills', [])
        if not isinstance(skills, list):
            raise ValueError(f'invalid extension skills: {plugin}')
        for skill in skills:
            if (not isinstance(skill, str) or not re.fullmatch(r'[a-z0-9]+(?:-[a-z0-9]+)*', skill)
                    or skill in skill_ids or not (worktree/'skills'/skill/'SKILL.md').is_file()):
                raise ValueError(f'duplicate or missing extension skill: {plugin}/{skill}')
            skill_ids.add(skill)
        active[plugin] = slot
    return active


def extension_module(slot, package, primary):
    entrypoint = slot.get('entrypoint', '.')
    if entrypoint == '.' and slot['id'] != primary or (
        entrypoint != '.' and not re.fullmatch(r'\./[a-z0-9]+(?:-[a-z0-9]+)*', entrypoint)
    ):
        raise ValueError(f'invalid extension entrypoint: {slot["id"]}')
    target = package.get('exports', {}).get(entrypoint)
    if isinstance(target, dict):
        target = target.get('default', target.get('import'))
    if not isinstance(target, str) or not re.fullmatch(r'\./lib/(?:[a-zA-Z0-9_-]+/)*[a-zA-Z0-9_-]+\.m?js', target):
        raise ValueError(f'missing built extension export: {slot["id"]}/{entrypoint}')
    return dict(specifier=package['name'] + entrypoint[1:], file=slot['packagePath'] + target[1:])


def validate_sources(design):
    counts = dict.fromkeys(SOURCE_COUNTS, 0)
    for row in design:
        source = row.get('source')
        if not isinstance(source, str) or source not in counts:
            raise ValueError(f'missing or invalid catalog source: {row["id"]}')
        if any(flag in row and row[flag] is not True for flag in PLACEMENT_FLAGS):
            raise ValueError(f'invalid catalog placement flag: {row["id"]}')
        if (source == 'cloud' and 'requiresSeparateAuthorization' in row
                or source != 'lib' and 'requiresIsolatedMount' in row):
            raise ValueError(f'catalog placement flag disagrees with source: {row["id"]}')
        counts[source] += 1
    for source, expected in SOURCE_COUNTS.items():
        if counts[source] != expected['entries']:
            raise ValueError(f'{source} catalog entry count: expected {expected["entries"]}, got {counts[source]}')


def summarize_sources(entries, modules, workflows, capabilities):
    summary = {source: dict(entries=0, packages=0, tools=0, workflowContracts=0) for source in SOURCE_COUNTS}
    package_placements, module_owners, tool_owners = {}, {}, {}
    for row in entries:
        owner, source, package = (row[key] for key in ('id', 'source', 'packageName'))
        counts = summary[source]
        counts['entries'] += 1
        if package not in package_placements:
            counts['packages'] += 1
        authorization = row.get('requiresSeparateAuthorization', False)
        package_source, package_authorization = package_placements.setdefault(package, (source, authorization))
        if package_source != source:
            raise ValueError(f'GIS package spans catalog sources: {package}')
        if package_authorization != authorization:
            raise ValueError(f'inconsistent developer authorization for GIS package: {package}')
        specifier = modules[owner]['specifier'] if owner in modules else package
        if specifier in module_owners:
            raise ValueError(f'duplicate module owner: {specifier} ({module_owners[specifier]}, {owner})')
        module_owners[specifier] = owner
        for tool in row['tools']:
            if tool in tool_owners or capabilities.get(tool, {}).get('id') != owner:
                raise ValueError(f'duplicate or mismatched tool owner: {owner}/{tool}')
            tool_owners[tool] = owner
            counts['tools'] += 1
            counts['workflowContracts'] += tool in workflows
    if missing := workflows.keys() - tool_owners.keys():
        raise ValueError(f'workflow contracts lack a canonical tool owner: {sorted(missing)}')
    for source, expected in SOURCE_COUNTS.items():
        if summary[source] != expected:
            raise ValueError(f'{source} catalog counts: expected {expected}, got {summary[source]}')
    return summary


def generate(registry_file, worktree, matrix=None, release_hosts=()):
    registry = read_design(registry_file)
    if registry.keys() != {'generation', 'canonicalPlugins'}:
        raise ValueError('invalid canonical baseline fields')
    baseline = registry['canonicalPlugins']
    baseline_ids = {row['id'] for row in baseline}
    if len(baseline) != len(baseline_ids):
        raise ValueError('duplicate canonical ID in baseline')
    active = active_extensions(registry_file.with_name('v8-extensions.json'), worktree, baseline_ids)
    design = [*baseline, *active.values()]
    validate_sources(design)
    all_ids = baseline_ids | active.keys()
    cartography = json.loads((worktree/'packages/gis/agent-planning/src/workflow-cartography.json').read_text())
    if not cartography.keys() <= all_ids:
        raise ValueError('unknown cartography workflow owner')
    by_path = {}
    for slot in active.values():
        by_path.setdefault(slot['packagePath'], {})[slot['id']] = slot
    metadata = json.loads(subprocess.check_output(['node', PACKAGE/'scripts/static-tools.mjs', worktree]))
    static = {directory: row['tools'] for directory, row in metadata.items()}
    packages, observed, modules = {}, {}, {}
    manifests, capabilities, workflows, resources, services, workflow_versions = {}, {}, {}, {}, {}, {}
    internal = set(INTERNAL)
    for manifest in sorted((worktree/'packages/gis').glob('*/package.json')):
        directory = manifest.parent.name
        package = json.loads(manifest.read_text())
        plugin = ALIASES.get(directory, 'gis-' + directory)
        slots = by_path.get(manifest.parent.relative_to(worktree).as_posix(), {})
        primary = plugin if plugin in baseline_ids or plugin in slots else None
        # Unregistered runtime libraries without tools cannot contribute grants.
        if primary is None and directory not in INTERNAL and not slots and not static[directory] and not (
            {'dshGis', 'dshGisExtensions'} & package.keys()
        ):
            continue
        manifests[directory] = digest(manifest)
        if (primary is not None or slots) and package['name'] != '@deepseek-ai/dsh-' + plugin:
            raise ValueError(f'mismatched GIS package name: {manifest}')
        if tool := SNAPSHOT_TOOLS.get(plugin):
            data = package['dshGis']
            caps = [*data['capabilities'], {'tool': tool}]
            package['dshGis'] = data | {'capabilities': sorted(caps, key=lambda cap: cap['tool'])}
        tool_groups = None
        if slots or 'dshGisExtensions' in package:
            tool_groups = audit_extensions(package, static[directory], capabilities, slots.keys(), primary)
            observed.update(tool_groups)
            for owner, slot in slots.items():
                modules[owner] = extension_module(slot, package, primary)
        else:
            audit(package, static[directory], capabilities)
            observed[plugin] = static[directory]
        declarations, budgets, service = package_workflows(
            package, metadata[directory], static[directory], plugin, tool_groups, reviewed=cartography)
        workflows.update(declarations)
        workflow_versions.update(dict.fromkeys(declarations, package['version']))
        resources.update(budgets)
        if service:
            services[plugin] = service
        if directory in INTERNAL:
            if primary is None:
                observed.pop(plugin, None)
                if not slots:
                    continue
            else:
                internal.remove(directory)
        for owner in slots.keys() | ({plugin} if primary or not slots else set()):
            if owner in packages:
                raise ValueError(f'duplicate canonical owner: {owner}')
            packages[owner] = package['name']
    # The MCP connector owns a native import tool outside the GIS plugin inventory.
    connector = json.loads((worktree/'packages/mcp/mcp-qgis-desktop/package.json').read_text())
    imports = static['mcp-qgis-desktop']
    if connector['name'] != '@deepseek-ai/dsh-mcp-qgis-desktop' or imports != ['gis.artifact.ingest'] or (
        connector['dshGis']['permissions'] != {'preview': imports}
    ):
        raise ValueError('invalid QGIS ingestion owner or grants')
    audit(connector, imports, capabilities)
    if packages.keys() != all_ids or not set(INTERNAL) <= static.keys():
        raise ValueError(f'manifest/registry mismatch: {all_ids ^ packages.keys()}')
    if len({module['file'] for module in modules.values()}) != len(modules):
        raise ValueError('duplicate V8 module export file')
    if matrix:
        for plugin, names in registrations(matrix, release_hosts).items():
            if plugin not in observed or not names.issubset(observed[plugin]):
                raise ValueError(f'host evidence disagrees with static declarations: {plugin}')
    entries = []
    for row in sorted(design, key=lambda item: item['id']):
        plugin = row['id']
        subtype = row['subtype']
        entries.append(dict(id=plugin, name=row['name'], category=row['category'],
                            primaryClass=subtype.split('-')[0], professionalSubclass=subtype if subtype in ('III-A','III-B') else None,
                            designStatus=row['designStatus'], source=row['source'], packageName=packages[plugin],
                            tools=observed[plugin], **{flag: row[flag] for flag in PLACEMENT_FLAGS if flag in row}))
    remote = [row['id'] for row in entries if row['source'] == 'cloud']
    workflows = workflow_contracts(capabilities, workflows)
    summary = summarize_sources(entries, modules, workflows, capabilities)
    static_digest = hashlib.sha256(json.dumps(observed, sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    catalog = dict(schema=1, registryGeneration=registry['generation'], registrySha256=digest(registry_file),
                   packageBaseline=hashlib.sha256(json.dumps(manifests, sort_keys=True).encode()).hexdigest(),
                   toolSource='static', registrationSha256=[static_digest], entries=entries)
    return (catalog, capabilities, sorted(internal), remote, dict(sorted(modules.items())),
            workflows, dict(sorted(resources.items())), dict(sorted(services.items())),
            dict(sorted(workflow_versions.items())), summary)


def literal(value):
    if isinstance(value, list):
        return '[' + ', '.join(map(literal, value)) + ']'
    if isinstance(value, dict):
        return '{ ' + ', '.join((key if key.isidentifier() else literal(key)) + ': ' + literal(item)
                                for key, item in value.items()) + ' }'
    if isinstance(value, str):
        return "'" + json.dumps(value, ensure_ascii=False)[1:-1].replace("'", "\\'").replace('\\"', '"') + "'"
    return json.dumps(value)


def wrapped_literal(value, prefix, suffix=''):
    inline = prefix + literal(value) + suffix
    if len(inline) <= 140 or not isinstance(value, (dict, list)):
        return inline + '\n'
    indent = prefix[:len(prefix) - len(prefix.lstrip())]
    child = indent + '  '
    if isinstance(value, list):
        return (prefix + '[\n' + ''.join(wrapped_literal(item, child, ',') for item in value)
                + indent + ']' + suffix + '\n')
    fields = ((key if key.isidentifier() else literal(key), item) for key, item in value.items())
    return (prefix + '{\n' + ''.join(wrapped_literal(item, f'{child}{key}: ', ',') for key, item in fields)
            + indent + '}' + suffix + '\n')


def render(catalog, internal, remote, modules, summary):
    prefix = {key: value for key, value in catalog.items() if key != 'entries'}
    return ('/** Generated from pinned GIS designs, manifests and static Cordis tool declarations. */\n'
            f'export const internalLibraries = {literal(internal)}\n'
            f'export const directoryAliases = {literal(ALIASES)}\n'
            f'export const deferredRemote = {literal(remote)}\n' +
            '/** Audited counts of canonical entries, distinct packages, tools and tool workflow contracts by source. */\n' +
            wrapped_literal(summary, 'export const catalogSourceSummary = ', ' as const') +
            wrapped_literal(modules, 'export const extensionModules = ') +
            '/** Static declarations by canonical owner. Runtime admission is evaluated separately. */\n'
            'export default {\n' +
            ''.join(f'  {key}: {literal(value)},\n' for key, value in prefix.items()) +
            wrapped_literal(catalog['entries'], '  entries: ', ',') + '} as const\n')


def render_workflows(rows):
    return ('/** Generated from reviewed workflow contracts and audited static GIS tool names. */\n'
            "import type { WorkflowToolContract } from './workflow-contracts.ts'\n\n"
            '/** Reviewed port, execution and approval policies keyed by tool name. */\n'
            'export default {\n' +
            ''.join(wrapped_literal(row, f'  {literal(tool)}: ', ',') for tool, row in sorted(rows.items())) +
            '} satisfies Record<string, WorkflowToolContract>\n')


def render_governance(resources, services, versions):
    output = '/** Generated non-training resource budgets and Host service contracts. */\n'
    for name, rows in [('resourceBudgets', resources), ('serviceWorkflowContracts', services),
                       ('workflowProducerVersions', versions)]:
        output += f'export const {name} = {{\n'
        output += ''.join(wrapped_literal(value, f'  {literal(key)}: ', ',') for key, value in rows.items())
        output += '} as const\n'
    return output


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('registry', type=Path, nargs='?', default=PACKAGE/'catalog-baseline.json')
    parser.add_argument('worktree', type=Path, nargs='?', default=PACKAGE.parents[2])
    parser.add_argument('registration_matrix', type=Path, nargs='?')
    parser.add_argument('release_hosts', nargs='*', type=Path)
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    catalog, capabilities, internal, remote, modules, workflows, resources, services, versions, summary = generate(
        args.registry, args.worktree, args.registration_matrix, args.release_hosts)
    table = ('/** Generated from audited GIS capabilities by generate-catalog.py. */\n'
             'export default {\n'
             + ''.join(wrapped_literal(row, f'  {literal(tool)}: ', ',') for tool, row in sorted(capabilities.items()))
             + '} as const\n')
    for target, content in [
        (PACKAGE/'src/catalog.generated.ts', render(catalog, internal, remote, modules, summary)),
        (PACKAGE/'src/capabilities.generated.ts', table),
        (PACKAGE/'src/governance.generated.ts', render_governance(resources, services, versions)),
        (PACKAGE.parent/'agent-planning/src/workflow-contracts.generated.ts', render_workflows(workflows)),
    ]:
        if args.check:
            if not target.exists() or target.read_text() != content:
                raise SystemExit(f'stale GIS {target.name}')
        else:
            target.write_text(content)
    print(json.dumps(dict(status='PASS', generation=catalog['registryGeneration'],
                          canonical=len(catalog['entries']), local=len(catalog['entries']) - len(remote),
                          tools=sum(len(row['tools']) for row in catalog['entries']),
                          workflowContracts=len(workflows),
                          sources=summary,
                          registrySha256=catalog['registrySha256'])))

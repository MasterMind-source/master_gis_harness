"""Bind reviewed workflow declarations to their static GIS tool owners."""


def state(data_type, effects):
    output = dict(name='result', dataType=data_type, crsPolicy='not_spatial', unitPolicy='unitless')
    return dict(contractVersion='1', inputs=[], outputs=[output], sideEffects=effects,
                authScope='session_tool', resourceClass='standard', idempotent=effects == 'read_only')


WORKFLOWS = {
    'gis-asset-registry': {
        'gis.asset.activate': state('asset-activation', 'workspace_write'),
        'gis.asset.install': state('asset-installation', 'workspace_write'),
        'gis.asset.list': state('asset-inventory', 'read_only'),
        'gis.asset.rollback': state('asset-activation', 'workspace_write'),
        'gis.asset.uninstall': state('asset-removal', 'workspace_write'),
    },
    'gis-hardware-advisor': {
        'gis_hardware_advise': state('hardware-advice', 'read_only'),
    },
}

# Stable dispatch tools use these base ports. Signed snapshots supply per-extension semantics.
SNAPSHOT_TOOLS = {
    'gis-io-convert': 'gis_format_decode',
    'gis-plugin-activation': 'gis_extension_run_operator',
}


def snapshot_workflow(name):
    """Declare the wrapper ports shared by all snapshots of one tool."""
    def port(name, data_type, **options):
        return dict(name=name, dataType=data_type, crsPolicy='not_spatial', unitPolicy='unitless', **options)

    inputs = [port('input_path', 'workspace-file', required=True)] if name == 'gis_format_decode' else [
        port('input', 'workspace-file', unavailableWithParam='inputs'), port('inputs', 'json'),
    ]
    outputs = [
        port('result', 'json'), port('value', 'json'), port('files', 'workspace-file[]'),
        port('artifact_ref', 'workspace-file'), port('receipt_ref', 'receipt-ref'),
    ]
    return state('json', 'workspace_write') | dict(
        toolName=name, contractVersion='0.2.0', authScope='workspace', inputs=inputs, outputs=outputs)


def workflow_contracts(capabilities, declared):
    """Fill gaps with reviewed Stage 1 declarations and retain exact tool ownership."""
    rows = {}
    for owner, tools in WORKFLOWS.items():
        for tool, row in tools.items():
            if capabilities.get(tool, {}).get('id') != owner:
                raise ValueError(f'workflow contract owner mismatch: {owner}/{tool}')
            if tool in declared:
                continue
            rows[tool] = dict(toolName=tool, **row)
    return {**rows, **declared}


NON_TRAINING = {'raster_heavy', 'vector_heavy', 'pointcloud_3d', 'photogrammetry', 'qgis_render', 'standard'}


def package_workflows(package, static, tools, owner, tool_groups=None, reviewed=None):
    """Bind declarations to complete canonical owners, keeping Host service metadata separate."""
    declared = package.get('workflowContract', {})
    if not isinstance(declared, dict):
        raise ValueError(f'invalid workflow declaration: {owner}')
    declared = dict(declared)
    groups = tool_groups if tool_groups is not None else {owner: tools}
    for tool_owner, names in groups.items():
        entries = (reviewed or {}).get(tool_owner, {})
        if not entries.keys() <= set(names) or declared.keys() & entries.keys():
            raise ValueError(f'reviewed workflow declarations disagree with static tools: {tool_owner}')
        declared.update(entries)
    if name := SNAPSHOT_TOOLS.get(owner):
        if name in declared:
            raise ValueError(f'duplicate snapshot workflow declaration: {owner}/{name}')
        declared[name] = snapshot_workflow(name)
    for declaration in static['contracts']:
        entries = {declaration['toolName']: declaration} if 'toolName' in declaration else declaration
        if declared.keys() & entries.keys():
            raise ValueError(f'duplicate workflow declarations: {owner}')
        declared.update(entries)
    if any(not isinstance(row, dict) or row.get('toolName') != name for name, row in declared.items()):
        raise ValueError(f'workflow declaration name mismatch: {owner}')
    service = declared.pop(owner, None) if not tools and package.get('dshGis', {}).get('kind') == 'service' else None
    expected = {name for names in groups.values() if declared.keys() & set(names) for name in names}
    if declared.keys() != expected:
        raise ValueError(f'workflow declarations disagree with static tools: {owner}: {declared.keys() ^ expected}')
    budgets = [package['resourceBudget']] if 'resourceBudget' in package else static['budgets']
    if 'resourceBudget' in package and static['budgets']:
        raise ValueError(f'duplicate resource budget: {owner}')
    by_class = {}
    for raw in budgets:
        if not isinstance(raw, dict) or raw.keys() - {
            'workload', 'cpuThreads', 'gdalCacheMiB', 'allowGpu', 'training', 'execution'
        }:
            raise ValueError(f'invalid resource budget: {owner}')
        budget = dict(execution='sandbox', allowGpu=False, training=False) | raw
        workload = budget.get('workload')
        if workload not in NON_TRAINING or budget['execution'] not in ('host', 'sandbox') or (
            budget['allowGpu'] is not False or budget['training'] is not False
        ) or any(type(budget[key]) is not int or budget[key] < 1
                 for key in ('cpuThreads', 'gdalCacheMiB') if key in budget) or 'cpuThreads' not in budget:
            raise ValueError(f'invalid non-training resource budget: {owner}')
        if workload in by_class and by_class[workload] != budget:
            raise ValueError(f'conflicting resource budgets: {owner}/{workload}')
        by_class[workload] = budget
    resources = {}
    for name, row in {**declared, **({owner: service} if service else {})}.items():
        workload = row['resourceClass']
        if by_class:
            if workload not in by_class:
                raise ValueError(f'missing resource budget: {owner}/{name}')
            resources[name] = by_class[workload]
    if not declared and not service and by_class:
        if tools or len(by_class) != 1:
            raise ValueError(f'resource budget without an explicit owner: {owner}')
        resources[owner] = next(iter(by_class.values()))
    return declared, resources, service

"""Reviewed workflow ports for the Stage 1 tools, keyed by canonical registration."""


def port(name, data_type, crs='any_declared', unit='any_declared', **fields):
    return dict(name=name, dataType=data_type, crsPolicy=crs, unitPolicy=unit, **fields)


def value(name, data_type, **fields):
    return port(name, data_type, 'not_spatial', 'unitless', **fields)


def same(name, data_type, source, **fields):
    return port(name, data_type, 'same_as_input', 'same_as_input', sameAsInput=source, **fields)


def metric(name, data_type, **fields):
    return port(name, data_type, 'projected', 'meter', **fields)


def contract(inputs, outputs, workload, *, effects='workspace_write', scope='workspace', whitelist=None):
    row = dict(contractVersion='1', inputs=inputs, outputs=outputs, sideEffects=effects,
               authScope=scope, resourceClass=workload, idempotent=effects == 'read_only')
    if whitelist is not None:
        row['safeAiParamWhitelist'] = whitelist
    return row


def raster(inputs, outputs):
    return contract(inputs, outputs, 'raster_heavy')


def vector(inputs, outputs, **fields):
    return contract(inputs, outputs, 'vector_heavy', **fields)


def state(data_type, effects, scope, inputs=()):
    return contract(list(inputs), [value('result', data_type)], 'standard', effects=effects, scope=scope)


overlay_crs = ['EPSG:4326', 'EPSG:32654']
overlay = vector([
    port('input', 'vector', required=True, crsChoices=overlay_crs),
    same('overlay', 'vector', 'input', required=True),
], [same('output', 'vector', 'input')])

WORKFLOWS = {
    'gis-raster-io': {
        'raster.inspect': contract([port('input', 'raster', required=True)], [value('result', 'raster-descriptor')],
                                   'standard', effects='read_only'),
    },
    'gis-raster-statistics': {
        'raster.band_statistics': raster(
            [metric('input', 'raster', required=True), same('mask', 'raster', 'input')],
            [value('output', 'raster-statistics')]),
        'raster.sample_points': raster(
            [port('raster', 'raster', required=True), port('table', 'point-table', 'geographic', 'degree',
                                                        required=True, crsFromParam='tableEpsg')],
            [value('output', 'point-samples')]),
        'raster.zonal_statistics': raster(
            [metric('raster', 'raster', required=True), same('zones', 'vector', 'raster', required=True)],
            [value('output', 'zonal-statistics')]),
    },
    'gis-raster-algebra': {
        'raster.algebra': raster(
            [port('inputs', 'raster-band[]', required=True), same('explicitMask', 'raster-mask', 'inputs')],
            [same('output', 'raster', 'inputs')]),
        'raster.mask_reclass': raster(
            [port('input', 'raster-band', required=True), same('mask', 'raster-mask', 'input', required=True)],
            [same('output', 'raster', 'input')]),
    },
    'gis-raster-grid': {
        'raster.clip_by_polygon': raster(
            [port('input', 'raster', required=True), same('polygon', 'vector', 'input', required=True)],
            [same('output', 'raster', 'input')]),
        'raster.prepare_pair': raster(
            [port('reference', 'raster', required=True), same('target', 'raster', 'reference', required=True)],
            [value('result', 'raster-pair-receipt')]),
        'raster.warp_to_grid': raster(
            [port('reference', 'raster', required=True), port('input', 'raster', required=True)],
            [same('output', 'raster', 'reference')]),
    },
    'gis-vector-geometry': {
        'vector.buffer': vector([metric('input', 'vector', required=True)], [same('output', 'vector', 'input')],
                                whitelist={'segments': {'enum': [8, 16, 24, 32, 48, 64]}}),
        'vector.geometry.measure': vector([metric('input', 'vector', required=True)], [same('output', 'vector', 'input')]),
        'vector.geometry.repair': vector([port('input', 'vector', required=True)], [same('output', 'vector', 'input')]),
        'vector.geometry.simplify': vector([metric('input', 'vector', required=True)], [same('output', 'vector', 'input')]),
    },
    'gis-vector-overlay': {f'vector.overlay.{operation}': overlay
                           for operation in ('difference', 'erase', 'intersection', 'union')},
    'gis-vector-spatial-join': {
        'spatial.relate': vector(
            [port('a', 'vector', required=True), same('b', 'vector', 'a', required=True)],
            [same('output', 'vector', 'a', unavailableWithParam='group_by'), value('result', 'relation-receipt')]),
    },
    'gis-coordinate': {
        'vector.reproject': vector(
            [port('input', 'vector', required=True, crsChoices=['EPSG:4326'])],
            [metric('output', 'vector', crsFromParam='targetCrs', crsChoices=['EPSG:32654', 'EPSG:26918'])]),
    },
    'gis-io-convert': {
        'gis_io_convert.batch': contract([value('items', 'conversion-item[]', required=True)],
                                         [value('result', 'conversion-receipt')], 'standard'),
    },
    'gis-asset-registry': {
        'gis.asset.activate': state('asset-activation', 'workspace_write', 'session_tool'),
        'gis.asset.install': state('asset-installation', 'workspace_write', 'session_tool'),
        'gis.asset.list': state('asset-inventory', 'read_only', 'session_tool'),
        'gis.asset.rollback': state('asset-activation', 'workspace_write', 'session_tool'),
        'gis.asset.uninstall': state('asset-removal', 'workspace_write', 'session_tool'),
    },
    'gis-hardware-advisor': {
        'gis_hardware_advise': state('hardware-advice', 'read_only', 'session_tool'),
    },
}


def workflow_contracts(capabilities):
    """Check each reviewed owner's full tool inventory against audited static registrations."""
    rows = {}
    for owner, tools in WORKFLOWS.items():
        actual = {name for name, row in capabilities.items() if row['id'] == owner}
        if actual != tools.keys():
            raise ValueError(f'workflow contracts disagree with static tools: {owner}: {actual ^ tools.keys()}')
        for tool, row in tools.items():
            rows[tool] = dict(toolName=tool, **row)
    return rows

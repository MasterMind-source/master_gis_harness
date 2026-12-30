"""Validate GIS manifest grants against static tool owners before generating Host policy."""

PROFILES = {
    'native': {'gpkg', None}, 'schema': {'gpkg', None}, 'versioned': {'gpkg', 'json'},
    'topology': {None}, 'algebra': {'tiff'}, 'style': {'json'}, 'map': {'png'}, 'layout': {'png'},
    'ingest': {'gpkg'}, 'transition': {'tiff'}, 'residual': {'json'}, 'closure': {'json'}, 'archive': {'zip'},
    'geoai': {'manifest'}, 'extent': {'tiff'}, 'flow': {'manifest'}, 'basin': {'manifest'},
    'asset-registry': {None}, 'hardware-advice': {None}, 'workflow-dag': {None},
}
ARTIFACT_RECEIPTS = {
    'three_d.analyze': ('gis-3d-analysis', 'native-v2', 'json', set()),
    'three_d.convert': ('gis-3d-conversion', 'native-v2', 'json', set()),
    'three_d.convert_surface': ('gis-3d-conversion', 'native-v2', 'glb', set()),
    'three_d.twin.project_state': ('gis-3d-digital-twin', 'native-v2', 'json', set()),
    'mesh.clean_triangles': ('gis-3d-modeling', 'native-v2', 'obj', set()),
    'three_d.scene.compose': ('gis-3d-scene', 'native-v2', 'json', set()),
    'three_d.tiles.validate': ('gis-3d-tiles', 'native-v2', 'json', set()),
    'three_d.web.prepare_viewer': ('gis-3d-web', 'native-v2', 'html', set()),
    'gnss.inspect_observation': ('gis-gnss-processing', 'native-v2', 'json', set()),
    'hydro.flood_scenario': ('gis-hydro-flood', 'native-v2', 'tiff', set()),
    'network.access': ('gis-network-access', 'native-v2', 'json', set()),
    'network.build': ('gis-network-build', 'native-v2', 'gpkg', set()),
    'network.route': ('gis-network-route', 'native-v2', 'json', set()),
    'photo.camera.inspect': ('gis-photo-camera', 'native-v2', None, set()),
    'photo.ortho_process': ('gis-photo-ortho', 'native-v2', 'tiff', set()),
    'photo.prepare_mvs': ('gis-photo-reconstruction', 'native-v2', 'directory', set()),
    'photo.match_features': ('gis-photo-solver', 'native-v2', 'csv', set()),
    'pointcloud.filter': ('gis-pointcloud-processing', 'native-v2', 'las', set()),
    'raster.detect_template': ('gis-rs-detection', 'native-v2', 'csv', set()),
    'raster.registration.evaluate': ('gis-rs-geometric', 'native-v2', 'json', set()),
    'raster.segment_regions': ('gis-rs-segmentation', 'native-v2', 'tiff', set()),
    'raster.texture.glcm_contrast': ('gis-rs-spatial-features', 'native-v2', 'tiff', set()),
    'raster.spectral_index': ('gis-rs-spectral', 'native-v2', 'tiff', set()),
    'raster.time_series.summarize': ('gis-rs-time-series', 'native-v2', 'tiff', set()),
    'spatial.interpolate': ('gis-stat-interpolation', 'native-v2', 'tiff', set()),
    'spatial.pattern.analyze': ('gis-stat-pattern', 'native-v2', 'json', set()),
    'spatial.weights.inspect': ('gis-stat-pattern', 'native-v2', 'json', set()),
    'survey.setout_points': ('gis-survey-engineering', 'native-v2', 'json', set()),
    'terrain.derive': ('gis-terrain-derivatives', 'native-v2', 'tiff', set()),
    'cube.aggregate_rasters': ('gis-time-cube', 'native-v2', 'netcdf', set()),
    'map.assets.resolve_symbols': ('gis-map-assets', 'map-symbols', 'json', {'svg'}),
    'map.statistics.chart': ('gis-map-statistics', 'map-chart', 'png', {'json', 'pdf', 'svg'}),
    'map.statistics.classify': ('gis-map-statistics', 'map-classification', 'json', {'tsv'}),
    'map.styling.export': ('gis-map-styling', 'cartography-style', 'sld', {'qml'}),
    'map.styling.inspect': ('gis-map-styling', 'cartography-style', None, set()),
    'map.layout.render': ('gis-map-layout', 'cartography-layout', 'png', {'qpt'}),
    'map.labeling.render': ('gis-map-labeling', 'cartography-labeling', 'png', {'qml'}),
    'map.atlas.export': ('gis-map-atlas', 'cartography-atlas', 'json', {'geopdf', 'geotiff', 'pdf', 'png', 'svg', 'tiff'}),
    'map.produce_cartography': ('gis-map-production', 'cartography-production', 'json',
                                {'geopdf', 'geotiff', 'pdf', 'png', 'qml', 'qpt', 'sld', 'svg', 'tiff'}),
    'map.compliance_check': ('gis-map-compliance', 'cartography-compliance', 'json', set()),
}
ARTIFACT_PROFILES = {profile for _, profile, _, _ in ARTIFACT_RECEIPTS.values()}
STATE_RECEIPTS = {
    'asset-registry': ('gis-asset-registry', {
        'gis.asset.activate', 'gis.asset.install', 'gis.asset.list', 'gis.asset.rollback', 'gis.asset.uninstall',
    }),
    'hardware-advice': ('gis-hardware-advisor', {'gis_hardware_advise'}),
    'workflow-dag': ('gis-workflow-dag', {
        'gis.workflow.approve', 'gis.workflow.control', 'gis.workflow.create', 'gis.workflow.import_v1',
        'gis.workflow.propose_revision', 'gis.workflow.run', 'gis.workflow.run_node',
        'gis.workflow.status', 'gis.workflow.validate',
    }),
}
V2 = {'geoai', 'extent', 'flow', 'basin', 'ingest', 'transition', 'residual', 'closure', 'archive', *STATE_RECEIPTS}
GEOAI_PLANNERS = {
    'gis-geoai-vision-guide': ['geoai.plan_hardware', 'geoai.scaffold_vision'],
    'gis-geoai-tabular-ml': ['geoai.scaffold_tabular'],
}
COMPOSITES = {
    'gis_io_convert.batch': ('ingest', {'gpkg', 'geojson'}),
    'map.produce': ('atlas', {'html'}),
    'raster.algebra': ('mcda', {'tiff'}),
    'hydro.watershed': ('inundation', {'tiff'}),
    'raster.change_detect': ('transition', {'tiff'}),
    'spatial.regression.fit': ('residual', {'json'}),
    'survey.adjust_network': ('closure', {'json'}),
}


def audit(package, tools, rows, *, extension=None):
    owner, data = extension if extension is not None else (
        package['name'].removeprefix('@deepseek-ai/dsh-'), package.get('dshGis')
    )
    if not isinstance(data, dict) or set(data) != {
        'id', 'kind', 'domain', 'capabilities', 'receiptVersion', 'artifactKinds', 'runtimeLayer', 'permissions'
    } or data['id'] != owner or data['kind'] not in ('library', 'provider', 'service', 'tool') or not (
        isinstance(data['domain'], str) and data['domain'].strip()
    ) or data['runtimeLayer'] not in ('remote', 'external', 'local', 'host'):
        raise ValueError(f'invalid GIS declaration: {owner}')
    caps, permissions = data['capabilities'], data['permissions']
    if not isinstance(caps, list) or [c['tool'] for c in caps] != tools or not isinstance(permissions, dict):
        raise ValueError(f'static tools disagree with manifest: {owner}')
    planner_tools = GEOAI_PLANNERS.get(owner)
    if planner_tools is not None and (
        package['name'] != '@deepseek-ai/dsh-gis-geoai-lab'
        or (data['kind'], data['domain'], data['runtimeLayer']) != ('tool', 'geoai', 'host')
        or caps != [{'tool': tool} for tool in planner_tools] or permissions != {'readOnly': planner_tools}
    ):
        raise ValueError(f'invalid GeoAI planning declarations: {owner}')
    for grant, names in permissions.items():
        if grant not in ('readOnly', 'batchRead', 'preview', 'delivery') or not isinstance(names, list) or (
            sorted(set(names)) != names or not set(names) <= set(tools)
        ):
            raise ValueError(f'invalid grant: {owner}/{grant}')
    kinds, versions = set(), set()
    for cap in caps:
        tool = cap['tool']
        if tool in rows or set(cap) - {'tool', 'profile', 'version', 'artifactKind', 'batch', 'composite', 'layoutDelivery'}:
            raise ValueError(f'duplicate or invalid tool: {tool}')
        if tool.startswith('geoai.') and tool != 'geoai.run_python' and (
            planner_tools is None or tool not in planner_tools
        ):
            raise ValueError(f'unreviewed GeoAI planning tool: {owner}/{tool}')
        profile, kind = cap.get('profile'), cap.get('artifactKind')
        if (profile == 'geoai' or owner == 'gis-geoai-lab' or tool == 'geoai.run_python') and not (
            profile == 'geoai' and owner == 'gis-geoai-lab' and tool == 'geoai.run_python'
            and package.get('requiresExplicitFreeCodeApproval') is True and not permissions
        ):
            raise ValueError('GeoAI requires separate approval without static grants')
        grants = sorted(name for name, names in permissions.items() if tool in names)
        if tool == 'map.produce_cartography':
            if grants or cap.get('layoutDelivery') != {'mode': 'single-v1', 'file': 'layout.png'}:
                raise ValueError(f'invalid layout delivery grant: {tool}')
        elif 'layoutDelivery' in cap:
            raise ValueError(f'unreviewed layout delivery grant: {tool}')
        if 'batchRead' in grants and 'readOnly' not in grants:
            raise ValueError(f'batch read requires read-only operation: {tool}')
        if 'batch' in cap:
            batch = cap['batch']
            if 'batchRead' not in grants or set(batch) != {'limitCode', 'exceeded', 'requiredFields', 'missing'} or (
                not all(isinstance(batch[k], str) and batch[k] for k in ('limitCode', 'exceeded', 'missing'))
                or not isinstance(batch['requiredFields'], list) or not batch['requiredFields']
                or not all(isinstance(key, str) and key for key in batch['requiredFields'])
            ):
                raise ValueError(f'invalid batch policy: {tool}')
        operation, extra = COMPOSITES.get(tool, (None, set()))
        if cap.get('composite') != operation or (operation and not profile):
            raise ValueError(f'invalid composite: {tool}')
        kinds.update(extra)
        version = 0
        if profile is not None:
            reviewed = ARTIFACT_RECEIPTS.get(tool)
            if reviewed is not None or profile in ARTIFACT_PROFILES:
                if reviewed is None or reviewed[:3] != (owner, profile, kind):
                    raise ValueError(f'unreviewed artifact receipt producer: {tool}')
                if profile == 'native-v2' and grants:
                    raise ValueError(f'unreviewed native receipt grant: {tool}')
                if profile == 'map-chart' and grants:
                    raise ValueError(f'chart receipts require separate non-spatial delivery: {tool}')
                kinds.update(reviewed[3])
            elif kind not in PROFILES.get(profile, set()):
                raise ValueError(f'unreviewed receipt format: {tool}')
            if cap.get('version') != package['version']:
                raise ValueError(f'unreviewed receipt format or version: {tool}')
            if profile in STATE_RECEIPTS:
                producer, names = STATE_RECEIPTS[profile]
                if owner != producer or tool not in names:
                    raise ValueError(f'unreviewed state receipt producer: {tool}')
            version = 2 if profile in V2 or profile in ARTIFACT_PROFILES or operation else 1
            versions.add(version)
        elif tool in ARTIFACT_RECEIPTS or set(cap) & {'profile', 'artifactKind', 'version'}:
            raise ValueError(f'missing receipt profile: {tool}')
        if ('delivery' in grants and kind not in ('png', 'gpkg') and tool != 'map.atlas.export') or (
            'preview' in grants and not kind
        ):
            raise ValueError(f'unsupported artifact grant: {tool}')
        if kind:
            kinds.add(kind)
        rows[tool] = dict(id=owner, receiptVersion=version,
                          permissions=grants, **{k: v for k, v in cap.items() if k != 'tool'})
    if sorted(kinds) != data['artifactKinds'] or type(data['receiptVersion']) is not int or max(versions, default=0) != data['receiptVersion']:
        raise ValueError(f'inconsistent GIS receipt metadata: {owner}')


def audit_extensions(package, tools, rows, owners, primary):
    """Partition a package's entire static tool inventory among its registered owners."""
    declarations = package.get('dshGisExtensions', {})
    if not isinstance(declarations, dict) or declarations.keys() != owners - {primary}:
        raise ValueError(f'extension declarations disagree with active slots: {package["name"]}')
    if primary is not None:
        declarations = {primary: package.get('dshGis'), **declarations}
    claimed = {}
    for owner, data in declarations.items():
        caps = data.get('capabilities') if isinstance(data, dict) else None
        if not isinstance(caps, list) or not all(isinstance(cap, dict) and isinstance(cap.get('tool'), str) for cap in caps):
            raise ValueError(f'invalid capability declaration: {owner}')
        names = sorted(cap['tool'] for cap in caps)
        audit(package, names, rows, extension=(owner, data))
        claimed[owner] = names
    if sorted(tool for names in claimed.values() for tool in names) != tools:
        raise ValueError(f'extension ownership disagrees with static tools: {package["name"]}')
    return claimed

/** Compile the GIS profiles, PackForge targets and official library index. */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import catalog, { catalogSourceSummary, directoryAliases, extensionModules } from '../plugin-catalog/src/catalog.generated.ts'
import { compilePacks, compose, packOwnership } from './packs.mjs'
import { DEFAULT_SCHEMA, Type, dump } from 'js-yaml'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const source = JSON.parse(readFileSync(new URL('./profiles.json', import.meta.url), 'utf8'))
const packs = compilePacks(source.deferredRemote)
const schema = DEFAULT_SCHEMA.extend([new Type('tag:yaml.org,2002:js', {
  kind: 'scalar',
  predicate: value => value !== null && typeof value === 'object' && typeof value.expression === 'string',
  represent: value => value.expression,
})])
const prefix = '@deepseek-ai/dsh-'
const shippingLayers = ['base', 'web-app', 'gis-data-preview'].map(id => prefix + id)
const entries = new Map(catalog.entries.map(entry => [entry.id, entry]))
const coreIds = catalog.entries.filter(entry => entry.source === 'core').map(entry => entry.id)
const extensionPackages = Object.fromEntries(catalog.entries.filter(({ id }) => Object.hasOwn(extensionModules, id))
  .map(({ id, packageName }) => [id, packageName]))
const extensionHosts = Object.keys(source.hosts).filter(id => Object.hasOwn(extensionPackages, id))
const developerPack = 'gis-pack-geoai-dev'
const developerService = 'gis-agent-plugin-creation'
const qgisHostGroup = 'qgis-core-hosts'
const { extensions } = JSON.parse(readFileSync(new URL('../plugin-catalog/v8-extensions.json', import.meta.url), 'utf8'))
const extensionSkills = new Map(extensions.filter(row => row.status === 'active' && row.skills?.length)
  .map(row => [row.id, row.skills]))
const activationRequirements = source.activationRequirements

/** @returns The catalog-backed library domains and the pinned physical asset inventory. */
export async function compileLibraryIndex() {
  const { default: workflowContracts } = await import('../agent-planning/src/workflow-contracts.generated.ts')
  const assets = JSON.parse(readFileSync(new URL('./packs/library-assets.json', import.meta.url), 'utf8'))
  const owners = packOwnership(packs)
  const domains = catalog.entries.filter(entry => entry.source === 'lib').map(entry => ({
    ...entry,
    ...owners.get(entry.id),
    moduleSpecifier: extensionModules[entry.id]?.specifier ?? entry.packageName,
    requiresSeparateAuthorization: entry.requiresSeparateAuthorization === true,
    requiresIsolatedMount: entry.requiresIsolatedMount === true,
    contracts: entry.tools.filter(tool => Object.hasOwn(workflowContracts, tool)).map(tool => workflowContracts[tool]),
  }))
  const paths = assets.assets.flatMap(row => row.files.map(file => file.path))
  if (new Set(domains.map(row => row.id)).size !== domains.length
    || new Set(assets.assets.map(row => row.id)).size !== assets.assets.length
    || new Set(paths).size !== paths.length || domains.length !== catalogSourceSummary.lib.entries
    || domains.reduce((count, row) => count + row.contracts.length, 0) !== catalogSourceSummary.lib.workflowContracts
    || assets.schemaVersion !== 1 || assets.assets.length !== 13
    || paths.length !== 41) {
    throw new Error('Incomplete GIS library inventory')
  }
  return { schemaVersion: assets.schemaVersion, assets: assets.assets, domains }
}

function activationConfig(revision, ids) {
  const available = new Set(ids)
  return { schemaVersion: 1, revision, entries: [...available].sort().map(id => {
    const requires = activationRequirements[id] ?? []
    if (requires.some(required => !available.has(required))) throw new Error('Missing activation dependency for ' + id)
    return { id, binding: null, requires, optional: [], readiness: 'unknown' }
  }) }
}

const expression = value => ({ expression: value })
const literalConfig = value => expression('JSON.parse(' + JSON.stringify(JSON.stringify(value)) + ')')
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

const webRuntimeFields = new Map()
for (const rows of [source.rows, source.hosts]) {
  for (const [id, row] of Object.entries(rows)) {
    const { webEnv } = row
    if (!webEnv) continue
    const env = webEnv.all ?? webEnv.any
    const disabled = expression(Object.values(env).map(name => `!process.env.${name}`)
      .join(webEnv.all ? ' || ' : ' && '))
    rows[id] = Object.fromEntries(Object.entries(row).map(([key, value]) =>
      key === 'webEnv' ? ['disabled', disabled] : [key, value]))
    webRuntimeFields.set(id, { keys: Object.keys(env), all: Boolean(webEnv.all) })
  }
}

function developerHost(disabled) {
  return { id: developerService, name: prefix + developerService, ...(disabled && { disabled }) }
}

function moduleURL(id) {
  if (Object.hasOwn(extensionModules, id)) return pathToFileURL(join(root, extensionModules[id].file)).href
  const folder = Object.keys(directoryAliases).find(key => directoryAliases[key] === id) ?? id.slice(4)
  return pathToFileURL(join(root, 'packages/gis', folder, 'lib/index.js')).href
}

function skillAdmission(id, modelSkills, userOnly) {
  const skills = [...modelSkills, ...userOnly]
  if (modelSkills.length > 10 || new Set(skills).size !== skills.length) throw new Error(`Invalid Skill admission in ${id}`)
  return skills
}

function configureSkills(rows, modelSkills, skills) {
  const loader = rows.find(row => row.id === 'tool-skill')
  const bundled = rows.find(row => row.id === 'skill-gis-bundled')
  Object.assign(loader.config, { modelSkillAllowlist: modelSkills, userSkillAllowlist: skills })
  bundled.config.allowlist = skills
}

function cartographyRows() {
  const { maxZones: _maxZones, ...job } = source.rows['gis-map-production'].config
  const { trustedRoots, maxFileBytes: _maxFileBytes, ...runtime } = job
  const workspaceRoot = trustedRoots[0]
  const registryRoot = source.hosts['gis-asset-registry'].config.root
  return {
    'gis-map-assets': { workspaceRoot, registryRoot },
    'gis-map-statistics': { workspaceRoot },
    'gis-map-styling': { trustedRoots, cartography: { ...runtime, registryRoot } },
    'gis-map-layout': { ...job, maxZones: source.rows['gis-map-production'].config.maxZones, cartography: true },
    'gis-map-labeling': job,
    'gis-map-atlas': job,
    'gis-map-production': { ...source.rows['gis-map-production'].config, cartography: true, registryRoot },
    'gis-map-compliance': { ...source.rows['gis-map-compliance'].config, registryRoot },
  }
}

function themedConfig(ids, selection, authorization, configs = {}, platform = process.platform) {
  const pluginConfigs = {}
  const disabled = []
  const cartography = cartographyRows()
  const packDeferred = new Set(selection.deferred)
  for (const id of ids) {
    if (Object.hasOwn(configs, id)) {
      pluginConfigs[id] = literalConfig(configs[id])
      continue
    }
    // Both graph readers use the same approved NetworkX deployment. Keep independent budgets.
    if (id === 'gis-network-route' && configs['gis-network-access']) {
      const { workspaceRoot, runtimeRoot } = configs['gis-network-access']
      pluginConfigs[id] = literalConfig({ workspaceRoot, runtimeRoot })
      continue
    }
    const row = source.rows[id]
    if (row?.disabled?.expression) disabled.push(`(entry.id === ${JSON.stringify(id)} && (${row.disabled.expression}))`)
    const config = cartography[id] ?? row?.config ?? (packDeferred.has(id) && {
      ...source.packDeferredConfig,
      inputs: expression(`(${source.packDeferredConfig.inputs.expression})(${JSON.stringify(id)})`),
    })
    if (config) pluginConfigs[id] = builtInConfig(config, platform)
  }
  const config = { pluginConfigs }
  if (disabled.length) config.isRevoked = expression('(_agent, entry) => ' + disabled.join(' || '))
  if (authorization) {
    const allowed = JSON.stringify(ids.filter(id => entries.get(id).requiresSeparateAuthorization))
    config.hasSeparateAuthorization = expression(`(_agent, entry) => (${authorization.expression}) && ${allowed}.includes(entry.id)`)
  }
  return config
}

function builtInConfig(value, platform) {
  const config = structuredClone(value)
  if (platform === 'win32') {
    for (const settings of [config, config.cartography].filter(value => value && typeof value === 'object')) {
      for (const key of ['memoryBytes', 'maxMemoryBytes']) {
        if (settings.memoryTierGiB == null && Object.hasOwn(settings, key)) settings[key] = Math.max(settings[key], 2 ** 31)
      }
      if (settings.timeoutMs === 30_000) settings.timeoutMs = 60_000
    }
  }
  return config
}

/** @returns Profile declarations, presets and distribution metadata with Plugin Manager scoped to GIS activation. */
export function compileProfiles() {
  const admitted = new Set(Object.values(source.profiles).flatMap(profile => profile.modelSkills))
  if ([...extensionSkills.values()].flat().some(skill => !admitted.has(skill))) {
    throw new Error('An active GIS extension has a Skill without model admission')
  }
  return Object.fromEntries(Object.entries(source.profiles).map(([id, profile]) => {
    const { name, modelSkills, userOnly, thematic = [], tools, discovery, developerAuthorization } = profile
    const isCore = id === 'gis-core'
    if (profile.pack !== false && tools.filter(key => key === 'gis-project-session').length !== 1) {
      throw new Error(`Business Profile requires one project-session mount: ${id}`)
    }
    if (Boolean(developerAuthorization) !== (id === 'gis-dev-authoring')) {
      throw new Error('Invalid Profile developer authorization ' + id)
    }
    const selection = compose(packs, profile.packs, Boolean(developerAuthorization))
    const thematicIds = [...new Set([...thematic, ...selection.deferred])].sort()
    if (thematicIds.some(plugin => entries.get(plugin)?.source !== 'lib'
      || ![...selection.plugins, ...selection.deferred].includes(plugin)) || (isCore && thematicIds.length)) {
      throw new Error('Invalid thematic selection in ' + id)
    }
    const skills = skillAdmission(id, modelSkills, userOnly)
    const agentRows = tools.map(key => structuredClone(source.rows[key]))
    if (developerAuthorization) agentRows.find(row => row.id === 'gis-workbench-policy').config.authoring = developerAuthorization
    configureSkills(agentRows, modelSkills, skills)
    const preset = { id, name, plugins: agentRows }
    const hosts = structuredClone(source.hosts)
    const qgisHosts = isCore ? Object.values(structuredClone(source.qgisHosts)) : []
    if (developerAuthorization) {
      hosts[developerService] = developerHost(expression(`!(${developerAuthorization.expression})`))
    }
    const staticIds = [...agentRows, ...Object.values(hosts), ...qgisHosts].map(row => row.id)
      .filter(plugin => plugin.startsWith('gis-') && !['gis-workbench-policy', 'gis-context-bridge'].includes(plugin))
    staticIds.push('gis-data-preview', 'gis-plugin-activation')
    if (staticIds.some(plugin => entries.get(plugin)?.source !== 'core')
      || (isCore && coreIds.some(plugin => plugin !== developerService && !staticIds.includes(plugin)))) {
      throw new Error('Invalid static GIS composition in ' + id)
    }
    // Keep management RPCs out of the Web gateway and the detail-file route off the Web connection.
    const manager = { id: 'plugin-manager', disabled: expression("!ctx.get('profileContext')"),
      isolate: { pluginManager: 'gis-plugin-activation', connection: true } }
    hosts['gis-plugin-activation'] = {
      id: 'gis-plugin-activation', name: prefix + 'gis-plugin-activation',
      isolate: { pluginManager: manager.isolate.pluginManager },
      config: activationConfig(selection.revision, isCore ? coreIds : [...staticIds, ...thematicIds]),
    }
    if (discovery) hosts['gis-agent-tool-discovery'].config = discovery
    Object.assign(hosts['gis-context-bridge'].config, {
      profile: id, modelSkillAllowlist: modelSkills, bundleVersion: source.version,
      enabledPacks: selection.enabledPacks, packRevision: selection.revision,
    })
    if (thematicIds.length) {
      Object.assign(hosts['gis-context-bridge'].config, {
        deferredTools: thematicIds.flatMap(plugin => entries.get(plugin).tools).sort(),
        thematicActivation: themedConfig(thematicIds, selection, developerAuthorization, {}, 'linux'),
      })
    }
    const { 'gis-plugin-catalog': catalog, ...otherHosts } = hosts
    const hostRows = [catalog, { id: `preset-${id}`, name: prefix + 'agent-preset', config: preset }, ...Object.values(otherHosts)]
    if (qgisHosts.length) hostRows.push({ id: qgisHostGroup, name: 'cordis:group', group: true, config: qgisHosts })
    const patch = [{ id: 'agent-preset-registry', config: { default: id } }, { insert: hostRows }, manager,
      ...structuredClone(source.hostOverrides), ...gisCompactionPatch()]
    const bundle = {
      schema_id: 'gis-harness/bundle', schema_version: '1.0', id, name, version: source.version,
      includes_plugins: staticIds, optional_plugins: thematicIds, includes_skills: skills,
      includes_pipeline_templates: [], optional_mcp_connectors: [],
      activation: { mode: 'explicit', scope: 'profile' }, status: 'REVIEWED_METADATA',
    }
    const packProfile = { id, bundles: [...shippingLayers, prefix + id], skills, modelSkills }
    const patchedPackages = source.hostOverrides.filter(row => row.name && row.disabled === false).map(row => row.name)
    const dependencies = Object.fromEntries([prefix + 'agent-preset', ...patchedPackages, ...[...agentRows, ...Object.values(hosts), ...qgisHosts]
      .map(row => entries.get(row.id)?.packageName ?? row.name), ...thematicIds.map(plugin => entries.get(plugin).packageName)]
      .sort().map(name => [name, 'workspace:*']))
    return [id, { patch, preset, bundle, packProfile, dependencies }]
  }))
}

/**
 * Re-enable compaction after the Web layer while preserving receipt-bearing tool results.
 * @param config - Optional native compaction settings.
 * @returns Patch rows for the existing Web composition.
 */
export function gisCompactionPatch(config) {
  if (config !== undefined && !isRecord(config)) throw new Error('Invalid compaction-basic configuration')
  return [
    { id: 'compaction-basic', disabled: false, ...(config !== undefined && { config: literalConfig(config) }) },
    { id: 'command-compact', disabled: false },
    { id: 'tool-result-pruner', disabled: true },
  ]
}

/**
 * Create a gis-core overlay using reviewed rows and any operator-provided asset grants.
 * @param selection - Compiled pack composition.
 * @param configs - Trusted deployment configurations keyed by selected plugin ID.
 * @param platform - Host that will launch the selected tools.
 * @param devExtensions - Optional isolated storage supplied by the trusted launcher.
 * @returns Profile patch rows for the native launcher.
 */
export function launcherPatch(selection, configs = {}, platform = process.platform, devExtensions) {
  if (!isRecord(configs)) throw new Error('Invalid pack configuration')
  const base = compileProfiles()['gis-core']
  const preset = structuredClone(base.preset)
  const selected = [...selection.plugins, ...selection.deferred]
  const thematicIds = selected.filter(id => entries.get(id).source === 'lib').sort()
  const developerAuthorized = selection.enabledPacks.includes(developerPack)
  if (devExtensions !== undefined && !developerAuthorized) throw new Error('Developer extension storage requires authorization')
  const extensions = devExtensions?.extensions
  const policy = preset.plugins.find(row => row.id === 'gis-workbench-policy')
  let modelSkills = base.packProfile.modelSkills
  if (developerAuthorized) {
    policy.config.authoring = true
    const coreSkills = source.profiles['gis-dev-authoring'].launcherCoreSkills
    if (coreSkills.some(skill => !base.packProfile.modelSkills.includes(skill))) {
      throw new Error('Developer launcher requires admitted core Skills')
    }
    const geoaiSkills = packs[developerPack].plugins.flatMap(id => extensionSkills.get(id) ?? [])
    modelSkills = [...coreSkills, ...geoaiSkills]
    const skills = skillAdmission(developerPack, modelSkills, base.packProfile.skills.filter(skill => !modelSkills.includes(skill)))
    configureSkills(preset.plugins, modelSkills, skills)
    const bundled = preset.plugins.find(row => row.id === 'skill-gis-bundled')
    bundled.config.skillsRoot = expression('process.env.GIS_SKILLS_ROOT ?? ' + JSON.stringify(join(root, 'skills')))
  }
  const patch = [...structuredClone(source.hostOverrides), ...gisCompactionPatch(configs['compaction-basic'])]
  if (developerAuthorized) patch.push({ insert: [{ ...developerHost(), name: moduleURL(developerService),
    ...(devExtensions && { config: { devExtensions } }) }] })
  const qgisHosts = Object.keys(source.qgisHosts)
  const presetRows = new Map(preset.plugins.map(row => [row.id, row]))
  for (const [id, config] of Object.entries(configs)) {
    if (id === 'compaction-basic') continue
    if (!id.startsWith('gis-') || !selected.includes(id)
      || !([...thematicIds, ...extensionHosts, ...qgisHosts].includes(id) || presetRows.has(id))) {
      throw new Error('Unselected plugin configuration ' + id)
    }
    if (!isRecord(config)) throw new Error('Invalid plugin configuration ' + id)
    const runtime = webRuntimeFields.get(id)
    if (runtime) {
      const present = key => Object.hasOwn(config, key) && Boolean(config[key])
      if (!(runtime.all ? runtime.keys.every(present) : runtime.keys.some(present))) {
        throw new Error('Missing Web runtime configuration ' + id)
      }
    }
    if (extensionHosts.includes(id)) patch.push({ id, config: literalConfig(config), disabled: false })
  }
  if (qgisHosts.every(id => selected.includes(id))) {
    patch.push({ id: qgisHostGroup, config: qgisHosts.map(id => {
      const row = source.qgisHosts[id]
      if (!Object.hasOwn(configs, id)) return { ...row, name: moduleURL(id) }
      const provided = literalConfig(configs[id])
      // The active instance owns the workspace and registry even with a deployment config.
      const config = row.config
        ? expression(`({ ...${provided.expression}, ...${row.config.expression} })`)
        : provided
      return { ...row, name: moduleURL(id), config }
    }) })
  }
  for (const row of preset.plugins) {
    let trusted
    if (extensions && row.id === 'gis-io-convert') trusted = { extensions }
    if (extensions && row.id === 'gis-ext-qgis-processing' && selection.enabledPacks.includes('gis-pack-qgis')) {
      trusted = {
        extensionStoreRoot: extensions.storeRoot, extensionPublicKeyPath: extensions.publicKeyPath,
        extensionTrustDomain: extensions.trustDomain, extensionRevocationPublicKeyPath: extensions.revocationPublicKeyPath,
      }
    }
    if (Object.hasOwn(configs, row.id)) {
      row.config = literalConfig(trusted ? { ...configs[row.id], ...trusted } : configs[row.id])
      delete row.disabled
    } else if (row.config) {
      row.config = builtInConfig(row.config, platform)
      if (trusted) Object.assign(row.config, trusted)
    }
  }
  const bridge = structuredClone(base.patch[1].insert.find(row => row.id === 'gis-context-bridge').config)
  Object.assign(bridge, { modelSkillAllowlist: modelSkills, enabledPacks: selection.enabledPacks,
    packRevision: selection.revision, bundleVersion: source.version, deferredTools: thematicIds.flatMap(id => entries.get(id).tools).sort() })
  if (thematicIds.length) {
    bridge.thematicActivation = themedConfig(thematicIds, selection, developerAuthorized && expression('true'), configs, platform)
    const modules = JSON.stringify(Object.fromEntries(thematicIds.map(id => [id, moduleURL(id)])))
    bridge.thematicActivation.resolvePlugin = expression(
      `async (_specifier, entry) => ctx.loader.unwrapExports(await import((${modules})[entry.id]))`)
  }
  const activation = activationConfig(selection.revision, [...coreIds, ...thematicIds])
  if (extensions) activation.extensions = extensions
  return [...patch, { id: 'gis-plugin-activation', config: activation },
    { id: 'preset-gis-core', config: preset }, { id: 'gis-context-bridge', config: bridge }]
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const profiles = compileProfiles()
  const [action, ...args] = process.argv.slice(2)
  if (action === '--packs') {
    console.log(JSON.stringify({
      version: source.version, packs, deferredRemote: source.deferredRemote, extensionPackages, extensionModules,
      extensionSkills: Object.fromEntries(extensionSkills),
    }))
  } else if (action === '--pack-options') {
    console.log(JSON.stringify(Object.values(packs).filter(pack => pack.kind !== 'foundation')
      .map(({ id, kind, requiresSeparateAuthorization = false }) => ({ id, kind, requiresSeparateAuthorization }))))
  } else if (action === '--compose' || action === '--patch') {
    const grant = '--authorize-geoai-dev'
    const trusted = '--trusted-dev-extensions'
    const withStorage = action === '--patch' && args.includes(trusted)
    const selected = compose(packs, args.filter(arg => arg !== grant && !(withStorage && arg === trusted)), args.includes(grant))
    if (action === '--compose') console.log(JSON.stringify(selected))
    else {
      const configs = process.env.GIS_PACK_CONFIG ? JSON.parse(readFileSync(process.env.GIS_PACK_CONFIG, 'utf8')) : {}
      const storage = withStorage ? JSON.parse(process.env.GIS_TRUSTED_DEV_EXTENSIONS) : undefined
      if (withStorage && !isRecord(storage?.extensions)) throw new Error('Missing trusted developer extension storage')
      console.log(dump(launcherPatch(selected, configs, process.platform, storage), { schema, lineWidth: 100, noRefs: true }))
    }
  } else if (action === '--pack-profiles') {
    console.log(JSON.stringify(Object.entries(profiles)
      .filter(([id]) => source.profiles[id].pack !== false)
      .map(([, profile]) => profile.packProfile)))
  } else if (action === '--library-index') {
    console.log(JSON.stringify(await compileLibraryIndex()))
  } else if (action === undefined || action === '--write' || action === '--check') {
    const write = action !== '--check'
    function sync(path, content) {
      if ((!write || existsSync(path)) && readFileSync(path, 'utf8') === content) return
      if (!write) throw new Error(`Generated GIS metadata drift: ${path}`)
      writeFileSync(path, content)
    }
    const library = await compileLibraryIndex()
    sync(join(root, 'lib/index.json'), JSON.stringify(library, null, 2) + '\n')
    const digest = createHash('sha256').update(JSON.stringify(library)).digest('hex')
    sync(join(root, 'packages/gis/agent-tool-discovery/src/library-index.generated.ts'),
      `/** SHA-256 of the compact JSON compiled from the official catalog, pack ownership and asset manifest. */\nexport const libraryIndexSha256 = '${digest}'\n`)
    for (const [id, profile] of Object.entries(profiles)) {
      const directory = join(root, 'packages/bundle', id)
      const packageFile = join(directory, 'package.json')
      const metadata = JSON.parse(readFileSync(packageFile, 'utf8'))
      const files = {
        'bundle.json': JSON.stringify(profile.bundle, null, 2) + '\n',
        'cordis.patch.yml': dump(profile.patch, { schema, lineWidth: 100 }),
        'package.json': JSON.stringify({ ...metadata, dependencies: profile.dependencies }, null, 2) + '\n',
      }
      for (const [name, content] of Object.entries(files)) sync(join(directory, name), content)
    }
  } else {
    throw new Error('Unknown GIS compiler action ' + action)
  }
}

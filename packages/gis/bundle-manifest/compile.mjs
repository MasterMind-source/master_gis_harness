/** Compile the business profile declarations and the PackForge profile targets. */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import directory, { directoryAliases, extensionModules, internalLibraries } from '../plugin-catalog/src/catalog.generated.ts'
import { compilePacks, compose } from './packs.mjs'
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
const extensionPackages = Object.fromEntries(directory.entries.filter(({ id }) => Object.hasOwn(extensionModules, id))
  .map(({ id, packageName }) => [id, packageName]))
const extensionHosts = Object.keys(source.hosts).filter(id => Object.hasOwn(extensionPackages, id))
const developerPack = 'gis-pack-geoai-dev'
const { extensions } = JSON.parse(readFileSync(new URL('../plugin-catalog/v8-extensions.json', import.meta.url), 'utf8'))
const extensionSkills = new Map(extensions.filter(row => row.status === 'active' && row.skills?.length)
  .map(row => [row.id, row.skills]))
const packHosts = ['gis-qgis-studio', 'gis-qgis-layout-bridge']
const activationRequirements = {
  'gis-qgis-layout-bridge': ['gis-qgis-studio'],
  'gis-geoai-vision-guide': ['gis-hardware-advisor'],
}
const activationConfig = selection => ({
  schemaVersion: 1, revision: selection.revision,
  entries: [...selection.plugins, ...selection.deferred]
    .map(id => ({ id, binding: null, requires: activationRequirements[id] ?? [],
      optional: [], readiness: 'unknown' })),
})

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

/** @returns Map of profile IDs to generated declarations, preset and distribution metadata. */
export function compileProfiles() {
  const admitted = new Set(Object.values(source.profiles).flatMap(profile => profile.modelSkills))
  if ([...extensionSkills.values()].flat().some(skill => !admitted.has(skill))) {
    throw new Error('An active GIS extension has a Skill without model admission')
  }
  return Object.fromEntries(Object.entries(source.profiles).map(([id, profile]) => {
    const { name, modelSkills, userOnly, optional, tools, discovery } = profile
    if (profile.pack !== false && tools.filter(key => key === 'gis-project-session').length !== 1) {
      throw new Error(`Business Profile requires one project-session mount: ${id}`)
    }
    const selection = compose(packs, profile.packs, id === 'gis-dev-authoring')
    for (const plugin of [...tools, ...optional, ...extensionHosts]) {
      if (plugin.startsWith('gis-') && plugin !== 'gis-workbench-policy' && !selection.plugins.includes(plugin)) {
        throw new Error('Unowned compatibility projection ' + plugin)
      }
    }
    const skills = skillAdmission(id, modelSkills, userOnly)
    const agentRows = tools.map(key => structuredClone(source.rows[key]))
    if (id === 'gis-dev-authoring') agentRows.find(row => row.id === 'gis-workbench-policy').config.authoring = true
    configureSkills(agentRows, modelSkills, skills)
    const preset = { id, name, plugins: agentRows }
    const hosts = structuredClone(source.hosts)
    hosts['gis-plugin-activation'] = {
      id: 'gis-plugin-activation', name: prefix + 'gis-plugin-activation', config: activationConfig(selection),
    }
    if (discovery) hosts['gis-agent-tool-discovery'].config = discovery
    Object.assign(hosts['gis-context-bridge'].config, { profile: id, modelSkillAllowlist: modelSkills })
    const { 'gis-plugin-catalog': catalog, ...otherHosts } = hosts
    const patch = [
      { id: 'agent-preset-registry', config: { default: id } },
      { insert: [catalog, { id: `preset-${id}`, name: prefix + 'agent-preset', config: preset }, ...Object.values(otherHosts)] },
    ]
    const plugins = [...tools.filter(key => key.startsWith('gis-') && !optional.includes(key)), 'gis-data-preview', catalog.id,
      'gis-agent-context', 'gis-agent-tool-discovery', 'gis-plugin-activation', ...extensionHosts]
    if ([...plugins, ...optional].some(key => /(?:gpu|mcp)/u.test(key)
      || internalLibraries.includes(key.slice(4)) || source.deferredRemote.includes(key))) {
      throw new Error(`Unapproved module in ${id}`)
    }
    const bundle = {
      schema_id: 'gis-harness/bundle', schema_version: '1.0', id, name, version: source.version,
      includes_plugins: plugins, optional_plugins: optional, includes_skills: skills,
      includes_pipeline_templates: [], optional_mcp_connectors: [],
      activation: { mode: 'explicit', scope: 'profile' }, status: 'REVIEWED_METADATA',
    }
    const packProfile = { id, bundles: [...shippingLayers, prefix + id], skills, modelSkills }
    const dependencies = Object.fromEntries([prefix + 'agent-preset', ...[...agentRows, ...Object.values(hosts)]
      .map(row => extensionPackages[row.id] ?? row.name)].sort().map(name => [name, 'workspace:*']))
    return [id, { patch, preset, bundle, packProfile, dependencies }]
  }))
}

/**
 * Create a gis-core overlay using reviewed rows and any operator-provided asset grants.
 * @param selection - Compiled pack composition.
 * @param configs - Trusted deployment configurations keyed by selected plugin ID.
 * @param platform - Host that will launch the selected tools.
 * @returns Profile patch rows for the native launcher.
 */
export function launcherPatch(selection, configs = {}, platform = process.platform) {
  const base = compileProfiles()['gis-core']
  const preset = structuredClone(base.preset)
  const selected = new Set([...selection.plugins, ...selection.deferred])
  preset.plugins = preset.plugins.filter(row => !row.id.startsWith('gis-') || row.id === 'gis-workbench-policy')
  const policy = preset.plugins.find(row => row.id === 'gis-workbench-policy')
  let modelSkills = base.packProfile.modelSkills
  if (selection.enabledPacks.includes(developerPack)) {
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
    bundled.config.skillsRoot = { expression: 'process.env.GIS_SKILLS_ROOT ?? ' + JSON.stringify(join(root, 'skills')) }
  }
  const moduleURL = id => {
    if (Object.hasOwn(extensionModules, id)) return pathToFileURL(join(root, extensionModules[id].file)).href
    const directory = Object.keys(directoryAliases).find(key => directoryAliases[key] === id) ?? id.slice(4)
    return pathToFileURL(join(root, 'packages/gis', directory, 'lib/index.js')).href
  }
  const literalConfig = id => ({ expression: 'JSON.parse(' + JSON.stringify(JSON.stringify(configs[id])) + ')' })
  const hosts = ['gis-bundle-manifest', 'gis-job-management', 'gis-agent-plugin-creation', ...packHosts]
    .filter(id => selection.plugins.includes(id)).map(id => ({
      id, name: moduleURL(id),
      ...(packHosts.includes(id) && Object.hasOwn(configs, id) ? { config: literalConfig(id) } : {}),
    }))
  const activation = { id: 'gis-plugin-activation', config: activationConfig(selection) }
  const inherited = new Set([...Object.keys(source.hosts), activation.id, 'gis-data-preview', ...hosts.map(row => row.id)])
  const hostOverrides = []
  for (const id of Object.keys(configs)) {
    if (!selected.has(id) || (inherited.has(id) && !extensionHosts.includes(id) && !packHosts.includes(id))) {
      throw new Error('Unselected plugin configuration ' + id)
    }
    if (extensionHosts.includes(id)) hostOverrides.push({ id, config: literalConfig(id), disabled: false })
  }
  const packConfigs = cartographyRows()
  for (const id of selected) {
    if (inherited.has(id)) continue
    const row = structuredClone(source.rows[id] ?? { id, disabled: true })
    // Source overlays resolve optional modules from this checkout, independent of the legacy bundle's dependencies.
    row.name = moduleURL(id)
    if (selection.plugins.includes(id) && Object.hasOwn(packConfigs, id)) {
      row.config = structuredClone(packConfigs[id])
      delete row.disabled
    }
    if (Object.hasOwn(configs, id)) {
      // Keep deployment data literal even when an object contains an expression field.
      row.config = literalConfig(id)
      delete row.disabled
    } else if (platform === 'win32' && row.config) {
      for (const config of [row.config, row.config.cartography].filter(value => typeof value === 'object' && value !== null)) {
        for (const key of ['memoryBytes', 'maxMemoryBytes']) {
          if (config.memoryTierGiB == null && Object.hasOwn(config, key)) config[key] = Math.max(config[key], 2 ** 31)
        }
        if (config.timeoutMs === 30_000) config.timeoutMs = 60_000
      }
    }
    preset.plugins.push(row)
  }
  const bridge = structuredClone(base.patch[1].insert.find(row => row.id === 'gis-context-bridge').config)
  Object.assign(bridge, { modelSkillAllowlist: modelSkills, enabledPacks: selection.enabledPacks,
    packRevision: selection.revision, deferredTools: selection.deferredTools })
  return [{ insert: hosts }, activation, ...hostOverrides, { id: 'preset-gis-core', config: preset }, { id: 'gis-context-bridge', config: bridge }]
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
    const selected = compose(packs, args.filter(arg => arg !== grant), args.includes(grant))
    if (action === '--compose') console.log(JSON.stringify(selected))
    else {
      const configs = process.env.GIS_PACK_CONFIG ? JSON.parse(readFileSync(process.env.GIS_PACK_CONFIG, 'utf8')) : {}
      console.log(dump(launcherPatch(selected, configs), { schema, lineWidth: 100, noRefs: true }))
    }
  } else if (action === '--pack-profiles') {
    console.log(JSON.stringify(Object.entries(profiles)
      .filter(([id]) => source.profiles[id].pack !== false)
      .map(([, profile]) => profile.packProfile)))
  } else {
    for (const [id, profile] of Object.entries(profiles)) {
      const directory = join(root, 'packages/bundle', id)
      const files = {
        'bundle.json': JSON.stringify(profile.bundle, null, 2) + '\n',
        'cordis.patch.yml': dump(profile.patch, { schema, lineWidth: 100 }),
      }
      for (const [name, content] of Object.entries(files)) {
        const path = join(directory, name)
        if (action === undefined || action === '--write') writeFileSync(path, content)
        else if (readFileSync(path, 'utf8') !== content) throw new Error(`Generated Profile drift: ${path}`)
      }
      const metadata = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'))
      const dependencies = Object.entries(metadata.dependencies).sort(([a], [b]) => a.localeCompare(b))
      const expected = Object.entries(profile.dependencies).sort(([a], [b]) => a.localeCompare(b))
      if (JSON.stringify(dependencies) !== JSON.stringify(expected)) throw new Error(`Dependency drift: ${id}`)
    }
  }
}

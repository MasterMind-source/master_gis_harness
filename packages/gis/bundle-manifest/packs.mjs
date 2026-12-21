/** Compile local pack ownership and deterministic launcher selections from the audited directory. */
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { z } from 'zod'
import catalog, { deferredRemote } from '../plugin-catalog/src/catalog.generated.ts'

const directory = new URL('./packs/', import.meta.url)
const developer = 'gis-pack-geoai-dev'
const foundation = 'gis-pack-foundation'
const flagship = 'gis-pack-workbench-all'
const qgis = 'gis-pack-qgis'
const developmentPlugins = ['gis-agent-plugin-creation', 'gis-geoai-lab', 'gis-geoai-tabular-ml', 'gis-geoai-vision-guide']
const ids = z.array(z.string().regex(/^gis-[a-z0-9-]+$/u)).min(1)
const declaration = z.union([
  z.strictObject({ id: z.string(), kind: z.enum(['foundation', 'core', 'extension']), plugins: ids,
    supportPackages: z.tuple([z.literal('gis-context-bridge'), z.literal('gis-sandbox-runner'), z.literal('gis-workbench-policy')]).optional(),
    mcpConnectors: z.tuple([z.literal('mcp-qgis-desktop')]).optional(),
    deferred: ids.optional(), requiresSeparateAuthorization: z.literal(true).optional() }),
  z.strictObject({ id: z.string(), kind: z.enum(['flagship', 'scenario']), packs: ids, freeCodeExecution: z.literal(false).optional() }),
  z.strictObject({ id: z.literal('gis-pack-cartography'), kind: z.literal('alias'),
    packs: z.tuple([z.literal('gis-pack-cartography-pro')]) }),
])
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const entries = new Map(catalog.entries.map(row => [row.id, row]))

/**
 * Resolve the exclusive owner and pack activation tier of each local catalog entry.
 * @param packs - Checked pack declarations.
 * @returns Ownership keyed by canonical plugin ID.
 */
export function packOwnership(packs) {
  return new Map(Object.values(packs).flatMap(({ id: packId, plugins = [], deferred = [] }) => [
    ...plugins.map(id => [id, { packId, deferred: false }]),
    ...deferred.map(id => [id, { packId, deferred: true }]),
  ]))
}

/**
 * Check ownership against the full canonical inventory, including explicitly deferred providers.
 * @param remote - Remote IDs excluded from every local deployment.
 * @returns Validated declarations keyed by stable ID.
 */
export function compilePacks(remote) {
  const packs = {}
  const owners = new Set()
  const excluded = new Set(remote)
  if (remote.length !== deferredRemote.length || deferredRemote.some(id => !excluded.has(id))) {
    throw new Error('Invalid remote provider exclusions')
  }
  for (const file of readdirSync(directory).filter(name => name.endsWith('.pack.json')).sort()) {
    const pack = declaration.parse(JSON.parse(readFileSync(new URL(file, directory), 'utf8')))
    const { id, kind } = pack
    if (file !== id + '.pack.json' || !/^gis-pack-[a-z0-9-]+$/u.test(id)
      || (kind === 'foundation') !== (id === foundation) || (kind === 'flagship') !== (id === flagship)) {
      throw new Error('Invalid pack identity ' + file)
    }
    packs[id] = pack
    if (!pack.plugins) continue
    if ((id === foundation) !== Boolean(pack.supportPackages)) throw new Error('Invalid shared runtime ownership')
    const qgisPlugins = ['gis-qgis-studio', 'gis-qgis-layout-bridge', 'gis-ext-qgis-processing']
    if ((id === qgis) !== Boolean(pack.mcpConnectors)
      || (id === qgis && (kind !== 'extension' || qgisPlugins.some(plugin => pack.plugins.includes(plugin) === false)))) {
      throw new Error('Invalid QGIS pack ownership')
    }
    if (id === developer ? kind !== 'extension' || !pack.requiresSeparateAuthorization
      || developmentPlugins.some(plugin => !pack.plugins.includes(plugin)) : pack.requiresSeparateAuthorization) {
      throw new Error('Invalid developer authorization policy')
    }
    for (const plugin of [...pack.plugins, ...pack.deferred ?? []]) {
      if (!entries.has(plugin) || excluded.has(plugin) || owners.has(plugin)
        || Boolean(entries.get(plugin).requiresSeparateAuthorization) !== Boolean(pack.requiresSeparateAuthorization)
        || (pack.deferred?.includes(plugin) && entries.get(plugin).source !== 'lib')) {
        throw new Error('Invalid local owner for ' + plugin)
      }
      owners.add(plugin)
    }
  }
  const rows = Object.values(packs)
  if (rows.length !== 20 || rows.flatMap(row => row.deferred ?? []).length !== 15
    || owners.size + excluded.size !== entries.size || [...excluded].some(id => !entries.has(id))
    || !packs[foundation] || !packs[flagship] || !packs[developer]) {
    throw new Error('Incomplete local GIS pack inventory')
  }
  const domains = rows.filter(row => ['core', 'extension'].includes(row.kind) && row.id !== developer).map(row => row.id)
  for (const pack of rows.filter(row => row.packs)) {
    if (pack.packs.some(id => !domains.includes(id)) || new Set(pack.packs).size !== pack.packs.length
      || (pack.id === flagship && (pack.freeCodeExecution !== false || pack.packs.length !== domains.length))) {
      throw new Error('Invalid or unauthorized composition ' + pack.id)
    }
  }
  return packs
}

/**
 * Resolve launcher choices without treating installation as an execution grant.
 * @param packs - Checked pack directory.
 * @param choices - One or more local pack or scenario IDs.
 * @param authorizeDeveloper - Separate operator grant for a direct developer selection.
 * @returns Stable plugin and tool tiers with a content revision.
 */
export function compose(packs, choices, authorizeDeveloper = false) {
  const selected = new Set([foundation])
  for (const id of choices) {
    if (!Object.hasOwn(packs, id)) throw new Error('Unknown GIS pack ' + id)
    for (const child of packs[id].packs ?? [id]) {
      if (child === developer && (!authorizeDeveloper || id !== developer || choices.includes(flagship))) {
        throw new Error('Developer pack requires separate authorization outside flagship')
      }
      selected.add(child)
    }
  }
  const enabledPacks = [...selected].sort()
  const plugins = enabledPacks.flatMap(id => packs[id].plugins).sort()
  const deferred = enabledPacks.flatMap(id => packs[id].deferred ?? []).sort()
  const tools = list => list.flatMap(id => entries.get(id).tools).sort()
  const mcpConnectors = enabledPacks.flatMap(id => packs[id].mcpConnectors ?? []).sort()
  const selection = { enabledPacks, plugins, deferred, tools: tools(plugins), deferredTools: tools(deferred),
    mcpConnectors, freeCodeExecution: false }
  return { ...selection, revision: hash(selection) }
}

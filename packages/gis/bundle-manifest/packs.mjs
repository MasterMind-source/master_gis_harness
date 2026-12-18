/** Compile local pack ownership and deterministic launcher selections from the audited directory. */
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { z } from 'zod'
import catalog from '../plugin-catalog/src/catalog.generated.ts'

const directory = new URL('./packs/', import.meta.url)
const developer = 'gis-pack-geoai-dev'
const foundation = 'gis-pack-foundation'
const flagship = 'gis-pack-workbench-all'
const ids = z.array(z.string().regex(/^gis-[a-z0-9-]+$/u)).min(1)
const declaration = z.union([
  z.strictObject({ id: z.string(), kind: z.enum(['foundation', 'core', 'extension']), plugins: ids,
    supportPackages: z.tuple([z.literal('gis-context-bridge'), z.literal('gis-sandbox-runner'), z.literal('gis-workbench-policy')]).optional(),
    deferred: ids.optional(), requiresSeparateAuthorization: z.literal(true).optional(), reserved: ids.optional() }),
  z.strictObject({ id: z.string(), kind: z.enum(['flagship', 'scenario']), packs: ids, freeCodeExecution: z.literal(false).optional() }),
])
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const entries = new Map(catalog.entries.map(row => [row.id, row]))

/**
 * Check ownership against the full canonical inventory, including explicitly deferred providers.
 * @param remote - Remote IDs excluded from every local deployment.
 * @returns Validated declarations keyed by stable ID.
 */
export function compilePacks(remote) {
  const packs = {}
  const owners = new Set()
  const excluded = new Set(remote)
  if (excluded.size !== 2 || remote.length !== 2 || !excluded.has('gis-ext-earth-engine') || !excluded.has('gis-ext-ogc-processes')) {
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
    if (id === developer ? kind !== 'extension' || !pack.requiresSeparateAuthorization
      || pack.reserved?.length !== 1 || pack.reserved[0] !== 'gis-geoai-lab' : pack.requiresSeparateAuthorization || pack.reserved) {
      throw new Error('Invalid developer authorization policy')
    }
    for (const plugin of [...pack.plugins, ...pack.deferred ?? []]) {
      if (!entries.has(plugin) || excluded.has(plugin) || owners.has(plugin)
        || (plugin === 'gis-agent-plugin-creation') !== (id === developer)) throw new Error('Invalid local owner for ' + plugin)
      owners.add(plugin)
    }
  }
  const rows = Object.values(packs)
  if (owners.size + excluded.size !== entries.size || [...excluded].some(id => !entries.has(id))
    || packs[foundation]?.plugins.length !== 17 || !packs[flagship]
    || ['core', 'extension', 'scenario'].some((kind, i) => rows.filter(row => row.kind === kind).length !== [7, 3, 6][i])) {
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
  const selection = { enabledPacks, plugins, deferred, tools: tools(plugins), deferredTools: tools(deferred), freeCodeExecution: false }
  return { ...selection, revision: hash(selection) }
}

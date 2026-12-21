/** Launcher-only state. Instance identifiers are portable directory leaves, including on NTFS. */
import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { privateDir, record, Refusal } from './common.ts'

/** Validate before resolving a path on any platform.
 * @param value - IPC or disk ID.
 * @returns A single case-normalized leaf.
 */
export function instanceId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,62}$/u.test(value)
    || /^(con|prn|aux|nul|com\d|lpt\d)$/u.test(value)) throw new Refusal('INVALID_INSTANCE')
  return value
}

/** Restrict execution to the two supported isolation modes.
 * @param value - Requested execution backend.
 * @returns A sandbox selection understood by W2.
 */
export function modeOf(value: unknown): 'native' | 'oci' {
  if (value !== 'oci' && value !== 'native') throw new Refusal('INVALID_MODE')
  return value
}

type Settings = { packs: string[]; mode: 'native' | 'oci'; engine: 'docker' | 'podman' }

/** No grant, secret, path or arbitrary command belongs in an instance config.
 * @param value - Full replacement config.
 * @returns Persistable settings with original pack IDs, including compatibility aliases.
 */
export function settings(value: unknown): Settings {
  const { packs, mode, engine = 'docker' } = record(value)
  if (!Array.isArray(packs) || !packs.length
    || packs.some(id => typeof id !== 'string' || !/^gis-pack-[a-z0-9-]{1,80}$/u.test(id))
    || (engine !== 'docker' && engine !== 'podman')) throw new Refusal('INVALID_SETTINGS')
  return { packs: [...new Set<string>(packs)], mode: modeOf(mode), engine }
}

/** Atomically replace a launcher-owned JSON file using a private sibling.
 * @param path - Destination in a private instance or launcher directory.
 * @param value - Complete JSON document.
 */
export function replaceJson(path: string, value: unknown): void {
  const temp = path + '.' + randomUUID()
  try {
    writeFileSync(temp, JSON.stringify(value) + '\n', { mode: 0o600, flag: 'wx' })
    renameSync(temp, path)
  } finally { rmSync(temp, { force: true }) }
}

/** The launcher serializes mutations and disallows changes to running instances.
 * @param root - Dedicated absolute private root.
 * @returns Instance storage operations.
 */
export function instances(root: string): {
  path: (id: string) => string
  get: (id: string) => Settings
  selected: () => string | null
  update: (id: string, input: unknown) => Settings
  list: () => (Settings & { id: string })[]
  create: (id: string, input: unknown) => Settings
  select: (id: string) => string
  delete: (id: string) => string
} {
  if (!isAbsolute(root) || resolve(root, '..') === resolve(root)
    || (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/u.test(root))) throw new Refusal('PRIVATE_ROOT_REQUIRED')
  if (existsSync(root) && !existsSync(join(root, 'instances'))
    && readdirSync(root).some(file => file !== 'policy.json')) throw new Refusal('DEDICATED_ROOT_REQUIRED')
  privateDir(root)
  const base = join(root, 'instances')
  privateDir(base)
  const current = join(root, 'selected.json')
  function path(id: string) {
    const dir = join(base, instanceId(id))
    if (!lstatSync(dir).isDirectory()) throw new Refusal('UNSAFE_INSTANCE')
    return dir
  }
  function get(id: string) {
    const file = join(path(id), 'config.json')
    if (!lstatSync(file).isFile()) throw new Refusal('UNSAFE_CONFIG')
    return settings(JSON.parse(readFileSync(file, 'utf8')))
  }
  function selected() {
    return existsSync(current) ? instanceId(JSON.parse(readFileSync(current, 'utf8'))) : null
  }
  function update(id: string, input: unknown) {
    const config = settings(input)
    replaceJson(join(path(id), 'config.json'), config)
    return config
  }
  return {
    path, get, selected, update,
    list: () => readdirSync(base).sort().map(id => ({ id, ...get(id) })),
    create(id: string, input: unknown) {
      const config = settings(input)
      const dir = join(base, instanceId(id))
      mkdirSync(dir, { mode: 0o700 })
      try {
        for (const child of ['home', 'workspace']) privateDir(join(dir, child))
        return update(id, config)
      } catch (error) {
        rmSync(dir, { recursive: true })
        throw error
      }
    },
    select(id: string) {
      get(id)
      replaceJson(current, id)
      return id
    },
    delete(id: string) {
      get(id)
      if (selected() === id) rmSync(current)
      rmSync(path(id), { recursive: true })
      return id
    },
  }
}

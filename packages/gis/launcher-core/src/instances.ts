/** Launcher-only state. Instance identifiers are portable directory leaves, including on NTFS. */
import { randomUUID } from 'node:crypto'
import { lstatSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { createPrivateFile, privateDir, privatePrincipal, readPrivate, record, Refusal, windowsStorage } from './common.ts'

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
  const selection = doctorSelection({ packs, engine })
  if (!selection.packs?.length || !selection.engine) throw new Refusal('INVALID_SETTINGS')
  return { packs: selection.packs, mode: modeOf(mode), engine: selection.engine }
}

/** Validate optional deployment fields without granting authoring rights.
 * @param value - Launcher request or instance settings.
 * @returns The explicit engine and distinct selected pack IDs, if supplied.
 */
export function doctorSelection(value: Record<string, unknown>): Partial<Pick<Settings, 'engine' | 'packs'>> {
  const { engine, packs } = value
  if (engine !== undefined && engine !== 'docker' && engine !== 'podman') throw new Refusal('INVALID_SETTINGS')
  if (packs !== undefined && (!Array.isArray(packs)
    || packs.some(id => typeof id !== 'string' || !/^gis-pack-[a-z0-9-]{1,80}$/u.test(id)))) throw new Refusal('INVALID_SETTINGS')
  return { ...(engine && { engine }), ...(packs && { packs: [...new Set<string>(packs)] }) }
}

/** Atomically replace a launcher-owned JSON file using a private sibling.
 * @param path - Destination in a private instance or launcher directory.
 * @param value - Complete JSON document.
 */
export function replaceJson(path: string, value: unknown): void {
  const data = JSON.stringify(value) + '\n'
  if (process.platform === 'win32') {
    windowsStorage({ op: 'write', path, data: Buffer.from(data), replace: true })
    return
  }
  const temp = path + '.' + randomUUID()
  try {
    createPrivateFile(temp, data)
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
  journal: (id: string) => Record<string, unknown> | undefined
  saveJournal: (id: string, entry: object) => void
  selected: () => string | null
  update: (id: string, input: unknown) => Settings
  list: () => (Settings & { id: string })[]
  create: (id: string, input: unknown) => Settings
  select: (id: string) => string
  delete: (id: string) => string
} {
  if (!isAbsolute(root) || resolve(root, '..') === resolve(root)
    || (process.platform === 'win32' && !/^[A-Za-z]:[\\/]/u.test(root))) throw new Refusal('PRIVATE_ROOT_REQUIRED')
  const existing = lstatSync(root, { throwIfNoEntry: false })
  if (existing) {
    if (!existing.isDirectory()) throw new Refusal('UNSAFE_DIRECTORY')
    if (process.platform === 'win32') privatePrincipal(root, 'directory', 'UNSAFE_DIRECTORY')
    if (!lstatSync(join(root, 'instances'), { throwIfNoEntry: false })
      && readdirSync(root).some(file => file !== 'policy.json')) throw new Refusal('DEDICATED_ROOT_REQUIRED')
  }
  privateDir(root)
  const base = join(root, 'instances')
  privateDir(base)
  const current = join(root, 'selected.json')
  function path(id: string) {
    const dir = join(base, instanceId(id))
    privatePrincipal(dir, 'directory', 'UNSAFE_INSTANCE')
    return dir
  }
  function get(id: string) {
    const file = join(path(id), 'config.json')
    return settings(JSON.parse(readPrivate(file, 'UNSAFE_CONFIG')))
  }
  function selected() {
    return lstatSync(current, { throwIfNoEntry: false }) ? instanceId(JSON.parse(readPrivate(current, 'UNSAFE_CONFIG'))) : null
  }
  function update(id: string, input: unknown) {
    const config = settings(input)
    replaceJson(join(path(id), 'config.json'), config)
    return config
  }
  return {
    path, get, selected, update,
    journal(id) {
      const file = join(path(id), 'pack-switch.json')
      if (!lstatSync(file, { throwIfNoEntry: false })) return
      try { return record(JSON.parse(readPrivate(file, 'CHECK_SWITCH_JOURNAL'))) }
      catch { throw new Refusal('CHECK_SWITCH_JOURNAL') }
    },
    saveJournal(id, entry) {
      replaceJson(join(path(id), 'pack-switch.json'), entry)
    },
    list: () => readdirSync(base).sort().map(id => ({ id, ...get(id) })),
    create(id: string, input: unknown) {
      const config = settings(input)
      const dir = join(base, instanceId(id))
      privateDir(dir, true)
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

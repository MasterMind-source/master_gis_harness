/** Read the official library inventory without loading plugins or opening asset payloads. */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { gisCatalogEntries } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { libraryIndexSha256 } from './library-index.generated.ts'

type Domain = { id: string; packId: string; tools: string[]; requiresSeparateAuthorization: boolean }
type Asset = { id: string; files: { path: string }[] }

type LibraryIndex = {
  domains: ReadonlyMap<string, Domain>
  assets: ReadonlyMap<string, Asset>
}

const maxBytes = 1024 * 1024
const id = (value: unknown): value is string => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,95}$/u.test(value)
const tool = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9_.:-]{0,127}$/u.test(value)
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

function domain(value: unknown): value is Domain {
  return object(value) && id(value.id) && id(value.packId) && value.source === 'lib'
    && typeof value.requiresSeparateAuthorization === 'boolean' && Array.isArray(value.tools) && value.tools.every(tool)
}

function asset(value: unknown): value is Asset {
  return object(value) && id(value.id) && Array.isArray(value.files) && value.files.length > 0
    && value.files.every((file: unknown) => object(file) && typeof file.path === 'string' && file.path.length > 0)
}

function parse(value: unknown): LibraryIndex | null {
  if (!object(value) || value.schemaVersion !== 1 || !Array.isArray(value.domains) || !value.domains.every(domain)
    || !Array.isArray(value.assets) || !value.assets.every(asset)) return null
  const domains = new Map(value.domains.map(row => [row.id, row]))
  const assets = new Map(value.assets.map(row => [row.id, row]))
  const expected = gisCatalogEntries.filter(row => row.source === 'lib')
  const paths = value.assets.flatMap(row => row.files.map(file => file.path))
  const complete = assets.size === value.assets.length && new Set(paths).size === paths.length
    && createHash('sha256').update(JSON.stringify(value)).digest('hex') === libraryIndexSha256
    && domains.size === value.domains.length && domains.size === expected.length
    && expected.every((row) => {
      const projected = domains.get(row.id)
      return projected?.tools.length === row.tools.length && row.tools.every(name => projected.tools.includes(name))
        && projected.requiresSeparateAuthorization === (row.requiresSeparateAuthorization === true)
    })
  return complete ? { domains, assets } : null
}

/**
 * Read one bounded inventory revision. Only a complete projection can establish absence.
 * @param path - Operator-configured file or the checkout's official index.
 * @param signal - Cancels discovery.
 * @returns Read-only metadata, or null if it cannot be read consistently.
 */
export async function readLibraryIndex(path: string | URL, signal: AbortSignal): Promise<LibraryIndex | null> {
  signal.throwIfAborted()
  try {
    await using file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    signal.throwIfAborted()
    const before = await file.stat()
    signal.throwIfAborted()
    if (!before.isFile() || before.size <= 0 || before.size > maxBytes) return null
    const bytes = Buffer.alloc(before.size + 1)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    signal.throwIfAborted()
    const after = await file.stat()
    signal.throwIfAborted()
    if (bytesRead !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs
      || after.ctimeMs !== before.ctimeMs) return null
    return parse(JSON.parse(bytes.subarray(0, bytesRead).toString('utf8')))
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof SyntaxError || (error instanceof Error && 'code' in error)) return null
    throw error
  }
}

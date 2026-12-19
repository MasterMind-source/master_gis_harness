/** Resolve one DatasetProfile and copy its verified inputs into a private worker directory. */
import { AssetSnapshotResolver, type AssetSnapshot } from '@deepseek-ai/dsh-gis-asset-registry'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { builtinProfileSha256, profileSpec } from './profile-spec.ts'

const assetId = /^[a-z0-9][a-z0-9_-]{0,63}$/u
const digest = /^[a-f0-9]{64}$/u
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
const encode = (value: object) => Buffer.from(JSON.stringify(value) + '\n')
const registry = dirname(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-gis-asset-registry/package.json')))
const schema = z.toJSONSchema(profileSpec)

/** Optional fields used to pin an installed DatasetProfile or explicitly select the builtin. */
export const profileFields = {
  profileId: { type: 'string', description: 'Root JSON asset ID, or builtin for the packaged profile.' },
  profilePack: { type: 'string', description: 'Dataset-profile pack ID. Supply with the profile ID and snapshot digest.' },
  assetSnapshotDigest: { type: 'string', description: 'Full SHA-256 of the immutable asset snapshot.' },
} as const

const selectionSpec = z.object({
  profileId: z.string().regex(assetId).optional(),
  profilePack: z.string().regex(assetId).optional(),
  assetSnapshotDigest: z.string().regex(digest).optional(),
})

/** @param root - Configured registry directory. @returns Whether it is absolute and canonical. */
export function canonicalRegistry(root: string): boolean {
  return isAbsolute(root) && root !== '/' && resolve(root) === root
}

/** Failure reported before computation or publication. */
export class ProfileError extends Error {
  constructor(readonly code: 'INVALID_PROFILE' | 'ASSET_SNAPSHOT_DRIFT', cause?: unknown) {
    super(code === 'INVALID_PROFILE'
      ? 'INVALID_PROFILE: Use a dataset profile with the declared fields and values.'
      : 'ASSET_SNAPSHOT_DRIFT: Use the exact snapshot digest and matching dataset profile pack.', { cause })
  }
}

const refusal = z.strictObject({ status: z.literal('error'), code: z.enum(['INVALID_PROFILE', 'ASSET_SNAPSHOT_DRIFT']) })

/** @param reply - Raw Python response. Throws a profile error when validation refused the job. */
export function checkProfileReply(reply: unknown): void {
  const parsed = refusal.safeParse(reply)
  if (parsed.success) throw new ProfileError(parsed.data.code)
}

const drift = (cause?: unknown) => new ProfileError('ASSET_SNAPSHOT_DRIFT', cause)

function parseProfile(bytes: Buffer) {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const value: unknown = JSON.parse(text)
    const keys: Set<string>[] = []
    let previous = ''
    for (const [token] of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}:]/gu)) {
      if (token === '{') keys.push(new Set())
      if (token === '}') keys.pop()
      if (token === ':') {
        const key: unknown = JSON.parse(previous)
        const scope = keys.at(-1)
        if (typeof key !== 'string' || key === '__proto__' || !scope || scope.has(key)) throw new Error('Duplicate or reserved key.')
        scope.add(key)
      }
      previous = token
    }
    return profileSpec.parse(value)
  } catch (error) {
    throw new ProfileError('INVALID_PROFILE', error)
  }
}

async function readPinned(path: string, limit: number, signal: AbortSignal) {
  signal.throwIfAborted()
  if (await realpath(path) !== path) throw drift()
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw drift()
    const bytes = Buffer.alloc(stat.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      signal.throwIfAborted()
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== stat.size) throw drift()
    return bytes.subarray(0, offset)
  } finally {
    await file.close()
  }
}

function builtinIndex(size: number): AssetSnapshot {
  const files = [{ path: 'builtin.json', sha256: builtinProfileSha256, size }]
  const pack = { schemaVersion: 1, packId: 'builtin', version: '1', kind: 'dataset-profile', files } as const
  const activePacks = [{ schemaVersion: 1, packDigest: hash(encode(pack)), packId: pack.packId,
    version: pack.version, kind: pack.kind, files }] satisfies AssetSnapshot['activePacks']
  return { schemaVersion: 1, assetSnapshotDigest: hash(encode({ schemaVersion: 1, activePacks })), activePacks }
}

async function snapshotFiles(root: string, snapshot: string, pack: string, id: string, signal: AbortSignal) {
  const directory = join(root, 'snapshots', snapshot)
  const index = await readPinned(join(directory, 'snapshot.json'), 32 * 2 ** 20, signal)
  // The shared resolver checks the full index schema before this readback.
  const manifest = JSON.parse(index.toString('utf8')) as AssetSnapshot
  const entry = manifest.activePacks.find(item => item.kind === 'dataset-profile' && item.packId === pack)
    ?.files.find(file => file.path === id + '.json')
  if (!entry || manifest.assetSnapshotDigest !== snapshot || !index.equals(encode(manifest))
    || hash(encode({ schemaVersion: manifest.schemaVersion, activePacks: manifest.activePacks })) !== snapshot) throw drift()
  const bytes = await readPinned(join(directory, 'assets', pack, id + '.json'), entry.size, signal)
  if (bytes.length !== entry.size || hash(bytes) !== entry.sha256) throw drift()
  return { index, bytes, profileSha256: entry.sha256 }
}

async function writeSnapshot(root: string, snapshot: string, pack: string, id: string, index: Buffer, bytes: Buffer, signal: AbortSignal) {
  const directory = join(root, 'snapshots', snapshot)
  const assets = join(directory, 'assets', pack)
  await mkdir(assets, { recursive: true, mode: 0o700 })
  await writeFile(join(directory, 'snapshot.json'), index, { flag: 'wx', mode: 0o400, signal })
  await writeFile(join(assets, id + '.json'), bytes, { flag: 'wx', mode: 0o400, signal })
}

/** Resolve the exact snapshot on the host before creating a worker staging callback.
 * @param input - Optional tool selection fields. Omission selects the builtin snapshot.
 * @param root - Configured registry directory for explicitly selected packs.
 * @param signal - Call cancellation.
 * @returns Validated profile, optional receipt evidence and a staging callback for the Python resolver.
 */
export async function selectProfile(input: z.infer<typeof selectionSpec>, root: string | undefined, signal: AbortSignal) {
  const { success, data } = selectionSpec.safeParse(input)
  if (!success) throw drift()
  const { profileId = 'builtin', profilePack, assetSnapshotDigest } = data
  const pack = profilePack ?? 'builtin'
  const builtin = profilePack === undefined
  let temporary: string | undefined
  try {
    let snapshot: string
    let source: string
    if (builtin) {
      const bytes = await readFile(new URL('./backend-profile.json', import.meta.url), { signal })
      if (profileId !== 'builtin' || hash(bytes) !== builtinProfileSha256) throw drift()
      const manifest = builtinIndex(bytes.length)
      snapshot = manifest.assetSnapshotDigest
      if (assetSnapshotDigest !== undefined && assetSnapshotDigest !== snapshot) throw drift()
      temporary = await mkdtemp(join(await realpath(tmpdir()), 'gis-dataset-profile-'))
      source = temporary
      await writeSnapshot(source, snapshot, pack, profileId, encode(manifest), bytes, signal)
    } else {
      if (!root || !canonicalRegistry(root) || data.profileId === undefined || assetSnapshotDigest === undefined) throw drift()
      source = root
      snapshot = assetSnapshotDigest
    }
    const resolver = await AssetSnapshotResolver.open(source, snapshot)
    const selected = await resolver.resolveDatasetProfile(profileId)
    const { index, bytes, profileSha256 } = await snapshotFiles(source, snapshot, pack, profileId, signal)
    if (selected.source !== 'snapshot' || selected.assetSnapshotDigest !== snapshot || selected.sha256 !== profileSha256) throw drift()
    const profile = parseProfile(bytes)
    const identity = { profileId, profilePack: pack, assetSnapshotDigest: snapshot, profileSha256 }
    const explicit = input.profileId !== undefined || profilePack !== undefined || assetSnapshotDigest !== undefined
    const resolverBytes = await readFile(join(registry, 'host', 'resolver.py'), { signal })
    const ticket = { ...identity, builtin, resolverSha256: hash(resolverBytes), schema }
    return {
      profile,
      ticket,
      evidence: explicit ? identity : undefined,
      async stage(directory: string, stageSignal: AbortSignal) {
        await writeSnapshot(join(directory, 'profile-registry'), snapshot, pack, profileId, index, bytes, stageSignal)
        await writeFile(join(directory, 'asset_snapshot_resolver.py'), resolverBytes, { flag: 'wx', mode: 0o400, signal: stageSignal })
      },
    }
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof ProfileError) throw error
    throw drift(error)
  } finally {
    if (temporary) await rm(temporary, { recursive: true, force: true })
  }
}

/** Profile and immutable files selected for one worker invocation. */
export type SelectedProfile = Awaited<ReturnType<typeof selectProfile>>

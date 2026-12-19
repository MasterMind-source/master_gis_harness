/** Select an immutable dataset profile and stage verified bytes for the isolated adapter. */
import { createHash } from 'node:crypto'
import { runStaged, SandboxError } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { tmpdir } from 'node:os'
import { constants, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AssetSnapshot } from '@deepseek-ai/dsh-gis-asset-registry'
import { z } from 'zod'
import { profileSpec } from './profile-spec.ts'

const portableId = /^[a-z0-9][a-z0-9_-]{0,63}$/u
const digest = /^[a-f0-9]{64}$/u
const builtinBytes = readFileSync(new URL('./dataset-profile.json', import.meta.url))
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')

/** SHA-256 of the bundled DatasetProfile bytes. */
export const builtinAssetSnapshotDigest = '69f886f67d9768439b15a378845e6721437e9d3aaf258a278b00866e24dd7417'

/** Optional call fields for builtin and installed dataset profiles. */
export const profileFields = {
  profileId: { type: 'string', description: 'Root JSON asset ID, or builtin for the packaged profile.' },
  profilePack: { type: 'string', description: 'Installed dataset-profile pack ID. Requires a profile ID and digest.' },
  assetSnapshotDigest: { type: 'string', description: 'Exact immutable snapshot SHA-256. Builtin uses ' + builtinAssetSnapshotDigest },
} as const

/** Optional profile selection on the native tool. */
export const profileSelection = {
  profileId: z.string().regex(portableId).optional(),
  profilePack: z.string().regex(portableId).optional(),
  assetSnapshotDigest: z.string().regex(digest).optional(),
}

/** @param root - Deployment registry directory. @returns Whether the configured root is absolute and canonical. */
export function canonicalRegistry(root: string): boolean {
  return isAbsolute(root) && root !== '/' && resolve(root) === root
}

/** Reject an unavailable, invalid or changed profile before publishing output. */
export class ProfileError extends Error {
  constructor(readonly code: 'INVALID_PROFILE' | 'ASSET_SNAPSHOT_DRIFT', message: string, cause?: unknown) {
    super(code + ': ' + message, { cause })
  }
}

const drift = (cause?: unknown) => new ProfileError('ASSET_SNAPSHOT_DRIFT', 'Select a verified dataset profile by its exact digest.', cause)
const invalid = () => new ProfileError('INVALID_PROFILE', 'Select a dataset profile with the declared adapter fields and values.')

function decode(bytes: Buffer): unknown {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  const value: unknown = JSON.parse(text)
  const objects: Set<string>[] = []
  let last = ''
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}:]/gu)) {
    if (token === '{') objects.push(new Set())
    if (token === '}') objects.pop()
    if (token === ':') {
      const name: unknown = JSON.parse(last)
      const seen = objects.at(-1)
      if (typeof name !== 'string' || name === '__proto__' || !seen || seen.has(name)) throw invalid()
      seen.add(name)
    }
    last = token
  }
  return value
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
      if (bytesRead === 0) break
      offset += bytesRead
    }
    if (offset !== stat.size) throw drift()
    return bytes.subarray(0, offset)
  } finally {
    await file.close()
  }
}

type Selection = z.infer<z.ZodObject<typeof profileSelection>>
if (hash(builtinBytes) !== builtinAssetSnapshotDigest) throw drift()

/** Validated defaults for compatible calls. */
export const builtinSettings = profileSpec.parse(decode(builtinBytes)).settings

/** Verify the registry index and selected raw bytes before staging.
 * @param input - Tool profile selection fields.
 * @param root - Operator-configured registry root.
 * @param signal - Call cancellation and deadline.
 * @returns Validated settings, receipt identity and worker staging callback.
 */
export async function selectProfile(input: Selection, root: string | undefined, signal: AbortSignal) {
  const { profileId = 'builtin', profilePack, assetSnapshotDigest = builtinAssetSnapshotDigest } = input
  const explicit = input.profileId !== undefined || profilePack !== undefined || input.assetSnapshotDigest !== undefined
  let bytes = builtinBytes
  let profileSha256 = builtinAssetSnapshotDigest
  const artifacts = new Map<string, Buffer>()
  if (profilePack === undefined) {
    if (profileId !== 'builtin' || assetSnapshotDigest !== builtinAssetSnapshotDigest) throw drift()
  } else {
    if (!root || !canonicalRegistry(root) || !portableId.test(profilePack) || !input.profileId ||
      !portableId.test(profileId) || !input.assetSnapshotDigest || !digest.test(assetSnapshotDigest)) throw drift()
    try {
      const { AssetSnapshotResolver } = await import('@deepseek-ai/dsh-gis-asset-registry')
      const resolver = await AssetSnapshotResolver.open(root, assetSnapshotDigest)
      const selected = await resolver.resolveDatasetProfile(profileId)
      const directory = join(root, 'snapshots', assetSnapshotDigest)
      const index = await readPinned(join(directory, 'snapshot.json'), 32 * 2 ** 20, signal)
      const snapshot = JSON.parse(index.toString('utf8')) as AssetSnapshot
      const canonical = JSON.stringify({ schemaVersion: snapshot.schemaVersion, activePacks: snapshot.activePacks }) + '\n'
      const filename = profileId + '.json'
      const entry = snapshot.activePacks.find(pack => pack.kind === 'dataset-profile' && pack.packId === profilePack)
        ?.files.find(file => file.path === filename)
      if (snapshot.assetSnapshotDigest !== assetSnapshotDigest || hash(canonical) !== assetSnapshotDigest
        || !index.equals(Buffer.from(JSON.stringify(snapshot) + '\n')) || selected.source !== 'snapshot'
        || selected.assetSnapshotDigest !== assetSnapshotDigest || entry?.sha256 !== selected.sha256) throw drift()
      const relative = join('assets', profilePack, filename)
      bytes = await readPinned(join(directory, relative), 8 * 2 ** 20, signal)
      if (bytes.length !== entry.size || hash(bytes) !== selected.sha256) throw drift()
      profileSha256 = selected.sha256
      const registry = dirname(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-gis-asset-registry/package.json')))
      const staged = join('profile-registry', 'snapshots', assetSnapshotDigest)
      artifacts.set(join(staged, 'snapshot.json'), index)
      artifacts.set(join(staged, relative), bytes)
      artifacts.set('resolver.py', await readFile(join(registry, 'host', 'resolver.py'), { signal }))
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof ProfileError) throw error
      throw drift(error)
    }
  }
  const parsed = profileSpec.safeParse(decode(bytes))
  if (!parsed.success) throw invalid()
  const identity = { profileId, ...(profilePack !== undefined && { profilePack }), assetSnapshotDigest, profileSha256 }
  const ticket = { ...identity, builtinDigest: builtinAssetSnapshotDigest, schema: z.toJSONSchema(profileSpec) }
  artifacts.set('profile-ticket.json', Buffer.from(JSON.stringify(ticket)))
  if (profilePack === undefined) artifacts.set('builtin-profile.json', bytes)
  return {
    settings: parsed.data.settings,
    evidence: explicit ? identity : undefined,
    async stage(directory: string) {
      for (const [name, data] of artifacts) {
        const path = join(directory, name)
        if (dirname(path) !== directory) await mkdir(dirname(path), { recursive: true, mode: 0o700 })
        await writeFile(path, data, { flag: 'wx', mode: 0o400, signal })
      }
    },
  }
}

/** Run the isolated Python verifier for an explicit profile selection.
 * @param selected - Profile and immutable bytes verified by the host.
 * @param signal - Call cancellation and deadline.
 * @returns Resolves after the verifier accepts the same profile.
 */
export async function verifyProfile(selected: Awaited<ReturnType<typeof selectProfile>>, signal: AbortSignal): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'gis-profile-'))
  let uncertain = false
  try {
    await selected.stage(root)
    const worker = fileURLToPath(new URL('./profile_worker.py', import.meta.url))
    const reply: unknown = JSON.parse(await runStaged({
      root, worker, stdoutBytes: 4096, outputBytes: 65536,
    }, signal))
    const parsed = z.strictObject({
      status: z.enum(['ok', 'error']), code: z.enum(['ASSET_SNAPSHOT_DRIFT', 'INVALID_PROFILE']).optional(),
    }).safeParse(reply)
    if (!parsed.success || parsed.data.status !== 'ok') {
      if (parsed.success && parsed.data.code === 'INVALID_PROFILE') throw invalid()
      throw drift()
    }
  } catch (error) {
    uncertain = SandboxError.requiresInspection(error)
    throw error
  } finally {
    if (!uncertain) await rm(root, { recursive: true, force: true })
  }
}

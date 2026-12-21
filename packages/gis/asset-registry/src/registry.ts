/** Lifecycle for installed packs and immutable snapshots shared with GIS workers. */
import { randomUUID } from 'node:crypto'
import { mkdir, readdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { AssetRegistryError } from './errors.ts'
import { indexAssets, manifestId, parseAsset } from './manifests.ts'
import { sanitizeAsset } from './sanitize.ts'
import {
  encode, fields, fileLimit, isDigest, isPackId, isVersion, packIndex, packLimit, parseInput, parsePack,
  sha256, snapshotIndex,
} from './validation.ts'
import {
  ensureDirectory, entry, publish, readBytes, readCanonical, readSnapshot, removeTree, requireDirectory, stageTree,
  syncDirectory, walkTree, withRegistryLock, writeAtomic, writeSealed,
} from './storage.ts'
import type {
  ActiveAssetSnapshot, AssetFile, AssetGeneration, AssetPack, AssetPackInput, AssetSnapshot, ListedAssetPack,
  AssetRegistryInventory, UninstallOptions,
} from './types.ts'

interface Revision {
  readonly generation: number
  readonly assetSnapshotDigest: string
  readonly previousSnapshotDigest: string | null
  readonly previousRevisionDigest: string | null
}

interface PackSource {
  readonly pack: AssetPack
  readonly payload: string
}

const revisionLimit = 1024
const packIndexLimit = 256 * 1024

function parseRevision(value: unknown): Revision {
  if (!fields(value, ['generation', 'assetSnapshotDigest', 'previousSnapshotDigest', 'previousRevisionDigest'])
    || typeof value.generation !== 'number' || !Number.isSafeInteger(value.generation) || value.generation < 0
    || !isDigest(value.assetSnapshotDigest)) {
    throw new Error('Invalid activation revision.')
  }
  const { generation, assetSnapshotDigest, previousSnapshotDigest, previousRevisionDigest } = value
  if (!(previousSnapshotDigest === null || isDigest(previousSnapshotDigest))
    || !(previousRevisionDigest === null || isDigest(previousRevisionDigest))
    || (previousSnapshotDigest === null) !== (generation === 0)
    || (previousRevisionDigest === null) !== (generation === 0)) throw new Error('Invalid activation predecessor.')
  return { generation, assetSnapshotDigest, previousSnapshotDigest, previousRevisionDigest }
}

function packDirectoryName(pack: AssetPack): string {
  return `${pack.version}-${pack.packDigest}`
}

async function writePayload(root: string, path: string, bytes: Uint8Array): Promise<void> {
  const file = join(root, path)
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  await writeSealed(file, bytes)
}

async function verifyPayload(
  { pack, payload }: PackSource,
  copy?: (path: string, bytes: Buffer) => Promise<void>,
): Promise<void> {
  const files = new Map(pack.files.map(file => [file.path, file]))
  try {
    await walkTree(payload, [...files.keys()], async (path) => {
      const file = files.get(path)
      if (file === undefined) {
        throw new AssetRegistryError('INTEGRITY_ERROR', 'Asset path is missing from the pack index.', path)
      }
      const bytes = await readBytes(join(payload, path), file.size, path)
      if (bytes.length !== file.size || sha256(bytes) !== file.sha256) {
        throw new AssetRegistryError('INTEGRITY_ERROR', 'Asset file size or SHA-256 differs.', path)
      }
      if (copy) {
        try {
          await copy(path, bytes)
        } catch (error) {
          throw new AssetRegistryError('IO_ERROR', 'Cannot write the snapshot asset.', path, { cause: error })
        }
      }
    })
  } catch (error) {
    if (error instanceof AssetRegistryError && (error.code === 'INTEGRITY_ERROR' || error.code === 'IO_ERROR')) throw error
    throw new AssetRegistryError('INTEGRITY_ERROR', 'Asset payload failed verification.',
      undefined, { cause: error })
  }
}

/** Local GIS asset registry over a single private POSIX filesystem root. */
export class AssetRegistry {
  readonly #root: string
  #queue = Promise.resolve()

  /** @param root - Dedicated owner-controlled registry directory. */
  constructor(root: string) {
    this.#root = resolve(root)
  }

  /**
   * Admit a complete pack and return its immutable index. An identical reinstall verifies the stored copy.
   * @param input - Pack metadata, source directory and exact file list.
   * @returns The installed pack index.
   */
  async installPack(input: AssetPackInput): Promise<AssetPack> {
    const { packId, version, kind, sourceDirectory, files } = parseInput(input)
    const manifestKind = kind === 'dataset-profile' || kind === 'recipe' ? kind : undefined
    const manifests = manifestKind ? new Set(files.filter(path => manifestId(path) !== undefined)) : undefined
    if (manifests?.size === 0) throw new AssetRegistryError('INVALID_SCHEMA', 'Declare at least one root JSON manifest.')
    return this.#exclusive(async () => {
      const source = resolve(sourceDirectory)
      await requireDirectory(source)
      const contents = new Map<string, Buffer>()
      let total = 0
      await walkTree(source, files, async (path) => {
        const bytes = await readBytes(join(source, path), fileLimit, path)
        total += bytes.length
        if (total > packLimit) throw new AssetRegistryError('PACK_LIMIT', 'Pack exceeds its total byte limit.')
        await sanitizeAsset(path, bytes)
        if (manifestKind && manifests?.has(path)) parseAsset(manifestKind, bytes, path)
        contents.set(path, bytes)
      })
      const index: AssetFile[] = files.map((path) => {
        const bytes = contents.get(path)
        if (bytes === undefined) {
          throw new AssetRegistryError('INVALID_PACK', 'A declared asset file is missing from the import.', path)
        }
        return { path, sha256: sha256(bytes), size: bytes.length }
      })
      const pack = packIndex(packId, version, kind, index)
      const installed = this.#select(await this.#installed(packId), version)
      if (installed) {
        if (pack.packDigest !== installed.pack.packDigest) {
          throw new AssetRegistryError('VERSION_CONFLICT', 'This installed version has different content.')
        }
        await verifyPayload(installed)
        await syncDirectory(join(this.#root, 'packs', packId))
        return installed.pack
      }
      // Preserve version identity even when rollback made an uninstalled version active again.
      const active = (await this.#active()).snapshot.activePacks.find(item => item.packId === packId && item.version === version)
      if (active && active.packDigest !== pack.packDigest) {
        throw new AssetRegistryError('VERSION_CONFLICT', 'This active version has different content.')
      }
      const parent = join(this.#root, 'packs', packId)
      await ensureDirectory(parent)
      await stageTree(join(parent, packDirectoryName(pack)), async (stage) => {
        for (const [path, bytes] of contents) await writePayload(join(stage, 'files'), path, bytes)
        await writeSealed(join(stage, 'pack.json'), encode(pack))
      })
      return pack
    })
  }

  /**
   * Select an installed version for a pack ID and publish the new active set.
   * @param packId - Pack ID.
   * @param versionOrDigest - Full pack SHA-256. Interactive calls without a snapshot pin also accept a version.
   * @param expectedSnapshot - Approved active digest checked under the writer lock for workflow calls.
   * @returns The committed snapshot and generation.
   */
  async activatePack(packId: string, versionOrDigest: string, expectedSnapshot?: string): Promise<ActiveAssetSnapshot> {
    if (expectedSnapshot !== undefined && !isDigest(versionOrDigest)) {
      throw new AssetRegistryError('INVALID_PACK', 'Workflow activation requires the 64-character lowercase SHA-256 packDigest in selector.')
    }
    this.#validateSelection(packId, versionOrDigest)
    return this.#exclusive(async () => {
      const { revision, snapshot } = await this.#active()
      this.#checkSnapshot(snapshot.assetSnapshotDigest, expectedSnapshot)
      const installed = await this.#installed(packId)
      const source = expectedSnapshot === undefined ? this.#select(installed, versionOrDigest)
        : installed.find(({ pack }) => pack.packDigest === versionOrDigest)
      if (!source) throw new AssetRegistryError('NOT_FOUND', 'Installed pack version was not found.')
      const sources = (await this.#snapshotSources(snapshot)).filter(item => item.pack.packId !== packId)
      const next = await this.#materialize([...sources, source])
      if (next.assetSnapshotDigest === snapshot.assetSnapshotDigest) return this.#view(revision, snapshot)
      return this.#advance(revision, next)
    })
  }

  /**
   * Remove a pack ID from the active set. Repeated deactivation keeps the same generation.
   * @param packId - Pack ID.
   * @param expectedDigest - Refuse if a different version is active.
   * @returns The committed snapshot and generation.
   */
  async deactivatePack(packId: string, expectedDigest?: string): Promise<ActiveAssetSnapshot> {
    this.#validateSelection(packId)
    if (expectedDigest !== undefined && !isDigest(expectedDigest)) {
      throw new AssetRegistryError('INVALID_PACK', 'Use a full pack SHA-256.')
    }
    return this.#exclusive(async () => {
      const { revision, snapshot } = await this.#active()
      const active = snapshot.activePacks.find(pack => pack.packId === packId)
      if (active && expectedDigest !== undefined && active.packDigest !== expectedDigest) {
        throw new AssetRegistryError('STALE_PACK', 'The active version changed. Refresh the inventory.')
      }
      return this.#deactivate(revision, snapshot, packId)
    })
  }

  /**
   * Publish a verified historical snapshot as the next generation.
   * @param targetGenerationOrDigest - Earlier committed generation or digest. Omission selects the immediate predecessor.
   * @param expectedSnapshot - Approved digest. Workflow calls require an explicit target.
   * @returns The committed snapshot and its new generation.
   */
  async rollback(targetGenerationOrDigest?: number | string, expectedSnapshot?: string): Promise<ActiveAssetSnapshot> {
    if (expectedSnapshot !== undefined && targetGenerationOrDigest === undefined) {
      throw new AssetRegistryError('INVALID_PACK', 'Specify the approved rollback generation or digest.')
    }
    if (targetGenerationOrDigest !== undefined
      && !(isDigest(targetGenerationOrDigest)
        || (Number.isSafeInteger(targetGenerationOrDigest) && targetGenerationOrDigest >= 0))) {
      throw new AssetRegistryError('INVALID_PACK', 'Use a committed generation or a full snapshot SHA-256.')
    }
    return this.#exclusive(async () => {
      const revision = await this.#activeRevision()
      this.#checkSnapshot(revision.assetSnapshotDigest, expectedSnapshot)
      let target = await this.#previous(revision)
      while (target) {
        if (targetGenerationOrDigest === undefined || targetGenerationOrDigest === target.generation
          || targetGenerationOrDigest === target.assetSnapshotDigest) {
          const snapshot = await this.#readSnapshot(target.assetSnapshotDigest)
          indexAssets(snapshot.activePacks)
          await this.#verifySnapshotPayload(snapshot)
          return this.#advance(revision, snapshot)
        }
        target = await this.#previous(target)
      }
      throw new AssetRegistryError('NOT_FOUND', 'The requested prior activation was not found.')
    })
  }

  /**
   * Remove installed payloads and, with explicit consent, first publish their deactivation.
   * Historical snapshots retain their independent copies. Repeating an already applied removal succeeds.
   * @param packId - Pack ID.
   * @param versionOrDigest - Exact version or full SHA-256. Omission selects all installed versions and any active copy.
   * @param options - Optional explicit deactivation consent.
   */
  async uninstallPack(packId: string, versionOrDigest?: string, options?: UninstallOptions): Promise<void> {
    this.#validateSelection(packId, versionOrDigest)
    return this.#exclusive(async () => {
      const installed = await this.#installed(packId)
      const selected = this.#select(installed, versionOrDigest)
      const { revision, snapshot } = await this.#active()
      const active = snapshot.activePacks.find(pack => pack.packId === packId)
      if (active && (versionOrDigest === undefined || active.version === versionOrDigest || active.packDigest === versionOrDigest)) {
        if (options?.forceDeactivate !== true) throw new AssetRegistryError('ACTIVE_PACK', 'Deactivate this pack or explicitly force deactivation.')
        await this.#deactivate(revision, snapshot, packId)
      }
      if (versionOrDigest === undefined ? installed.length === 0 : !selected) return
      const parent = join(this.#root, 'packs', packId)
      const target = selected ? join(parent, packDirectoryName(selected.pack)) : parent
      // Moving a sealed directory within its parent does not require changing its '..' entry.
      const trash = join(dirname(target), `.trash-${randomUUID()}`)
      await publish(target, trash)
      try {
        await removeTree(trash)
        await syncDirectory(dirname(trash))
      } catch (error) {
        throw new AssetRegistryError('CLEANUP_FAILED', 'Uninstall committed. The private trash entry still needs cleanup.',
          undefined, { cause: error })
      }
    })
  }

  /**
   * List installed versions and any active version restored directly from snapshot storage.
   * @returns Verified pack indexes with installation and activation flags.
   */
  async listPacks(): Promise<readonly ListedAssetPack[]> {
    return (await this.inventory()).packs
  }

  /**
   * Read the installed and active sets at the same generation.
   * @param historyLimit - Maximum number of prior generations to include, newest first.
   * @returns Pack inventory, active snapshot and requested history captured under the same registry lock.
   */
  async inventory(historyLimit: number = 0): Promise<AssetRegistryInventory> {
    return this.#exclusive(async () => {
      const { revision, snapshot } = await this.#active()
      const active = new Set(snapshot.activePacks.map(pack => pack.packDigest))
      const installed = new Set<string>()
      const result: ListedAssetPack[] = []
      for (const packId of (await readdir(join(this.#root, 'packs'))).sort()) {
        if (packId.startsWith('.trash-')) continue
        if (!isPackId(packId)) throw new AssetRegistryError('INTEGRITY_ERROR', 'Invalid installed pack directory.')
        for (const { pack } of await this.#installed(packId)) {
          installed.add(pack.packDigest)
          result.push({ ...pack, installed: true, active: active.has(pack.packDigest) })
        }
      }
      for (const pack of snapshot.activePacks) {
        if (!installed.has(pack.packDigest)) result.push({ ...pack, installed: false, active: true })
      }
      const history: AssetGeneration[] = []
      let prior = revision
      while (history.length < historyLimit) {
        const previous = await this.#previous(prior)
        if (!previous) break
        const { generation, assetSnapshotDigest } = previous
        history.push({ generation, assetSnapshotDigest })
        prior = previous
      }
      return { packs: result, snapshot: this.#view(revision, snapshot), history }
    })
  }

  /**
   * Pin the active generation for subsequent asset reads.
   * @returns The current generation and its verified snapshot index.
   */
  async getActiveSnapshot(): Promise<ActiveAssetSnapshot> {
    return this.#exclusive(async () => {
      const { revision, snapshot } = await this.#active()
      return this.#view(revision, snapshot)
    })
  }

  /**
   * Verify a snapshot index, its entire file tree and every recorded SHA-256.
   * @param digest - Snapshot digest. Omission selects the active generation.
   * @returns The verified snapshot index.
   */
  async verifySnapshot(digest?: string): Promise<AssetSnapshot> {
    if (digest !== undefined && !isDigest(digest)) throw new AssetRegistryError('INVALID_PACK', 'Use a full snapshot SHA-256.')
    return this.#exclusive(async () => {
      let snapshot: AssetSnapshot
      if (digest === undefined) {
        snapshot = (await this.#active()).snapshot
      } else {
        if (!await entry(this.#snapshotDirectory(digest))) throw new AssetRegistryError('NOT_FOUND', 'Snapshot was not found.')
        snapshot = await this.#readSnapshot(digest)
      }
      await this.#verifySnapshotPayload(snapshot)
      return snapshot
    })
  }

  #checkSnapshot(active: string, expected?: string): void {
    if (expected !== undefined && active !== expected) {
      throw new AssetRegistryError('ASSET_SNAPSHOT_DRIFT', 'Active assets changed. Review and approve the new snapshot.')
    }
  }

  #validateSelection(packId: string, selector?: string): void {
    if (!isPackId(packId) || (selector !== undefined && !isVersion(selector) && !isDigest(selector))) {
      throw new AssetRegistryError('INVALID_PACK', 'Use a valid pack ID and an exact version or SHA-256.')
    }
  }

  async #exclusive<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.#queue
    const { promise, resolve: release } = Promise.withResolvers<void>()
    this.#queue = promise
    await previous
    try {
      const created = await mkdir(this.#root, { recursive: true, mode: 0o700 })
      await requireDirectory(this.#root)
      if (created !== undefined) {
        for (let path = this.#root; path !== created; path = dirname(path)) await syncDirectory(dirname(path))
      }
      await syncDirectory(dirname(created ?? this.#root))
      return await withRegistryLock(join(this.#root, '.registry.lock'), async () => {
        for (const name of ['packs', 'snapshots', 'history']) await ensureDirectory(join(this.#root, name))
        return operation()
      })
    } catch (error) {
      if (error instanceof AssetRegistryError) throw error
      throw new AssetRegistryError('IO_ERROR', 'The asset registry could not complete the filesystem operation.',
        undefined, { cause: error })
    } finally {
      release()
    }
  }

  async #installed(packId: string): Promise<PackSource[]> {
    const directory = join(this.#root, 'packs', packId)
    if (!await entry(directory)) return []
    await requireDirectory(directory)
    const packs: PackSource[] = []
    for (const name of (await readdir(directory)).sort()) {
      if (name.startsWith('.stage-') || name.startsWith('.trash-')) continue
      const path = join(directory, name)
      await requireDirectory(path)
      const pack = await readCanonical(join(path, 'pack.json'), packIndexLimit, parsePack)
      if (pack.packId !== packId || packDirectoryName(pack) !== name) {
        throw new AssetRegistryError('INTEGRITY_ERROR', 'Installed pack is stored under the wrong identity.')
      }
      packs.push({ pack, payload: join(path, 'files') })
    }
    return packs
  }

  #select(sources: readonly PackSource[], selector: string | undefined): PackSource | undefined {
    return sources.find(({ pack }) => pack.version === selector || pack.packDigest === selector)
  }

  #snapshotDirectory(digest: string): string {
    return join(this.#root, 'snapshots', digest)
  }

  async #snapshotSources(snapshot: AssetSnapshot): Promise<PackSource[]> {
    const assets = join(this.#snapshotDirectory(snapshot.assetSnapshotDigest), 'assets')
    if (!(await entry(assets))?.isDirectory()) {
      throw new AssetRegistryError('INTEGRITY_ERROR', 'Missing or invalid snapshot assets directory.')
    }
    return snapshot.activePacks.map(pack => ({ pack, payload: join(assets, pack.packId) }))
  }

  #readSnapshot(digest: string): Promise<AssetSnapshot> {
    return readSnapshot(this.#root, digest)
  }

  async #verifySnapshotPayload(snapshot: AssetSnapshot): Promise<void> {
    const directory = this.#snapshotDirectory(snapshot.assetSnapshotDigest)
    const folder = join(directory, 'assets')
    if (!(await entry(folder))?.isDirectory() || (await readdir(directory)).sort().join('/') !== 'assets/snapshot.json'
      || (await readdir(folder)).sort().join('/') !== snapshot.activePacks.map(pack => pack.packId).join('/')) {
      throw new AssetRegistryError('INTEGRITY_ERROR', 'Snapshot has missing or unexpected entries.')
    }
    for (const source of await this.#snapshotSources(snapshot)) await verifyPayload(source)
  }

  async #materialize(sources: readonly PackSource[]): Promise<AssetSnapshot> {
    const snapshot = snapshotIndex(sources.map(source => source.pack))
    indexAssets(snapshot.activePacks)
    const target = this.#snapshotDirectory(snapshot.assetSnapshotDigest)
    if (await entry(target)) {
      await this.#verifySnapshotPayload(await this.#readSnapshot(snapshot.assetSnapshotDigest))
      for (const source of sources) await verifyPayload(source)
      await syncDirectory(dirname(target))
      return snapshot
    }
    await stageTree(target, async (stage) => {
      const assets = join(stage, 'assets')
      await mkdir(assets, { mode: 0o700 })
      for (const source of sources) {
        await verifyPayload(source, (path, bytes) => writePayload(join(assets, source.pack.packId), path, bytes))
      }
      await writeSealed(join(stage, 'snapshot.json'), encode(snapshot))
    })
    return snapshot
  }

  #view(revision: Revision, snapshot: AssetSnapshot): ActiveAssetSnapshot {
    return { ...snapshot, generation: revision.generation, previousSnapshotDigest: revision.previousSnapshotDigest }
  }

  async #active(): Promise<{ revision: Revision; snapshot: AssetSnapshot }> {
    const revision = await this.#activeRevision()
    return { revision, snapshot: await this.#readSnapshot(revision.assetSnapshotDigest) }
  }

  async #activeRevision(): Promise<Revision> {
    const pointer = join(this.#root, 'active.json')
    if (!await entry(pointer)) {
      const snapshot = await this.#materialize([])
      const revision = this.#revision(snapshot)
      const initial = `${sha256(encode(revision))}.json`
      const history = await readdir(join(this.#root, 'history'))
      if (history.some(name => name !== initial && !name.startsWith('.tmp-'))) {
        throw new AssetRegistryError('INTEGRITY_ERROR', 'The active pointer is missing from an initialized registry.')
      }
      await this.#commit(revision)
      return revision
    }
    const revision = await readCanonical(pointer, revisionLimit, parseRevision)
    await this.#readRevision(sha256(encode(revision)))
    return revision
  }

  async #previous(revision: Revision): Promise<Revision | undefined> {
    if (revision.previousRevisionDigest === null) return
    const previous = await this.#readRevision(revision.previousRevisionDigest)
    if (previous.generation !== revision.generation - 1 || previous.assetSnapshotDigest !== revision.previousSnapshotDigest) {
      throw new AssetRegistryError('INTEGRITY_ERROR', 'Activation history is discontinuous.')
    }
    return previous
  }

  async #readRevision(digest: string): Promise<Revision> {
    const revision = await readCanonical(join(this.#root, 'history', `${digest}.json`), revisionLimit, parseRevision)
    if (sha256(encode(revision)) !== digest) throw new AssetRegistryError('INTEGRITY_ERROR', 'Activation revision digest differs.')
    return revision
  }

  #revision(snapshot: AssetSnapshot, previous?: Revision): Revision {
    const generation = previous === undefined ? 0 : previous.generation + 1
    if (!Number.isSafeInteger(generation)) throw new AssetRegistryError('PACK_LIMIT', 'Activation generation is exhausted.')
    return {
      generation, assetSnapshotDigest: snapshot.assetSnapshotDigest,
      previousSnapshotDigest: previous?.assetSnapshotDigest ?? null,
      previousRevisionDigest: previous ? sha256(encode(previous)) : null,
    }
  }

  async #commit(revision: Revision): Promise<void> {
    const digest = sha256(encode(revision))
    const history = join(this.#root, 'history', `${digest}.json`)
    if (await entry(history)) {
      await this.#readRevision(digest)
      await syncDirectory(dirname(history))
    } else {
      await writeAtomic(history, revision)
    }
    await writeAtomic(join(this.#root, 'active.json'), revision)
  }

  async #advance(previous: Revision, snapshot: AssetSnapshot): Promise<ActiveAssetSnapshot> {
    const revision = this.#revision(snapshot, previous)
    await this.#commit(revision)
    return this.#view(revision, snapshot)
  }

  async #deactivate(revision: Revision, snapshot: AssetSnapshot, packId: string): Promise<ActiveAssetSnapshot> {
    const sources = (await this.#snapshotSources(snapshot)).filter(source => source.pack.packId !== packId)
    if (sources.length === snapshot.activePacks.length) return this.#view(revision, snapshot)
    return this.#advance(revision, await this.#materialize(sources))
  }
}

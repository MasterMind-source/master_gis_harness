/** Cordis service and native tools for the local GIS asset registry. */
import type { Context } from '@deepseek-ai/cordis'
import { emitReceiptV2, receiptV2Fields } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import schema from '@deepseek-ai/schemastery'
import { realpath } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { AssetRegistryError } from './errors.ts'
import { AssetRegistry } from './registry.ts'
import { AssetSnapshotResolver, type AssetManifestSummaries, type BuiltinAssets } from './resolver.ts'
import { isDigest, isPackId, isPathSegment, isVersion, parseInput } from './validation.ts'
import { requireDirectory } from './storage.ts'
import type {
  ActiveAssetSnapshot, AssetGeneration, AssetInventoryView, AssetOperation, AssetPack, AssetPackInput, AssetPackInspection,
  AssetPackSummary,
} from './types.ts'

/** Deployment-controlled registry, import staging area and builtin manifest. */
export interface Config {
  /** Private registry root. */
  readonly root: string
  /** Existing operator-controlled directory containing local import subdirectories. */
  readonly importRoot: string
  /** Trusted builtins shared with workers. */
  readonly builtins?: BuiltinAssets
}

const builtin = schema.object({ path: schema.string().required(), sha256: schema.string().required() })

/** Cordis configuration fields. */
export const Config: schema<Config> = schema.object({
  root: schema.string().required(),
  importRoot: schema.string().required(),
  builtins: schema.object({ profiles: schema.dict(builtin), recipes: schema.dict(builtin) }),
})

/** Canonical V8 plugin ID. */
export const name = 'gis-asset-registry'

/** Native tool registry dependency. */
export const inject = ['tools']

function absolute(path: string): boolean {
  return isAbsolute(path) && path === resolve(path) && !path.includes('\0')
}

function within(parent: string, path: string): boolean {
  const difference = relative(parent, path)
  return difference !== '..' && !difference.startsWith(`..${sep}`) && !isAbsolute(difference)
}

type ToolInventory = AssetManifestSummaries & AssetGeneration & {
  activePackCount: number
  installedPackCount: number
  profileCount: number
  recipeCount: number
  integrityVerified: boolean
  packs: AssetInventoryView['packs'][number][]
}

const inspectionByteLimit = 2048
const inspectionFileTypeLimit = 12

/** Host service exposing the registry writer and snapshot-pinned reads. */
export class GisAssetRegistry extends TypertRemoteService {
  /** Local writer API for trusted host consumers. */
  readonly registry: AssetRegistry

  /** @param ctx - Owning Cordis plugin context.
   * @param config - Deployment-controlled filesystem configuration.
   */
  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'gisAssetRegistry')
    this.registry = new AssetRegistry(config.root)
  }

  /** Import declared entries from a staged operator-owned local directory.
   * @param input - Pack declaration with an import-root-relative directory.
   * @returns The installed pack index.
   */
  async install(input: AssetPackInput): Promise<AssetPack> {
    const declared = parseInput(input)
    const parts = declared.sourceDirectory.split('/')
    if (!parts.every(isPathSegment)) throw new AssetRegistryError('INVALID_PATH', 'Use a relative import subdirectory.')
    let sourceDirectory = this.config.importRoot
    try {
      if (await realpath(sourceDirectory) !== sourceDirectory) throw new Error('Import root changed.')
      for (const part of parts) {
        sourceDirectory = join(sourceDirectory, part)
        await requireDirectory(sourceDirectory)
      }
    } catch (error) {
      throw new AssetRegistryError('INVALID_PATH', 'Use an existing import directory without links.', undefined, { cause: error })
    }
    return this.registry.installPack({ ...declared, sourceDirectory })
  }

  /**
   * Read installed versions and activation history under one registry lock.
   * @returns The active snapshot, pack summaries and up to 50 prior committed generations.
   */
  @Remote
  listInventory(): Promise<AssetOperation<AssetInventoryView>> {
    return operation(async () => {
      const { snapshot, packs, history } = await this.registry.inventory(50)
      return { ...generationOf(snapshot), history,
        packs: packs.map(pack => ({ ...summarize(pack), installed: pack.installed, active: pack.active })) }
    })
  }

  /**
   * Inspect one pack index for an owner Peer with a live Session.
   * @param sessionId - Session resource authorizing the read.
   * @param packId - Pack ID.
   * @param selector - Exact version or pack SHA-256.
   * @returns Up to 2 KiB of JSON, including at most 12 file types. `pinned`
   *   indicates membership in the returned snapshot digest.
   */
  @Remote({ resources: { session: (sessionId: SessionId) => sessionId } })
  async inspectPack(sessionId: SessionId, packId: string, selector: string): Promise<AssetOperation<AssetPackInspection>> {
    const unavailable = { ok: false, code: 'NOT_FOUND', message: 'Open an available Session as the owner.' } as const
    const peer = this.ctx.invocation?.peer
    if (peer?.principal.kind !== 'owner') return unavailable
    const peerAborted = () => peer.signal.aborted
    if (peerAborted()) return unavailable
    const session = this.ctx.get('sessions')?.get(sessionId)
    if (session === undefined) return unavailable
    if (!isPackId(packId) || (!isDigest(selector) && !isVersion(selector))) {
      return { ok: false, code: 'INVALID_PACK', message: 'Select a pack ID and an exact version or digest.' }
    }

    try {
      const { snapshot, packs } = await this.registry.inventory()
      if (peerAborted() || this.ctx.get('sessions')?.get(sessionId) !== session) return unavailable
      const pack = packs.find(pack => pack.packId === packId && (pack.version === selector || pack.packDigest === selector))
      if (!pack) return { ok: false, code: 'NOT_FOUND', message: 'The selected asset pack is unavailable.' }

      const result: AssetOperation<AssetPackInspection> = { ok: true, value: {
        ...summarize(pack), installed: pack.installed, pinned: pack.active,
        assetSnapshotDigest: snapshot.assetSnapshotDigest,
        manifest: {
          schemaVersion: pack.schemaVersion,
          totalBytes: pack.files.reduce((bytes, file) => bytes + file.size, 0),
          fileTypes: [...new Set(pack.files.map(file => extname(file.path).toLowerCase()))].sort()
            .slice(0, inspectionFileTypeLimit),
        },
      } }
      if (Buffer.byteLength(JSON.stringify(result)) > inspectionByteLimit) {
        return { ok: false, code: 'PACK_LIMIT', message: 'The asset pack summary exceeds the inspection limit.' }
      }
      return result
    } catch (error) {
      const code = error instanceof AssetRegistryError ? error.code : 'IO_ERROR'
      return { ok: false, code, message: 'Asset pack inspection failed. Check the registry status.' }
    }
  }

  /**
   * Install an operator-staged data pack through the Host sanitizer.
   * @param input - Manifest with a staging-root-relative directory and exact file list.
   * @returns The installed pack summary or the admission refusal.
   */
  @Remote
  installPack(input: AssetPackInput): Promise<AssetOperation<AssetPackSummary>> {
    return operation(async () => summarize(await this.install(input)))
  }

  /**
   * Publish a verified installed version in the active snapshot.
   * @param packId - Pack ID.
   * @param selector - Exact installed version or full pack digest.
   * @returns The resulting generation and digest, or a refusal.
   */
  @Remote
  activatePack(packId: string, selector: string): Promise<AssetOperation<AssetGeneration>> {
    return operation(async () => generationOf(await this.registry.activatePack(packId, selector)))
  }

  /**
   * Remove the displayed version from the active set if its digest still matches.
   * @param packId - Pack ID.
   * @param expectedDigest - Full digest of the active version shown to the caller.
   * @returns The resulting generation and digest, or a refusal if another version is active.
   */
  @Remote
  deactivatePack(packId: string, expectedDigest: string): Promise<AssetOperation<AssetGeneration>> {
    return operation(async () => generationOf(await this.registry.deactivatePack(packId, expectedDigest)))
  }

  /**
   * Restore a verified historical snapshot as a new generation.
   * @param target - Prior committed generation or full snapshot digest.
   * @returns The new generation and restored digest after content verification, or a refusal.
   */
  @Remote
  rollbackSnapshot(target: number | string): Promise<AssetOperation<AssetGeneration>> {
    return operation(async () => generationOf(await this.registry.rollback(target)))
  }

  /**
   * Remove the confirmed version while retaining historical snapshot data.
   * @param packId - Pack ID.
   * @param packDigest - Exact pack digest confirmed by the caller.
   * @param forceDeactivate - Consent to deactivate this exact version if it is active.
   * @returns Confirmation that the selected version was removed, or a refusal.
   */
  @Remote
  uninstallPack(packId: string, packDigest: string, forceDeactivate: boolean): Promise<AssetOperation<{ removed: true }>> {
    return operation(async () => {
      if (!isDigest(packDigest)) throw new AssetRegistryError('INVALID_PACK', 'Use a full pack SHA-256.')
      await this.registry.uninstallPack(packId, packDigest, { forceDeactivate })
      return { removed: true }
    })
  }

  /**
   * Check the selected snapshot index and every file against their recorded digests.
   * @param digest - Full digest of the snapshot to verify.
   * @returns The digest and active-pack count after checking the complete tree, or a refusal.
   */
  @Remote
  verifySnapshot(digest: string): Promise<AssetOperation<{ assetSnapshotDigest: string; activePackCount: number }>> {
    return operation(async () => {
      const snapshot = await this.registry.verifySnapshot(digest)
      return { assetSnapshotDigest: snapshot.assetSnapshotDigest, activePackCount: snapshot.activePacks.length }
    })
  }

  /** Open an immutable snapshot for a query or worker invocation.
   * @param digest - Pinned snapshot SHA-256.
   * @returns The resolver with the deployment's builtin manifest.
   */
  openSnapshot(digest: string): Promise<AssetSnapshotResolver> {
    return AssetSnapshotResolver.open(this.config.root, digest, this.config.builtins)
  }

  /** List packs and verified profile and recipe summaries at one generation.
   * @param verify - Whether to verify the complete snapshot tree.
   * @returns Registry inventory and resolved manifest summaries.
   */
  async list(verify: boolean): Promise<ToolInventory> {
    const { snapshot, packs } = await this.registry.inventory()
    const { assetSnapshotDigest } = snapshot
    if (verify) await this.registry.verifySnapshot(assetSnapshotDigest)
    const resolver = await this.openSnapshot(assetSnapshotDigest)
    const { profiles, recipes } = await resolver.summaries()
    return {
      ...activation(snapshot),
      installedPackCount: packs.filter(pack => pack.installed).length,
      profileCount: profiles.length,
      recipeCount: recipes.length,
      integrityVerified: verify,
      packs: packs.map(({ packId, version, kind, packDigest, installed, active, files }) =>
        ({ packId, version, kind, packDigest, installed, active, fileCount: files.length })),
      profiles,
      recipes,
    }
  }
}

function generationOf({ generation, assetSnapshotDigest }: ActiveAssetSnapshot): AssetGeneration {
  return { generation, assetSnapshotDigest }
}

function summarize({ packId, version, kind, packDigest, files }: AssetPack): AssetPackSummary {
  return { packId, version, kind, packDigest, fileCount: files.length }
}

async function operation<T>(run: () => Promise<T>): Promise<AssetOperation<T>> {
  try {
    return { ok: true, value: await run() }
  } catch (error) {
    if (!(error instanceof AssetRegistryError)) throw error
    const { code, message, path } = error
    return { ok: false, code, message, ...(path === undefined ? {} : { path }) }
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Local GIS asset registry and pinned snapshot access. */
    gisAssetRegistry: GisAssetRegistry
  }
}

const version = '0.2.2-rc.1'
const output = {
  schema: {
    type: 'object', additionalProperties: true, properties: {
      ...receiptV2Fields,
      success: { type: 'boolean', const: true, required: true },
      plugin: { type: 'string', const: name, required: true },
      pluginVersion: { type: 'string', const: version, required: true },
      tool: { type: 'string', required: true },
      callId: { type: 'string', required: true },
      sessionId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
    },
  },
  render: (_args: unknown, value: object) => [{ type: 'text' as const, text: JSON.stringify(value) }],
} as const

function activation(snapshot: ActiveAssetSnapshot) {
  return {
    generation: snapshot.generation,
    assetSnapshotDigest: snapshot.assetSnapshotDigest,
    activePackCount: snapshot.activePacks.length,
  }
}

function workflowPin(exec: ToolRunContext): string | undefined {
  if (!exec.toolSet || !('gisWorkflow' in exec.toolSet)) return
  const workflow = exec.toolSet.gisWorkflow
  if (!workflow || typeof workflow !== 'object' || !('assetSnapshotDigest' in workflow)
    || !isDigest(workflow.assetSnapshotDigest)) {
    throw new AssetRegistryError('ASSET_SNAPSHOT_DRIFT', 'Approve a pinned snapshot before changing active assets.')
  }
  return workflow.assetSnapshotDigest
}

function mutation(snapshot: ActiveAssetSnapshot, beforeSnapshotDigest?: string) {
  return {
    ...activation(snapshot),
    ...(beforeSnapshotDigest !== undefined && { beforeSnapshotDigest, afterSnapshotDigest: snapshot.assetSnapshotDigest }),
  }
}

async function receipt<T extends object>(exec: ToolRunContext, operation: () => Promise<T>) {
  exec.signal.throwIfAborted()
  let readback: T
  try {
    readback = await operation()
  } catch (error) {
    if (!(error instanceof AssetRegistryError)) throw error
    const message = error.path === undefined ? error.message : `${error.message} (${error.path})`
    throw new HarnessError(message, error.code, { cause: error })
  }
  const identity = {
    success: true, plugin: name, pluginVersion: version, tool: exec.name,
    callId: exec.callId, sessionId: exec.agent?.session.id ?? null,
  } as const
  return emitReceiptV2({ ...identity, ...readback })
}

const packId = { type: 'string', required: true, description: 'Lowercase asset pack ID.' } as const
const selector = { type: 'string', description: 'Exact installed version or full pack SHA-256.' } as const

/** Mount the host service and register its five reversible native tools.
 * @param ctx - Cordis context with the native tool registry.
 * @param config - Trusted deployment configuration.
 * @returns A promise that resolves when tools are registered.
 */
export async function apply(ctx: Context, config: Config): Promise<void> {
  if (!absolute(config.root) || !absolute(config.importRoot)
    || within(config.root, config.importRoot) || within(config.importRoot, config.root)) {
    throw new AssetRegistryError('INVALID_PATH', 'Configure distinct absolute registry and import roots without overlap.')
  }
  await requireDirectory(config.importRoot)
  if (await realpath(config.importRoot) !== config.importRoot) {
    throw new AssetRegistryError('INVALID_PATH', 'The import root must have a canonical path without links.')
  }
  for (const entries of [config.builtins?.profiles, config.builtins?.recipes]) {
    for (const [id, entry] of Object.entries(entries ?? {})) {
      if (!isPackId(id) || !absolute(entry.path) || !isDigest(entry.sha256)) {
        throw new AssetRegistryError('INVALID_SCHEMA', 'Configure builtin IDs with absolute paths and SHA-256 digests.')
      }
    }
  }
  const service = new GisAssetRegistry(ctx, config)
  const tools = [
    defineTool({
      name: 'gis.asset.list',
      description: 'List installed GIS asset packs, the active snapshot, and verified profile and recipe summaries.',
      parameters: { verify: { type: 'boolean', description: 'Verify every file in the pinned active snapshot.' } },
      output,
      execute: (args, exec) => receipt(exec, () => service.list(args.verify === true)),
    }),
    defineTool({
      name: 'gis.asset.install',
      description: 'Validate and install a data-only GIS asset pack from an operator-staged local directory.',
      parameters: {
        packId, version: { type: 'string', required: true },
        kind: { type: 'string', required: true, enum: ['symbol-pack', 'rule-pack', 'dataset-profile', 'recipe', 'template'] },
        sourceDirectory: { type: 'string', required: true, description: 'Relative to the configured import directory.' },
        files: { type: 'array', required: true, items: { type: 'string' }, description: 'Exact list of pack-relative files.' },
      },
      output,
      execute: (args, exec) => receipt(exec, async () => {
        const pack = await service.install({ packId: args.packId, version: args.version, kind: args.kind,
          sourceDirectory: args.sourceDirectory, files: args.files })
        return { pack: { ...pack, files: pack.files.map(file => ({ ...file })) }, fileCount: pack.files.length }
      }),
    }),
    defineTool({
      name: 'gis.asset.activate',
      description: 'Activate an installed GIS asset pack and return the committed snapshot digest and generation.',
      parameters: { packId, selector: { ...selector, required: true } },
      output,
      execute: (args, exec) => receipt(exec, async () => {
        const pin = workflowPin(exec)
        return { packId: args.packId, ...mutation(await service.registry.activatePack(args.packId, args.selector, pin), pin) }
      }),
    }),
    defineTool({
      name: 'gis.asset.rollback',
      description: 'Restore a prior GIS asset snapshot by generation or digest. Omit the target for the previous generation.',
      parameters: { target: { oneOf: [{ type: 'integer' }, { type: 'string' }] } },
      output,
      execute: (args, exec) => receipt(exec, async () => {
        const pin = workflowPin(exec)
        return mutation(await service.registry.rollback(args.target, pin), pin)
      }),
    }),
    defineTool({
      name: 'gis.asset.uninstall',
      description: 'Uninstall a pack version or all versions. Set forceDeactivate only to remove a selected active version.',
      parameters: { packId, selector, forceDeactivate: { type: 'boolean' } },
      output,
      execute: (args, exec) => receipt(exec, async () => {
        await service.registry.uninstallPack(args.packId, args.selector, { forceDeactivate: args.forceDeactivate === true })
        return { packId: args.packId, selector: args.selector ?? null, uninstallConfirmed: true }
      }),
    }),
  ]
  for (const tool of tools) ctx.effect(() => ctx.tools.register(tool))
}

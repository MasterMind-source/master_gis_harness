/** Agent-local tool admission and native bundle selection for the active Profile. */
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { Service, type Context } from '@deepseek-ai/cordis'
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import { loadOptionalPatches, PROFILE_PATCH_FILENAME, readProfileManifest } from '@deepseek-ai/dsh-app-boot'
import { readPluginInventory, type PluginInventoryEntry } from '@deepseek-ai/dsh-host-plugin-inventory'
import type { BundleInfo } from '@deepseek-ai/dsh-plugin-manager'
import type { } from '@deepseek-ai/dsh-session'
import type { ResolvedToolSet } from '@deepseek-ai/dsh-tools'
import schema from '@deepseek-ai/schemastery'
import {
  ActivationError, configSchema, intentSchema, scopeSchema, type ActivationIntent, type ActivationPreview, type ActivationSnapshot,
  type ActivationState, type Config, type ProfileScope, type Row,
} from './contract.ts'
import { admittedTool, gateTool, type AdmissionAgent, type SessionToolAdmission } from './admission.ts'
import { ApprovedExtensionError, type ApprovedExtension, type ApprovedExtensionFilter } from './approved-extensions.ts'
import { executeOperator, operatorTool, resolveOperatorConfig, type OperatorRequest, type OperatorResult } from './operator.ts'
import { mutateProfile, profileState, type ProfileCompensation, type ProfileMutationReceipt } from './profile-mutation.ts'
import { mountAgentTools, type GisAgentActivationSnapshot, type GisAgentMount, type GisAgentMountOptions } from './dynamic-mount.ts'
import type { GisIsolatedService } from './dynamic-plugin.ts'
import { previewSelection } from './planner.ts'

export type {
  ActivationDiagnostic, ActivationIntent, ActivationOperation, ActivationPreview, ActivationSnapshot,
  ActivationState, Config, DiagnosticCode, ProfileScope,
} from './contract.ts'
export type { GisAgentActivationSnapshot, GisAgentMount, GisAgentMountOptions } from './dynamic-mount.ts'
export type { AdmissionAgent, SessionToolAdmission } from './admission.ts'
export type { ProfileCompensation, ProfileMutationReceipt } from './profile-mutation.ts'
export { ActivationError } from './contract.ts'
export { ApprovedExtensionError } from './approved-extensions.ts'
export type { ApprovedExtension, ApprovedExtensionDescriptor, ApprovedExtensionFilter } from './approved-extensions.ts'
export type { ApprovedExtensionConfig, OperatorFile, OperatorRequest, OperatorResult } from './operator.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Trusted Host activation observations and approved extension execution for the current profile. */
    gisPluginActivation: GisPluginActivation
  }
}

function overlayTargets(patches: ReturnType<typeof loadOptionalPatches>): string[] {
  const ids = new Set<string>()
  const visit = (rows: readonly EntryOptions[]) => {
    for (const row of rows) {
      if (row.id) ids.add(row.id)
      if (row.group && Array.isArray(row.config)) visit(row.config)
    }
  }
  for (const patch of patches ?? []) {
    if (patch.id) ids.add(patch.id)
    if (patch.insert) visit(patch.insert)
  }
  return [...ids].sort()
}

function observe(row: Row, bundle: BundleInfo | undefined, inventory: ReadonlyMap<string, PluginInventoryEntry>,
  started: ReadonlySet<string>, overlays: ReadonlySet<string>, competing: ReadonlyMap<string, Set<string>>): ActivationState {
  const state: ActivationState = {
    id: row.id, binding: row.binding ? { ...row.binding } : null, readiness: row.readiness, bundle: null, loader: null,
  }
  if (!row.binding || !bundle) return state
  const { rowId, moduleName } = row.binding
  const matches = bundle.rows.filter(candidate => candidate.rowId === rowId)
  const declared = matches.length === 1 && matches[0]?.moduleName === moduleName ? matches[0] : undefined
  // The native Manager matches live entries by id across layers. Require clear attribution before using that link.
  const startedHere = started.has(bundle.name)
  const conflicting = overlays.has(rowId) || [...competing.get(rowId) ?? []].some(owner => owner !== bundle.name)
    || (!startedHere && !bundle.enabled && declared?.entryId !== undefined)
  state.bundle = {
    availability: bundle.availability, profileDeclared: bundle.installed, selected: bundle.enabled, started: startedHere,
    declaredRow: declared && !conflicting ? 'matched' : matches.length > 0 ? 'ambiguous' : 'missing',
    separateRow: bundle.rows.length === 1 && bundle.overrides.length === 0, protected: bundle.readOnlyReason !== undefined,
    error: bundle.error?.code ?? null, version: bundle.version?.slice(0, 128) ?? null,
  }
  const live = conflicting || declared?.entryId === undefined ? undefined : inventory.get(declared.entryId)
  if (live?.moduleName === row.binding.moduleName) state.loader = { enabled: live.enabled, phase: live.fiberPhase }
  return state
}

function normalizedMapping(value: unknown) {
  const parsed = configSchema.safeParse(value)
  if (!parsed.success) throw new ActivationError('INVALID_MAPPING')
  const rows = new Map<string, Row>()
  const bundles = new Set<string>()
  const rowIds = new Set<string>()
  for (const entry of [...parsed.data.entries].sort((a, b) => a.id.localeCompare(b.id, 'en'))) {
    const { id, binding } = entry
    if (rows.has(id) || (binding && (bundles.has(binding.bundle) || rowIds.has(binding.rowId))) ||
      entry.optional.some(dep => entry.requires.includes(dep))) throw new ActivationError('INVALID_MAPPING')
    if (binding) {
      bundles.add(binding.bundle)
      rowIds.add(binding.rowId)
    }
    rows.set(id, { ...entry, requires: [...entry.requires].sort(), optional: [...entry.optional].sort() })
  }
  return { rows, revision: parsed.data.revision, extensions: parsed.data.extensions }
}

/** Owns Agent tool mounts, native bundle selection and approved extension execution. */
export default class GisPluginActivation extends Service {
  static inject = ['profileContext', 'loader', 'pluginManager', 'sessions', 'tools']
  static Config = schema.object({
    schemaVersion: schema.const(1).required(), revision: schema.string().required(),
    entries: schema.array(schema.object({
      id: schema.string().required(),
      binding: schema.union([schema.object({
        bundle: schema.string().required(), rowId: schema.string().required(), moduleName: schema.string().required(),
      }), schema.const(null)]),
      requires: schema.array(schema.string()).required(), optional: schema.array(schema.string()).required(),
      readiness: schema.union(['not-required', 'ready', 'unavailable', 'unknown']).required(),
    })).required(),
    extensions: schema.object({
      storeRoot: schema.string(), publicKeyPath: schema.string(),
      trustDomain: schema.union(['release', 'dev-test', 'local-authoring']), revocationPublicKeyPath: schema.string(),
      maxInputBytes: schema.number(), maxOutputBytes: schema.number(), timeoutMs: schema.number(),
    }),
  })
  private readonly mapping: ReturnType<typeof normalizedMapping>
  private readonly key = randomBytes(32)
  private readonly mappingSha256: string
  private readonly receipts = new WeakSet<ProfileMutationReceipt>()
  private readonly mounts = new Map<AdmissionAgent, GisAgentMount>()
  private readonly shadows = new WeakMap<object, object>()
  private mutating = false
  private readonly lifetime = new AbortController()
  private readonly extensions: ReturnType<typeof resolveOperatorConfig>
  private readonly extensionOperations = new Set<Promise<unknown>>()

  /** @param ctx - trusted DSH profile context. @param config - operator-managed logical mapping. */
  constructor(ctx: Context, config: Config) {
    super(ctx, 'gisPluginActivation')
    this.mapping = normalizedMapping(config)
    this.extensions = resolveOperatorConfig(this.mapping.extensions)
    this.mappingSha256 = createHash('sha256').update(JSON.stringify({
      schemaVersion: 1, revision: this.mapping.revision, entries: [...this.mapping.rows.values()],
    })).digest('hex')
    ctx.effect(() => async () => {
      this.lifetime.abort()
      try {
        await Promise.all([...this.mounts.values()].map(owner => owner.dispose()))
      } finally {
        await Promise.allSettled(this.extensionOperations)
      }
    }, 'settle GIS activation operations on disposal')
    if (this.extensions) {
      const tool = operatorTool((args, cwd, signal) => this.invokeOperator(args, cwd, signal))
      ctx.effect(() => ctx.tools.register(tool))
    }
  }

  /**
   * Own the complete deferred selection until Agent, profile or explicit disposal.
   * @param agent - Live Agent whose context carries its own scope key.
   * @param options - Trusted profile loader and live admission policy.
   * @returns The exclusive controller. A second owner is rejected until cleanup completes.
   */
  createAgentMount(agent: AdmissionAgent, options: GisAgentMountOptions): GisAgentMount {
    this.check()
    if (agent.ctx.root !== this.ctx.root) throw new ActivationError('UNSUPPORTED_SCOPE')
    if (this.mounts.has(agent)) throw new ActivationError('PROFILE_BUSY')
    const owner = mountAgentTools(agent, this.mapping.rows, options, () => this.mounts.delete(agent))
    this.mounts.set(agent, owner)
    return owner
  }

  /**
   * Read the existing mount owned by this exact Agent.
   * @param agent - Agent whose thematic selection to observe.
   * @param toolSet - Existing step grant. Omit to read without admission.
   * @returns The current observation, or undefined when no live owner is available.
   */
  readAgentActivation(agent: AdmissionAgent, toolSet?: ResolvedToolSet): GisAgentActivationSnapshot | undefined {
    if (this.lifetime.signal.aborted) return
    return this.mounts.get(agent)?.snapshot(toolSet)
  }

  /**
   * Resolve an isolated service from the Agent's own admitted mount.
   * @param agent - Exact Agent that owns the selection.
   * @param name - Isolated service requested by the Host.
   * @returns The live service, or undefined without admission, including during revocation and teardown.
   */
  serviceFor(agent: AdmissionAgent, name: GisIsolatedService): object | undefined {
    if (this.lifetime.signal.aborted) return
    return this.mounts.get(agent)?.serviceFor(name)
  }

  private check(signal?: AbortSignal) {
    if (this.lifetime.signal.aborted || signal?.aborted) throw new ActivationError('CANCELLED')
  }

  /** Report whether approved extension inventory is configured for this Host.
   * @returns Whether the Host supplied store settings, regardless of inventory health.
   */
  get approvedExtensionsConfigured(): boolean {
    return this.extensions !== undefined
  }

  /**
   * Read the current enabled selection on each call. Each match passes snapshot and revocation verification.
   * @param filter - Optional kind and exact capability tag.
   * @param signal - Caller cancellation. Disposal also cancels and drains outstanding reads.
   * @returns Verified extension descriptors in ID order, or an empty list before store configuration.
   * @throws A selection, verification or cancellation failure prevents returning any descriptors.
   */
  async listApprovedExtensions(filter: ApprovedExtensionFilter = {}, signal?: AbortSignal): Promise<ApprovedExtension[]> {
    this.check(signal)
    if (!this.extensions) return []
    const active = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal
    const read = this.extensions.store.list(filter, active)
    this.extensionOperations.add(read)
    try {
      const rows = await read
      active.throwIfAborted()
      return rows
    } finally {
      this.extensionOperations.delete(read)
    }
  }

  /**
   * Resolve an enabled operator or authenticate a pinned snapshot independently of the active map.
   * @param request - Selector, optional pins, parameters and workspace file paths.
   * @param cwd - Authorized absolute Session workspace.
   * @param signal - Caller cancellation.
   * @returns Verified execution result after sandbox cleanup and optional exclusive publication.
   */
  runOperator(request: OperatorRequest, cwd: string, signal: AbortSignal): Promise<OperatorResult> {
    return this.invokeOperator(request, cwd, signal)
  }

  private async invokeOperator(request: unknown, cwd: string | undefined, signal: AbortSignal): Promise<OperatorResult> {
    this.check(signal)
    if (!this.extensions) throw new ApprovedExtensionError('EXTENSIONS_NOT_CONFIGURED')
    const call = executeOperator(this.extensions, request, cwd, AbortSignal.any([signal, this.lifetime.signal]))
    this.extensionOperations.add(call)
    try {
      return await call
    } finally {
      this.extensionOperations.delete(call)
    }
  }

  private selection(): readonly string[] {
    const manifest = readProfileManifest(this.ctx.profileContext.name, this.ctx.profileContext.dir)
    const selected = manifest.dsh?.profile?.bundles ?? []
    if (!Array.isArray(selected) || selected.length > 512 || !selected.every(value => typeof value === 'string' && value.length <= 512)) {
      throw new ActivationError('HOST_UNAVAILABLE')
    }
    return selected
  }

  private profileOverlayTargets(): string[] {
    const { name, patchPath, home, overlays } = this.ctx.profileContext
    return overlayTargets([
      ...loadOptionalPatches(name, patchPath) ?? [],
      ...loadOptionalPatches(name, join(home, PROFILE_PATCH_FILENAME)) ?? [],
      ...overlays,
    ])
  }

  /**
   * Read the profile selection and reject concurrent changes or ambiguous inventory identities.
   * @param scope - the calling Host's current profile.
   * @param signal - optional cancellation signal.
   * @returns Observed saved bundle selection, optional Loader state and a fresh snapshot ID.
   */
  async readActivationStatus(scope: ProfileScope, signal?: AbortSignal): Promise<ActivationSnapshot> {
    this.check(signal)
    const parsed = scopeSchema.safeParse(scope)
    if (!parsed.success || parsed.data.id !== this.ctx.profileContext.name) throw new ActivationError('UNSUPPORTED_SCOPE')
    try {
      const selected = this.selection()
      const overlayIds = this.profileOverlayTargets()
      const [bundles, inventory] = await Promise.all([this.ctx.pluginManager.listBundles(), readPluginInventory(this.ctx)])
      this.check(signal)
      if (JSON.stringify([selected, overlayIds]) !== JSON.stringify([this.selection(), this.profileOverlayTargets()])) {
        throw new ActivationError('STALE_SNAPSHOT')
      }
      if (bundles.length > 2048 || inventory.entries.length > 8192) throw new ActivationError('HOST_UNAVAILABLE')
      const byBundle = new Map(bundles.map(bundle => [bundle.name, bundle]))
      const byEntry = new Map(inventory.entries.map(entry => [entry.entryId as string, entry]))
      if (byBundle.size !== bundles.length || byEntry.size !== inventory.entries.length) {
        throw new ActivationError('HOST_UNAVAILABLE')
      }
      const started = new Set(this.ctx.profileContext.startedBundles)
      const overlays = new Set(overlayIds)
      const competing = new Map<string, Set<string>>()
      for (const bundle of bundles) {
        if (!bundle.enabled && !started.has(bundle.name)) continue
        for (const rowId of [...bundle.rows.map(row => row.rowId), ...bundle.overrides]) {
          const owners = competing.get(rowId) ?? new Set<string>()
          owners.add(bundle.name)
          competing.set(rowId, owners)
        }
      }
      const entries = [...this.mapping.rows.values()].map((row) => {
        const bundle = row.binding ? byBundle.get(row.binding.bundle) : undefined
        if (bundle && bundle.enabled !== selected.includes(bundle.name)) throw new ActivationError('STALE_SNAPSHOT')
        return observe(row, bundle, byEntry, started, overlays, competing)
      })
      const facts = {
        schemaVersion: 1, scope: parsed.data, mappingRevision: this.mapping.revision, mappingSha256: this.mappingSha256, entries,
        nativeHmrObserved: this.ctx.get('hmr') !== undefined, liveSessionCount: this.ctx.sessions.list().length,
        impact: 'all-sessions-using-profile',
      } as const
      const snapshotId = createHmac('sha256', this.key).update(JSON.stringify([facts, selected])).digest('hex')
      return { ...facts, snapshotId }
    } catch (error) {
      this.check(signal)
      if (error instanceof ActivationError) throw error
      throw new ActivationError('HOST_UNAVAILABLE')
    }
  }

  /**
   * Compute the effect of a selection without applying it.
   * @param intent - logical selects and deselects tied to a current snapshot.
   * @param signal - optional cancellation signal.
   * @returns Read-only plan with required closure, blockers and profile-wide impact.
   */
  async previewActivation(intent: ActivationIntent, signal?: AbortSignal): Promise<ActivationPreview> {
    this.check(signal)
    const parsed = intentSchema.safeParse(intent)
    if (!parsed.success) throw new ActivationError('INVALID_INTENT')
    const snapshot = await this.readActivationStatus(parsed.data.scope, signal)
    if (snapshot.snapshotId !== parsed.data.expectedSnapshot) throw new ActivationError('STALE_SNAPSHOT')
    return previewSelection(this.mapping.rows, snapshot, parsed.data)
  }

  /**
   * Restrict a registered tool to explicit session admission.
   * @param agent - Agent in the current Profile.
   * @param name - an already registered global tool.
   * @returns Agent-local control with admission initially revoked.
   */
  gateSessionTool(agent: AdmissionAgent, name: string): SessionToolAdmission {
    this.check()
    return gateTool(this.ctx, agent, name, this.shadows)
  }

  /**
   * Check a catalog owner without granting or replacing an Agent's existing tool admission.
   * @param agent - Live Session owner.
   * @param pluginId - Canonical owner from the Host catalog.
   * @param name - Exact registered tool.
   * @param toolSet - Agent's current native resolution.
   * @param signal - Cancellation during profile observation.
   * @returns A live recheck for this registration and route, or undefined when inactive.
   */
  async workflowAdmission(agent: AdmissionAgent, pluginId: string, name: string, toolSet: object,
    signal: AbortSignal): Promise<(() => boolean) | undefined> {
    this.check(signal)
    const row = this.mapping.rows.get(pluginId)
    if (!row || row.readiness === 'unavailable' || this.mutating) return
    // Pack overlays use logical rows without individual bundle bindings.
    if (row.binding) {
      const status = await this.readActivationStatus({ kind: 'profile', id: this.ctx.profileContext.name }, signal)
      const entry = status.entries.find(item => item.id === pluginId)
      if (!entry?.bundle?.selected || !entry.bundle.started || entry.bundle.error ||
        entry.bundle.declaredRow !== 'matched' || !entry.loader?.enabled || entry.loader.phase !== 'active') return
    }
    const admitted = admittedTool(this.ctx, agent, name, toolSet, this.shadows)
    if (!admitted?.()) return
    return () => !this.lifetime.signal.aborted && !this.mutating && !signal.aborted && admitted()
  }

  /**
   * Apply a confirmed change after checking the current snapshot.
   * @param intent - confirmed single-operation intent tied to a current preview.
   * @param signal - cancellation before dispatch. A native operation already dispatched is read back.
   * @returns Native outcome and the Profile digests for compensation.
   */
  async applyProfileSelection(intent: ActivationIntent, signal: AbortSignal): Promise<ProfileMutationReceipt> {
    if (this.mutating) throw new ActivationError('PROFILE_BUSY')
    this.mutating = true
    try {
      const before = profileState(this.ctx)
      const preview = await this.previewActivation(intent)
      const [operation, additional] = preview.operations
      if (!preview.ready || !operation || additional) throw new ActivationError('NOT_READY')
      if (profileState(this.ctx).digest !== before.digest) throw new ActivationError('STALE_SNAPSHOT')
      const receipt = Object.freeze(await mutateProfile(this.ctx, operation.bundle, operation.selection === 'enable', before,
        AbortSignal.any([signal, this.lifetime.signal])))
      this.receipts.add(receipt)
      return receipt
    } finally {
      this.mutating = false
    }
  }

  /**
   * Restore a previous selection only while its receipt still matches.
   * @param receipt - original receipt from this service instance.
   * @param signal - cancellation before dispatch.
   * @returns Verified restoration, drift, or the reason the operator must recover manually.
   */
  async compensateProfileSelection(receipt: ProfileMutationReceipt, signal: AbortSignal): Promise<ProfileCompensation> {
    if (this.mutating) throw new ActivationError('PROFILE_BUSY')
    this.mutating = true
    try {
      const now = profileState(this.ctx)
      const observedDigest = now.digest
      if (signal.aborted || this.lifetime.signal.aborted) return { status: 'cancelled', observedDigest }
      if (!this.receipts.has(receipt) || receipt.afterDigest === null || receipt.afterDigest !== receipt.expectedDigest) {
        return { status: 'manual-recovery-required', observedDigest }
      }
      if (observedDigest !== receipt.afterDigest) return { status: 'concurrent-drift', observedDigest }
      if (now.select(receipt.bundle, !receipt.enabled) !== receipt.beforeDigest) {
        return { status: 'manual-recovery-required', observedDigest }
      }
      const result = await mutateProfile(this.ctx, receipt.bundle, !receipt.enabled, now,
        AbortSignal.any([signal, this.lifetime.signal]))
      if (result.afterDigest === receipt.beforeDigest && (result.application === 'applied' || result.application === 'restart-required')) {
        this.receipts.delete(receipt)
        return { status: 'restored', receipt: result }
      }
      return { status: 'rollback-failed', receipt: result }
    } finally {
      this.mutating = false
    }
  }

  /**
   * Collect the settings needed for manual recovery.
   * @returns Identity, location, ordered selection and digest for an operator's manual Profile recovery.
   */
  readProfileRecoveryState(): { name: string; dir: string; patchPath: string; bundles: string[]; digest: string } {
    const { name, dir, patchPath } = this.ctx.profileContext
    const { bundles, digest } = profileState(this.ctx)
    return { name, dir, patchPath, bundles: [...bundles], digest }
  }
}

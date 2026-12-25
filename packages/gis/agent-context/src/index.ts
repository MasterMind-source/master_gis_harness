import { createHash } from 'node:crypto'
import { Service, type Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type { FsTarget } from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-gis-sandbox-runner/hardware-advisor'
import type { HardwareAdvisor, HardwareGuidance } from '@deepseek-ai/dsh-gis-sandbox-runner/hardware'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-system-prompt'
import z from '@deepseek-ai/schemastery'
import { GIS_CONTEXT_LIMITS } from './limits.ts'
import type {
  ContextAuthorize, ContextCandidate, ContextFieldResult, ContextGap, ContextItem, ContextRequest, ContextSnapshot,
} from './types.ts'

export type * from './types.ts'
export { GIS_CONTEXT_LIMITS } from './limits.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Inspect current, authorized GIS context for a live Session. */
    gisAgentContext: GisAgentContext
  }
}

/** Deployment ceilings for the scoped filesystem projection. */
export interface Config {
  /** Maximum references allowed by the deployment. */
  readonly maxReferences: number
  /** Maximum bytes allowed by the deployment. */
  readonly maxBytes: number
  /** Execution deadline in milliseconds. */
  readonly timeoutMs: number
}

const selectionOrder = {
  selected: 0,
  dependency: 1,
  'project-result': 2,
  'related-metadata': 3,
} as const

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
const digest = (text: string) => createHash('sha256').update(text).digest('hex')

/** Invalid request or unavailable Session scope. */
export class GisContextError extends Error {
  /**
   * @param code - stable failure identity for Host consumers.
   * @param message - action or input needed to resolve the failure.
   */
  constructor(readonly code: 'GIS_CONTEXT_INPUT' | 'GIS_CONTEXT_SCOPE', message: string) {
    super(`${code}: ${message}`)
    this.name = 'GisContextError'
  }
}

function inputError(message: string): GisContextError {
  return new GisContextError('GIS_CONTEXT_INPUT', message)
}

function isRelative(path: string): boolean {
  return !/[:\\\x00-\x1f\x7f]/u.test(path)
    && path.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}

function validate(request: ContextRequest, config: Config): void {
  const { candidates, maxItems, maxBytes, taskFacets } = request
  if (candidates.length > config.maxReferences
    || !Number.isSafeInteger(maxItems) || maxItems < 1 || maxItems > config.maxReferences
    || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > config.maxBytes) {
    throw inputError('reference, item or byte budget exceeds the configured range')
  }
  if (taskFacets.length > 32 || taskFacets.some(facet => facet.length > 128)
    || request.requiredFields.length > 12 || (request.optionalFields?.length ?? 0) > 12) {
    throw inputError('task facets or fields exceed the metadata limit')
  }
  const ids = new Set<string>()
  for (const ref of candidates) {
    if (ref.id.length === 0 || ref.id.length > 128 || ids.has(ref.id)) {
      throw inputError('reference IDs must be unique and contain 1–128 characters')
    }
    ids.add(ref.id)
    if (ref.relativePath.length > 1024 || !isRelative(ref.relativePath)) {
      throw inputError('reference paths must be workspace-relative and use slash delimiters')
    }
    if ((ref.facets?.length ?? 0) > 32 || ref.facets?.some(facet => facet.length > 128)
      || (ref.observations?.length ?? 0) > 64
      || ref.observations?.some(({ value, source }) => value.length > 4096
        || source.ref.length === 0 || source.ref.length > 256
        || !Number.isSafeInteger(source.observedAt) || source.observedAt < 0)) {
      throw inputError('reference metadata exceeds the supported observation bounds')
    }
  }
}

function fileLocation(fs: Context['fs'], target: FsTarget): string {
  return decodeURIComponent(new URL(fs.fileUrl(target)).pathname)
}

function fieldResults(
  candidate: ContextCandidate, file: ContextItem['file'], request: ContextRequest,
): ContextFieldResult[] {
  const fields = new Set([...request.requiredFields, ...(request.optionalFields ?? [])])
  if (candidate.observations?.some(observation => observation.field === 'limitations')) fields.add('limitations')
  return Array.from(fields).sort(compare).map((field) => {
    if (file.freshness === 'STALE') return { field, state: 'STALE', observations: [] }
    if (file.freshness === 'UNKNOWN') return { field, state: 'UNKNOWN', observations: [] }
    const observations = (candidate.observations ?? [])
      .filter(observation => observation.field === field)
      .sort((a, b) => compare(a.source.kind, b.source.kind) || compare(a.source.ref, b.source.ref)
        || a.source.observedAt - b.source.observedAt || compare(a.value, b.value))
      .map(({ value, source: { kind, ref, observedAt } }) => ({ field, value, source: { kind, ref, observedAt } }))
    const checked = new Set(observations.filter(entry => entry.source.kind === 'inspection').map(entry => entry.value))
    const state = checked.size > 1 ? 'CONFLICT' : checked.size === 1 ? 'KNOWN' : 'UNKNOWN'
    return { field, state, observations }
  })
}

function measure(
  base: Omit<ContextSnapshot, 'snapshotId'>,
): ContextSnapshot {
  return { ...base, snapshotId: digest(JSON.stringify(base)) }
}

/** Read-only contextual projection over native Session and filesystem services. */
export default class GisAgentContext extends Service {
  static inject = ['sessions', 'fs']

  private readonly ended = new AbortController()

  static Config: z<Config> = z.object({
    maxReferences: z.number().step(1).min(1).max(GIS_CONTEXT_LIMITS.maxReferences).default(32),
    maxBytes: z.number().step(1).min(1).max(GIS_CONTEXT_LIMITS.snapshotBytes).default(32_768),
    timeoutMs: z.number().step(1).min(1).max(60_000).default(5_000),
  })

  /**
   * @param ctx - Host context with native Session and filesystem services.
   * @param config - validated deployment ceilings.
   */
  constructor(ctx: Context, private readonly config: Config) {
    super(ctx, 'gisAgentContext')
    ctx.effect(() => () => { this.ended.abort() }, 'cancel GIS context selection on disposal')
    ctx.on('system-prompt/assemble', async (_presentation, { agent, signal }, next) => {
      const result = await next()
      if (!agent || ctx.sessions.get(agent.session.id) !== agent.session) return result
      const guidance = await this.readHardware(signal ?? this.ended.signal)
      if (!guidance || ctx.sessions.get(agent.session.id) !== agent.session) return result
      return { ...result, contexts: [...result.contexts, {
        name: 'gis-hardware-guidance', text: JSON.stringify({ hardwareGuidance: guidance }), interpolate: false,
      }] }
    })
  }

  /** Deployment ceilings for consumers resolving a smaller per-request budget. */
  get limits(): { readonly maxReferences: number; readonly snapshotBytes: number } {
    return { maxReferences: this.config.maxReferences, snapshotBytes: this.config.maxBytes }
  }

  /**
   * Rank and project a bounded, authorized snapshot without opening file contents.
   * @param session - the actual live Session whose header supplies the workspace.
   * @param input - candidates and observations supplied by a trusted Host owner.
   * @param authorize - checks the Session, reference and observations against the current grant.
   * It is called again before publication and must honor cancellation.
   * @param signal - caller cancellation; an abort rejects without a partial snapshot.
   * @returns the snapshot with aggregate gaps, omission counts and hardware guidance when it fits.
   * Reports stale fields when the file changes between inspection and publication.
   * Rejects if the Session is unavailable, a provider throws, or the JSON envelope exceeds the budget.
   */
  async select(
    session: Session, input: ContextRequest, authorize: ContextAuthorize, signal: AbortSignal,
  ): Promise<ContextSnapshot> {
    const control = AbortSignal.any([signal, this.ended.signal, AbortSignal.timeout(this.config.timeoutMs)])
    control.throwIfAborted()
    this.assertLive(session)
    validate(input, this.config)
    try {
      return await this.collect(session, structuredClone(input), authorize, control)
    } catch (error) {
      control.throwIfAborted()
      throw error
    }
  }

  private async collect(
    session: Session, request: ContextRequest, authorize: ContextAuthorize, control: AbortSignal,
  ): Promise<ContextSnapshot> {
    const cwd = session.header.cwd
    if (cwd === undefined) throw new GisContextError('GIS_CONTEXT_SCOPE', 'set a Session workspace before selecting context')
    const hardwareGuidance = await this.readHardware(control)
    const root = await this.ctx.fs.resolve(cwd, { signal: control })
    const matches = new Set(request.taskFacets)
    const inspected: { candidate: ContextCandidate; item: ContextItem }[] = []
    let unauthorized = 0

    for (const candidate of request.candidates) {
      control.throwIfAborted()
      this.assertLive(session)
      if (!await authorize(session, candidate, control)) {
        unauthorized++
        continue
      }
      control.throwIfAborted()
      const file = await this.revision(root, candidate, control)
      if (file === undefined) {
        unauthorized++
        continue
      }
      const item: ContextItem = {
        id: candidate.id,
        relativePath: candidate.relativePath,
        kind: candidate.kind,
        selection: candidate.selection,
        matchedFacets: [...new Set(candidate.facets?.filter(facet => matches.has(facet)))].sort(compare),
        file,
        fields: fieldResults(candidate, file, request),
      }
      inspected.push({ candidate, item })
    }

    const ranked: ContextItem[] = []
    for (const { candidate, item } of inspected) {
      control.throwIfAborted()
      this.assertLive(session)
      if (!await authorize(session, candidate, control)) {
        unauthorized++
        continue
      }
      control.throwIfAborted()
      const live = await this.revision(root, candidate, control)
      if (!live) {
        unauthorized++
        continue
      }
      if (live.version !== item.file.version || live.freshness !== item.file.freshness || live.bytes !== item.file.bytes) {
        const file = { ...live, freshness: 'STALE' as const }
        ranked.push({ ...item, file, fields: fieldResults(candidate, file, request) })
      } else {
        ranked.push(item)
      }
    }
    control.throwIfAborted()
    this.assertLive(session)
    ranked.sort((a, b) => selectionOrder[a.selection] - selectionOrder[b.selection]
      || b.matchedFacets.length - a.matchedFacets.length || compare(a.id, b.id))
    const scope = { sessionId: session.id, workspaceRef: digest(cwd) }
    return this.pack(scope, ranked, unauthorized, request, hardwareGuidance)
  }

  private async readHardware(signal: AbortSignal): Promise<HardwareGuidance | undefined> {
    const advisor: HardwareAdvisor | undefined = this.ctx.get('gisHardwareAdvisor')
    return advisor?.guidance(AbortSignal.any([signal, this.ended.signal]))
  }

  private assertLive(session: Session): void {
    if (this.ctx.sessions.get(session.id) !== session) {
      throw new GisContextError('GIS_CONTEXT_SCOPE', 'select context from an attached Session')
    }
  }

  private async revision(
    root: FsTarget, candidate: ContextCandidate, signal: AbortSignal,
  ): Promise<ContextItem['file'] | undefined> {
    const fs = this.ctx.fs
    const rootPath = fs.processPath(root)
    const { relativePath, expectedVersion } = candidate
    const expected = expectedVersion === undefined ? {} : { expectedVersion }
    const target = await fs.resolve(relativePath, { cwd: rootPath, signal })
    const rootLocation = fileLocation(fs, root).replace(/\/$/u, '')
    if (!fs.contains(root, target) || fileLocation(fs, target) !== `${rootLocation}/${relativePath}`) {
      return undefined
    }
    const entry = await fs.lstat(relativePath, { cwd: rootPath }, signal)
    if (entry?.type === 'symlink') return undefined
    if (entry?.type !== 'file') return { ...expected, freshness: 'STALE' }
    const info = await fs.stat(target, signal)
    if (info?.type !== 'file' || entry.version !== info.version) {
      return { ...expected, freshness: 'STALE' }
    }
    const freshness = expectedVersion === undefined ? 'UNKNOWN' : expectedVersion === info.version ? 'CURRENT' : 'STALE'
    return { ...expected, version: info.version, ...(info.size === undefined ? {} : { bytes: info.size }), freshness }
  }

  private pack(
    scope: ContextSnapshot['scope'], ranked: readonly ContextItem[], unauthorized: number, request: ContextRequest,
    hardwareGuidance: HardwareGuidance | undefined,
  ): ContextSnapshot {
    const gaps: ContextGap[] = Array.from(new Set(request.requiredFields)).sort(compare).flatMap((field) => {
      let unknown = 0
      let stale = 0
      let conflict = 0
      for (const item of ranked) {
        const entry = item.fields.find(result => result.field === field)
        if (entry?.state === 'UNKNOWN') unknown++
        if (entry?.state === 'STALE') stale++
        if (entry?.state === 'CONFLICT') conflict++
      }
      return unknown + stale + conflict === 0 ? [] : [{ field, unknown, stale, conflict }]
    })
    const stale = ranked.filter(item => item.file.freshness === 'STALE').length
    const current = ranked.filter(item => item.file.freshness === 'CURRENT').length
    const eligible = ranked.slice(0, request.maxItems)
    const items: ContextItem[] = []
    let byteBudget = eligible.length

    const build = (): ContextSnapshot => {
      const freshness = stale > 0 ? 'STALE' : current === ranked.length && current > 0 ? 'CURRENT' : 'UNKNOWN'
      const itemLimit = ranked.length - eligible.length
      let status: ContextSnapshot['status']
      if (ranked.length === 0) status = unauthorized > 0 ? 'BLOCKED' : 'NEEDS_INPUT'
      else if (stale === ranked.length) status = 'STALE'
      else if (unauthorized || itemLimit || byteBudget || freshness !== 'CURRENT' || gaps.length) status = 'PARTIAL'
      else status = 'READY'
      return measure({ schemaVersion: 1, scope, status, freshness, items: [...items], gaps,
        omitted: { unauthorized, itemLimit, byteBudget } })
    }

    let snapshot = build()
    if (Buffer.byteLength(JSON.stringify(snapshot)) > request.maxBytes) {
      throw inputError('byte budget cannot fit the snapshot envelope and required-field gaps')
    }
    for (const item of eligible) {
      items.push(item)
      byteBudget--
      const next = build()
      if (Buffer.byteLength(JSON.stringify(next)) > request.maxBytes) break
      snapshot = next
    }
    if (hardwareGuidance) {
      const { snapshotId: _snapshotId, ...base } = snapshot
      const enriched = measure({ ...base, hardwareGuidance })
      if (Buffer.byteLength(JSON.stringify(enriched)) <= request.maxBytes) return enriched
    }
    return snapshot
  }
}

import { Service, type Context } from '@deepseek-ai/cordis'
import { createHash } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { parse } from 'semver'
import { z } from 'zod'

const memberLimit = 1000
const byteLimit = 256 * 1024
const freshnessMs = 24 * 60 * 60 * 1000
const id = z.string().max(96).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/u)
const hash = z.string().regex(/^[a-f0-9]{64}$/u)
const version = z.string().max(128).refine((value) => {
  const parsed = parse(value)
  return parsed !== null && value === parsed.version + (parsed.build.length ? '+' + parsed.build.join('.') : '')
})
const entityType = z.enum(['plugin', 'skill', 'pipeline', 'mcp'])
const reference = z.strictObject({ type: entityType, id, version: version.optional() })
const fields = {
  includes_plugins: { type: 'plugin', required: true },
  optional_plugins: { type: 'plugin', required: false },
  includes_skills: { type: 'skill', required: true },
  includes_pipeline_templates: { type: 'pipeline', required: true },
  optional_mcp_connectors: { type: 'mcp', required: false },
} as const
const constituents = z.array(id).max(memberLimit)
const manifest = z.strictObject({
  schema_id: z.literal('gis-harness/bundle'),
  schema_version: z.literal('1.0'),
  id, version,
  name: z.string().trim().min(1).max(160).regex(/^[^\p{Cc}]+$/u),
  includes_plugins: constituents,
  optional_plugins: constituents,
  includes_skills: constituents,
  includes_pipeline_templates: constituents,
  optional_mcp_connectors: constituents,
  version_constraints: z.array(reference.required()).max(memberLimit).default([]),
  activation: z.strictObject({ mode: z.literal('explicit'), scope: z.enum(['session', 'profile']) }),
  status: z.enum(['PLANNED_METADATA_ONLY', 'REVIEWED_METADATA']),
})
const source = z.strictObject({
  type: entityType,
  revision: hash.nullable(),
  readAt: z.iso.datetime(),
  coverage: z.enum(['complete', 'partial', 'unavailable', 'denied']),
})
const limitations = z.strictObject({
  engineering: z.enum(['PASS', 'UNVERIFIED']).optional(),
  scientific: z.enum(['UNVERIFIED', 'EXPLORATORY_ONLY', 'VALIDATED']).optional(),
  alignment: z.enum(['UNVERIFIED', 'VALIDATED']).optional(),
})
const entity = z.strictObject({
  type: entityType,
  id,
  state: z.enum(['available', 'planned', 'incompatible', 'unknown']),
  version: version.optional(),
  requires: z.array(reference).max(24).default([]),
  limitations: limitations.optional(),
})
const inventory = z.strictObject({
  schemaVersion: z.literal(1),
  sources: z.array(source).max(4),
  members: z.array(entity).max(memberLimit),
})

/** A parsed JSON declaration from a trusted Host parser. */
export type BundleManifest = z.input<typeof manifest>
/** A Host-authorized, revisioned inventory. Availability describes a reference within this scope. */
export type BundleInventory = z.input<typeof inventory>

type EntityType = z.infer<typeof entityType>
type Reference = z.infer<typeof reference>
type Entry = z.infer<typeof entity>
type Source = z.infer<typeof source>
type Availability = Entry['state'] | 'missing'
type IssueCode = 'INVALID_MANIFEST' | 'UNSUPPORTED_SCHEMA_VERSION' | 'INVALID_INVENTORY'
  | 'SERVICE_UNAVAILABLE' | 'MEMBER_LIMIT' | 'SIZE_LIMIT' | 'DUPLICATE_MEMBER' | 'DUPLICATE_CONSTRAINT' | 'DANGLING_CONSTRAINT'
type FindingCode = 'REQUIRED_MEMBER_UNAVAILABLE' | 'OPTIONAL_MEMBER_UNAVAILABLE' | 'VERSION_UNRESOLVED'
  | 'VERSION_CONFLICT' | 'SOURCE_UNAVAILABLE' | 'SOURCE_STALE' | 'PERMISSION_DENIED'
  | 'DANGLING_REQUIRED_REFERENCE' | 'DEPENDENCY_CYCLE'
type Finding = { availability: Exclude<Availability, 'available'>; code: FindingCode }
type Member = {
  path: string
  entityType: EntityType
  entityId: string
  required: boolean
  availability: Availability
  expectedVersion?: string
  observedVersion?: string
  limitations?: z.infer<typeof limitations>
}
type Diagnostic = Pick<Member, 'path' | 'entityId' | 'entityType'> & {
  severity: 'error' | 'warning'
  code: FindingCode
}
type PreflightResult = {
  schemaVersion: 1
  bundleId: string
  manifestVersion: string
  status: 'ready' | 'blocked' | 'partial' | 'unknown'
  members: Member[]
  diagnostics: Diagnostic[]
  sources: Source[]
  checkedAt: string
}
/** Read-only compatibility assessment of a bundle against an inventory. */
export type BundlePreflight = PreflightResult & {
  receipt: {
    schemaVersion: 1
    plugin: 'gis-bundle-manifest'
    pluginVersion: '0.1.0'
    manifestSha256: string
    inventorySha256: string
    resultSha256: string
    /** Digest of the decision and source observations, independent of preflight time. */
    decisionSha256: string
  }
}

/** Manifest or inventory error with bounded field pointers. */
export class BundleInputError extends Error {
  constructor(readonly code: IssueCode, readonly paths: readonly string[] = []) {
    super(code)
    this.name = 'BundleInputError'
  }
}

function key(ref: Pick<Reference, 'type' | 'id'>): string {
  return ref.type + ':' + ref.id
}

function pointer(path: PropertyKey[]): string {
  return path.map(item => '/' + String(item).replaceAll('~', '~0').replaceAll('/', '~1')).join('')
}

function serialized(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item
    const object = item as Record<string, unknown>
    return Object.fromEntries(Object.keys(object).sort().map(name => [name, object[name]]))
  })
}

function fingerprint(value: unknown): string {
  return createHash('sha256').update(serialized(value)).digest('hex')
}

function bounded(value: unknown): void {
  if (Buffer.byteLength(serialized(value)) > byteLimit) throw new BundleInputError('SIZE_LIMIT')
}

function roots(input: z.infer<typeof manifest>) {
  const refs = (Object.keys(fields) as (keyof typeof fields)[]).flatMap(field =>
    input[field].map((entityId, index) => ({ ...fields[field], id: entityId, path: '/' + field + '/' + String(index) })))
  if (refs.length === 0) throw new BundleInputError('INVALID_MANIFEST')
  if (refs.length > memberLimit) throw new BundleInputError('MEMBER_LIMIT')
  const names = new Set<string>()
  for (const ref of refs) {
    if (names.has(key(ref))) throw new BundleInputError('DUPLICATE_MEMBER', [ref.path])
    names.add(key(ref))
  }
  const versions = new Map<string, string>()
  for (const [index, ref] of input.version_constraints.entries()) {
    const path = '/version_constraints/' + String(index)
    if (!names.has(key(ref))) throw new BundleInputError('DANGLING_CONSTRAINT', [path])
    if (versions.has(key(ref))) throw new BundleInputError('DUPLICATE_CONSTRAINT', [path])
    versions.set(key(ref), ref.version)
  }
  return refs.map(ref => ({ ...ref, version: versions.get(key(ref)) }))
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    gisBundleManifest: GisBundleManifest
  }
}

/** Read-only resolution of GIS combination declarations against a scoped Host inventory. */
export default class GisBundleManifest extends Service {
  private closed = false

  constructor(ctx: Context) {
    super(ctx, 'gisBundleManifest')
    ctx.effect(() => () => { this.closed = true }, 'close GIS bundle preflight on unload')
  }

  private assertOpen(signal: AbortSignal): void {
    signal.throwIfAborted()
    if (this.closed) throw new BundleInputError('SERVICE_UNAVAILABLE')
  }

  /**
   * Check a bundle against a fixed inventory without changing the profile.
   * @param document - Untrusted bundle declaration.
   * @param snapshot - Available packages and deployment settings.
   * @param signal - Cancels preflight.
   * @returns Compatibility results and any blockers.
   */
  async validateBundle(document: unknown, snapshot: BundleInventory, signal: AbortSignal): Promise<BundlePreflight> {
    this.assertOpen(signal)
    if (document && typeof document === 'object' && 'schema_version' in document && document.schema_version !== '1.0') {
      throw new BundleInputError('UNSUPPORTED_SCHEMA_VERSION', ['/schema_version'])
    }
    const parsed = manifest.safeParse(document)
    if (!parsed.success) throw new BundleInputError('INVALID_MANIFEST', parsed.error.issues.slice(0, 16).map(item => pointer(item.path)))
    const scope = inventory.safeParse(snapshot)
    if (!scope.success) throw new BundleInputError('INVALID_INVENTORY', scope.error.issues.slice(0, 16).map(item => pointer(item.path)))
    bounded(parsed.data)
    bounded(scope.data)
    const refs = roots(parsed.data)
    const sources = new Map(scope.data.sources.map(item => [item.type, item]))
    const entries = new Map(scope.data.members.map(item => [key(item), item]))
    if (sources.size !== scope.data.sources.length || entries.size !== scope.data.members.length
      || scope.data.members.some(entry => !sources.has(entry.type)
        || ['denied', 'unavailable'].includes(sources.get(entry.type)?.coverage ?? 'unavailable')
        || new Set(entry.requires.map(key)).size !== entry.requires.length)) throw new BundleInputError('INVALID_INVENTORY')
    const checkedAt = new Date().toISOString()
    const now = Date.parse(checkedAt)
    const consulted = new Set<EntityType>()
    const members: Member[] = []
    const diagnostics: Diagnostic[] = []
    const isBlocking = (finding: Finding) => finding.availability !== 'unknown' || finding.code === 'PERMISSION_DENIED'
    let blocked = false
    let unknown = false

    function lookup(ref: Reference): { entry: Entry; finding?: undefined } | { finding: Finding; entry?: Entry } {
      consulted.add(ref.type)
      const from = sources.get(ref.type)
      if (from?.coverage === 'denied') return { finding: { availability: 'unknown', code: 'PERMISSION_DENIED' } }
      if (!from?.revision || from.coverage === 'unavailable') return { finding: { availability: 'unknown', code: 'SOURCE_UNAVAILABLE' } }
      const age = now - Date.parse(from.readAt)
      if (age > freshnessMs || age < 0) return { finding: { availability: 'unknown', code: 'SOURCE_STALE' } }
      const entry = entries.get(key(ref))
      if (!entry && from.coverage !== 'complete') return { finding: { availability: 'unknown', code: 'SOURCE_UNAVAILABLE' } }
      if (!entry) return { finding: { availability: 'missing', code: 'REQUIRED_MEMBER_UNAVAILABLE' } }
      if (entry.state === 'unknown') return { finding: { availability: 'unknown', code: 'SOURCE_UNAVAILABLE' } }
      if (entry.state !== 'available') return { entry, finding: { availability: entry.state, code: 'REQUIRED_MEMBER_UNAVAILABLE' } }
      if (ref.version === undefined) return { entry }
      if (entry.version === undefined) return { entry, finding: { availability: 'unknown', code: 'VERSION_UNRESOLVED' } }
      return entry.version === ref.version ? { entry } : { entry, finding: { availability: 'incompatible', code: 'VERSION_CONFLICT' } }
    }

    function dependencies(entry: Entry): Finding | undefined {
      const visited = new Map<string, Finding | undefined>()
      const visiting = new Set<string>()
      function walk(current: Entry): Finding | undefined {
        const name = key(current)
        if (visiting.has(name)) return { availability: 'incompatible', code: 'DEPENDENCY_CYCLE' }
        if (visited.has(name)) return visited.get(name)
        visiting.add(name)
        let uncertainty: Finding | undefined
        for (const ref of current.requires) {
          const next = lookup(ref)
          const finding = next.finding ?? walk(next.entry)
          if (!finding) continue
          if (!isBlocking(finding)) {
            uncertainty ??= finding
            continue
          }
          return finding.availability === 'missing'
            ? { availability: 'missing', code: 'DANGLING_REQUIRED_REFERENCE' } : finding
        }
        visiting.delete(name)
        visited.set(name, uncertainty)
        return uncertainty
      }
      return walk(entry)
    }

    // Yield before resolving members and between batches so the Host can deliver cancellation.
    await setImmediate(undefined, { signal })
    for (const [index, ref] of refs.entries()) {
      if (index > 0 && index % 32 === 0) await setImmediate(undefined, { signal })
      const { entry, finding: direct } = lookup(ref)
      const finding = direct ?? dependencies(entry)
      const identity = { path: ref.path, entityType: ref.type, entityId: ref.id }
      const member: Member = { ...identity, required: ref.required, availability: finding?.availability ?? 'available' }
      if (ref.version !== undefined) member.expectedVersion = ref.version
      if (entry?.version !== undefined) member.observedVersion = entry.version
      if (entry?.limitations !== undefined) member.limitations = entry.limitations
      members.push(member)
      if (finding) {
        diagnostics.push({
          ...identity, severity: ref.required ? 'error' : 'warning',
          code: !ref.required && finding.code === 'REQUIRED_MEMBER_UNAVAILABLE' ? 'OPTIONAL_MEMBER_UNAVAILABLE' : finding.code,
        })
        if (ref.required && isBlocking(finding)) blocked = true
        else if (ref.required) unknown = true
      }
    }
    this.assertOpen(signal)
    const result: PreflightResult = {
      schemaVersion: 1, bundleId: parsed.data.id, manifestVersion: parsed.data.version, checkedAt,
      status: blocked ? 'blocked' : unknown ? 'unknown' : diagnostics.length ? 'partial' : 'ready',
      members, diagnostics,
      sources: [...consulted].flatMap((type) => {
        const row = sources.get(type)
        return row ? [{ ...row, revision: row.coverage === 'denied' ? null : row.revision }] : []
      }),
    }
    const { checkedAt: _checkedAt, ...decision } = result
    return {
      ...result,
      receipt: {
        schemaVersion: 1, plugin: 'gis-bundle-manifest', pluginVersion: '0.1.0',
        manifestSha256: fingerprint(parsed.data), inventorySha256: fingerprint(scope.data), resultSha256: fingerprint(result),
        decisionSha256: fingerprint(decision),
      },
    }
  }
}

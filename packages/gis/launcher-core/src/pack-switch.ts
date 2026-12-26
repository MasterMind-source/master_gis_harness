/** Signed pack previews and per-instance switch reservations owned by the launcher. */
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setImmediate as yieldToIpc } from 'node:timers/promises'
import { hostEnv, record, Refusal } from './common.ts'
import { settings, type instances } from './instances.ts'
import { prepare, type Release } from './packs.ts'
import type { Domain } from './release.ts'

type Settings = ReturnType<typeof settings>
type Store = ReturnType<typeof instances>
const developer = 'gis-pack-geoai-dev'
const flagship = 'gis-pack-workbench-all'
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u

/** Only pack choices change. A developer grant belongs to the target launch alone.
 * @param previous - Current instance settings.
 * @param msg - Private IPC request.
 * @returns Validated target settings and the non-persistable authorization decision.
 */
export function selection(previous: Settings, msg: Record<string, unknown>): {
  target: Settings
  authorize: boolean
  conflict: boolean
} {
  if (Object.keys(msg).some(key => !['action', 'id', 'packs', 'authorizeGeoaiDev', 'live'].includes(key))
    || (msg.authorizeGeoaiDev !== undefined && typeof msg.authorizeGeoaiDev !== 'boolean')) {
    throw new Refusal('INVALID_SETTINGS')
  }
  const target = settings({ ...previous, packs: msg.packs })
  const dev = target.packs.includes(developer)
  const conflict = dev && target.packs.includes(flagship)
  const authorize = dev && msg.authorizeGeoaiDev === true
  if (msg.action === 'switch-packs') {
    if (conflict) throw new Refusal('PACKS_MUTUALLY_EXCLUSIVE')
    if (dev && !authorize) throw new Refusal('DEVELOPER_GRANT_REQUIRED')
  }
  return { target, authorize, conflict }
}

function names(value: unknown, pattern: RegExp): string[] {
  if (!Array.isArray(value) || value.some(id => typeof id !== 'string' || !pattern.test(id))) {
    throw new Refusal('PACK_SET_INVALID')
  }
  return [...new Set<string>(value)].sort()
}

function difference(left: string[], right: string[]) {
  const exclude = new Set(right)
  return left.filter(name => !exclude.has(name))
}

// Read requirements from the same definitions as Doctor. A preview must never
// create a worker container, establish an engine binding or refresh a snapshot.
function requirements(target: Settings, enabled: string[]) {
  const file = join(import.meta.dirname, '../../../../scripts/gis-doctor/capability-spec.json')
  const { schemaVersion, capabilities } = record(JSON.parse(readFileSync(file, 'utf8')))
  if (schemaVersion !== 2) throw new Refusal('CHECK_DOCTOR_SPEC')
  const tiers = Object.entries(record(capabilities)).filter(([id, value]) => {
    if (!/^[a-z][a-z0-9_]+$/u.test(id)) throw new Refusal('CHECK_DOCTOR_SPEC')
    if (id === 'oci_sandbox') return target.mode === 'oci'
    const packs = names(record(value).affectedPacks, /^gis-pack-[a-z0-9-]+$/u)
    return packs.some(pack => enabled.includes(pack) || target.packs.includes(pack))
  }).map(([id]) => id)
  return { schemaVersion, mode: target.mode, engine: target.engine, capabilities: tiers }
}

type SwitchChanges = {
  addedPacks: string[]
  removedPacks: string[]
  addedTools: string[]
  removedTools: string[]
  addedDeferredTools: string[]
  removedDeferredTools: string[]
  runtimeRequirements: ReturnType<typeof requirements>
  previousDeploymentDigest: string
  targetDeploymentDigest: string
}
type SwitchPreview = {
  allowed: boolean
  mutualExclusions: string[][]
  warnings: string[]
} & (SwitchChanges | Partial<Record<keyof SwitchChanges, never>>)

/** Use one authenticated compiler and profile version for both deployment-v1 digests.
 * @param release - Pinned installed release.
 * @param domain - Launcher-selected trust domain.
 * @param dir - Private instance directory.
 * @param packConfigPath - Optional private deployment overrides.
 * @param previous - Saved choices, used only for comparison.
 * @param request - Validated requested selection.
 * @returns A conflict or the effective pack and tool changes, without patches or host paths.
 */
export function previewSwitch(release: Release, domain: Domain, dir: string, packConfigPath: string | undefined,
  previous: Settings, request: ReturnType<typeof selection>): SwitchPreview {
  const { target, authorize, conflict } = request
  const mutualExclusions = [[developer, flagship]]
  if (conflict) return { allowed: false, mutualExclusions, warnings: ['PACKS_MUTUALLY_EXCLUSIVE'] }
  if (target.packs.includes(developer) && !authorize) {
    return { allowed: false, mutualExclusions, warnings: ['DEVELOPER_GRANT_REQUIRED'] }
  }
  try {
    const { verified } = prepare(release, target.packs, authorize, domain, packConfigPath, dir, 'preview')
    const { runtime, digest: releaseDigest, index } = verified
    const manifest = join(runtime, 'packages/gis/bundle-manifest')
    const { version: bundleVersion } = record(JSON.parse(readFileSync(join(manifest, 'profiles.json'), 'utf8')))
    if (typeof bundleVersion !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9.+_-]{0,127}$/u.test(bundleVersion)) {
      throw new Refusal('PACK_SET_INVALID')
    }
    function compile(packs: string[]) {
      if (packs.some(id => !Object.hasOwn(index, id))) throw new Refusal('PACK_SET_INVALID')
      // --compose reports metadata only. Comparing an old developer deployment
      // gives no grant to prepare or relaunch that deployment.
      const result = record(JSON.parse(execFileSync(process.execPath,
        ['--no-global-search-paths', join(runtime, 'packages/gis/bundle-manifest/compile.mjs'), '--compose', ...packs,
          ...packs.includes(developer) ? ['--authorize-geoai-dev'] : []], {
          cwd: runtime, env: hostEnv(), encoding: 'utf8', stdio: 'pipe', windowsHide: true, timeout: 30_000,
        })))
      const packRevision = result.revision
      if (typeof packRevision !== 'string' || !/^[a-f0-9]{64}$/u.test(packRevision)) throw new Refusal('PACK_SET_INVALID')
      const tool = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u
      const deferredTools = names(result.deferredTools, tool)
      const tools = [...new Set([...names(result.tools, tool), ...deferredTools])].sort()
      const deploymentDigest = createHash('sha256')
        .update(JSON.stringify({ packRevision, bundleVersion, releaseDigest })).digest('hex')
      return { packs: names(result.enabledPacks, /^gis-pack-[a-z0-9-]{1,80}$/u), tools, deferredTools, deploymentDigest }
    }
    const before = compile(previous.packs)
    const after = compile(target.packs)
    const stale = before.deploymentDigest !== after.deploymentDigest
    return {
      allowed: true, mutualExclusions,
      addedPacks: difference(after.packs, before.packs), removedPacks: difference(before.packs, after.packs),
      addedTools: difference(after.tools, before.tools), removedTools: difference(before.tools, after.tools),
      addedDeferredTools: difference(after.deferredTools, before.deferredTools),
      removedDeferredTools: difference(before.deferredTools, after.deferredTools),
      runtimeRequirements: requirements(target, after.packs),
      previousDeploymentDigest: before.deploymentDigest, targetDeploymentDigest: after.deploymentDigest,
      warnings: stale ? ['WORKFLOW_APPROVALS_STALE'] : [],
    }
  } catch (error) {
    if (error instanceof Refusal) throw error
    throw new Refusal('CHECK_SBOM_AND_COMPILER')
  }
}

const reasons = ['HOST_BUSY', 'FREEZE_UNCONFIRMED', 'CHECK_PREVIOUS_CLEANUP', 'CHECK_TARGET_CLEANUP',
  'CHECK_ROLLBACK_CLEANUP', 'DEVELOPER_GRANT_REQUIRED', 'TARGET_START_FAILED', 'ROLLBACK_FAILED',
  'CHECK_SWITCH_JOURNAL', 'CHECK_INSTANCE_CONFIG', 'SWITCH_INTERRUPTED'] as const
type Reason = typeof reasons[number]
type State = 'pending' | 'freezing' | 'stopping' | 'switching' | 'starting' | 'completed'
  | 'rejected-busy' | 'rolled-back' | 'manual-recovery-required'
type Status = { operationId: string; state: State; reason?: Reason }
type Actions = {
  freeze: (operationId: string) => Promise<'busy' | 'frozen'>
  stop: () => Promise<string>
  start: (settings: Settings, authorize: boolean) => Promise<unknown>
  cleanupFailed: () => boolean
}

function recovered(row: Record<string, unknown>): Status {
  const { operationId, state } = row
  if (typeof operationId !== 'string' || !uuid.test(operationId)) throw new Refusal('CHECK_SWITCH_JOURNAL')
  const reason = reasons.find(code => code === row.reason)
  if (state === 'completed' || state === 'rejected-busy' || state === 'rolled-back' || state === 'manual-recovery-required') {
    return { operationId, state, ...(reason && { reason }) }
  }
  return { operationId, state: 'manual-recovery-required', reason: 'SWITCH_INTERRUPTED' }
}

/** Serialize switches per instance while ordinary commands and progress polls continue.
 * @param store - Private instance settings and the last journal for each instance.
 * @returns Reservation, polling, mutation guard and a shutdown barrier. Interrupted operations never replay grants.
 */
export function packSwitches(store: Store): {
  reserve: (id: string, releaseDigest: string, previous: Settings, request: ReturnType<typeof selection>,
    actions: Actions) => Status & { operationId: ReturnType<typeof randomUUID> }
  status: (operationId: unknown) => Status
  guard: (id: string, freshGrant?: boolean) => void
  readonly switching: boolean
  busy: (id: string) => boolean
  drain: () => Promise<void>
} {
  const active = new Map<string, Promise<void>>()
  const outcomes = new Map<string, Status>()
  function status(operationId: unknown) {
    if (typeof operationId !== 'string' || !uuid.test(operationId)) throw new Refusal('INVALID_OPERATION_ID')
    const current = outcomes.get(operationId)
    if (current) return { ...current }
    for (const { id } of store.list()) {
      const row = store.journal(id)
      if (row?.operationId === operationId) return recovered(row)
    }
    throw new Refusal('OPERATION_NOT_FOUND')
  }
  function guard(id: string, freshGrant = false) {
    if (active.has(id)) throw new Refusal('INSTANCE_BUSY')
    const row = store.journal(id)
    if (!row) return
    const result = outcomes.get(String(row.operationId)) ?? recovered(row)
    if (result.state !== 'manual-recovery-required') return
    if (result.reason === 'DEVELOPER_GRANT_REQUIRED' && freshGrant) return
    throw new Refusal(result.reason ?? 'CHECK_SWITCH_JOURNAL')
  }
  function reserve(id: string, releaseDigest: string, previous: Settings, request: ReturnType<typeof selection>, actions: Actions) {
    if (active.has(id)) throw new Refusal('INSTANCE_BUSY')
    const operationId = randomUUID()
    const { target, authorize } = request
    const cleanup = { previous: 'not-started', target: 'not-started', rollback: 'not-started' }
    function publish(state: State, reason?: Reason) {
      const result = { operationId, state, ...(reason && { reason }) }
      store.saveJournal(id, { ...result, timestamp: Date.now(), cleanup,
        previous: { ...previous, releaseDigest }, target: { ...target, releaseDigest } })
      outcomes.set(operationId, result)
      return { ...result }
    }
    function manual(reason: Reason) {
      publish('manual-recovery-required', reason)
    }
    async function run() {
      await yieldToIpc()
      publish('freezing')
      let reply
      try { reply = await actions.freeze(operationId) }
      catch {
        manual('FREEZE_UNCONFIRMED')
        return
      }
      if (reply === 'busy') {
        publish('rejected-busy', 'HOST_BUSY')
        return
      }
      cleanup.previous = 'pending'
      publish('stopping')
      try { await actions.stop() }
      catch {
        cleanup.previous = 'uncertain'
        manual('CHECK_PREVIOUS_CLEANUP')
        return
      }
      cleanup.previous = 'verified'
      publish('switching')
      try { store.update(id, target) }
      catch {
        manual('CHECK_INSTANCE_CONFIG')
        return
      }
      cleanup.target = 'pending'
      publish('starting')
      try { await actions.start(target, authorize) }
      catch {
        if (actions.cleanupFailed()) {
          cleanup.target = 'uncertain'
          manual('CHECK_TARGET_CLEANUP')
          return
        }
        cleanup.target = 'verified'
        publish('switching', 'TARGET_START_FAILED')
        try { store.update(id, previous) }
        catch {
          manual('CHECK_INSTANCE_CONFIG')
          return
        }
        if (previous.packs.includes(developer)) {
          manual('DEVELOPER_GRANT_REQUIRED')
          return
        }
        cleanup.rollback = 'pending'
        publish('starting', 'TARGET_START_FAILED')
        try { await actions.start(previous, false) }
        catch {
          cleanup.rollback = actions.cleanupFailed() ? 'uncertain' : 'verified'
          manual(actions.cleanupFailed() ? 'CHECK_ROLLBACK_CLEANUP' : 'ROLLBACK_FAILED')
          return
        }
        cleanup.rollback = 'running'
        publish('rolled-back', 'TARGET_START_FAILED')
        return
      }
      cleanup.target = 'running'
      publish('completed')
    }
    const receipt = publish('pending')
    active.set(id, run().catch(() => {
      // A failed journal write must leave the last durable phase unresolved.
      outcomes.set(operationId, { operationId, state: 'manual-recovery-required', reason: 'CHECK_SWITCH_JOURNAL' })
    }).finally(() => { active.delete(id) }))
    return receipt
  }
  return {
    reserve, status, guard, get switching() { return active.size > 0 }, busy: (id: string) => active.has(id),
    async drain() { await Promise.all(active.values()) },
  }
}

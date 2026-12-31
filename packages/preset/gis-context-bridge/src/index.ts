/** Profile-owned GIS discovery and workspace context composition. */
import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { FiberState, type Context } from '@deepseek-ai/cordis'
import { DiscoveryError, installDiscoveryTool } from '@deepseek-ai/dsh-gis-agent-tool-discovery'
import { isModelInvocable } from '@deepseek-ai/dsh-skill'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { LiveSource } from '@deepseek-ai/dsh-gis-plugin-catalog'
import { z } from 'zod'
import { installActivation, type ThematicActivationConfig } from './activation.ts'
import { installContext, type ContextConfig } from './context.ts'
import { installFreezeControl } from './freeze-control.ts'

export { gisContextBudgetSchema, type GisContextBudgetConfig } from './budget.ts'
export type { GisThematicActivation } from './activation.ts'
export { type GisSelectionState, type GisWorkflowState } from './request-state.ts'

export const name = 'gis-context-bridge'
export const inject = ['agents', 'tools', 'sessions', 'skills', 'systemPrompt', 'sessionProjections',
  'sandboxPolicy', 'workspaceFiles', 'gisAgentContext', 'gisPluginCatalog', 'gisAgentToolDiscovery',
  'gisPluginActivation', 'loader']

/** Host deployment settings for this plugin. */
export interface Config extends ContextConfig {
  /** Runtime profile selected by the operator. */
  profile: string
  /** Skills that may be advertised to the model. */
  modelSkillAllowlist: readonly string[]
  /** MCP tools eligible for admission. */
  mcpToolAllowlist?: readonly string[]
  /** Absolute path to a private doctor report. Missing or invalid reports give unknown readiness. */
  doctorSnapshot?: string
  /** Lifetime in milliseconds, defaulting to one minute. The report lifetime and fifteen-minute ceiling may shorten it. */
  doctorTtlMs?: number
  /** Host module configuration and authorization for deferred GIS tools. */
  thematicActivation?: ThematicActivationConfig
}

const profiles = z.array(z.object({ name: z.string(), ready: z.boolean() })).max(32)
const observedAt = z.int().nonnegative()
const packIds = z.enum([
  'gis-pack-foundation', 'gis-pack-vector-data', 'gis-pack-cartography', 'gis-pack-cartography-pro',
  'gis-pack-qgis', 'gis-pack-workbench-all', 'gis-pack-scenario-parcel-map', 'gis-pack-scenario-watershed-map',
  'gis-pack-geoai-dev',
])
const reasonCode = z.enum([
  'READY', 'PACK_NOT_SELECTED', 'CORE_RUNTIME_UNAVAILABLE', 'SANDBOX_UNAVAILABLE',
  'BROKER_QUARANTINED', 'BROKER_EXHAUSTED', 'RESOURCE_BUSY', 'GPU_BUSY', 'GPU_QUARANTINED', 'GPU_IN_USE', 'GPU_TELEMETRY_FAILED',
  'QGIS_VIEWER_UNAVAILABLE', 'QGIS_RUNTIME_UNAVAILABLE', 'CPU_WORKER_UNAVAILABLE', 'GPU_WORKER_UNAVAILABLE',
  'DEV_AUTHORIZATION_REQUIRED', 'OCI_NOT_PROBED', 'OCI_PROBE_FAILED', 'OCI_ENGINE_MISSING', 'OCI_ENDPOINT_NOT_LOCAL',
  'OCI_ENDPOINT_UNAVAILABLE', 'OCI_BINDING', 'OCI_DAEMON_UNAVAILABLE', 'OCI_IMAGE_UNAVAILABLE', 'OCI_IMAGE_MISMATCH',
  'OCI_GDAL_PROJ_FAILED', 'OCI_PROBE_TIMEOUT', 'OCI_PROBE_CLEANUP_FAILED', 'UNKNOWN',
])
const tier = z.object({
  status: z.enum(['ready', 'degraded', 'blocked']),
  affectedPacks: z.array(z.string()),
  reason: z.object({ code: reasonCode.catch('UNKNOWN') }),
}).transform(({ status, affectedPacks, reason }) => ({
  status, affectedPacks: packIds.options.filter(pack => affectedPacks.includes(pack)), reasonCode: reason.code,
}))
const capabilities = z.object({
  core_vector_table: tier, qgis_cartography: tier, geoai_cpu: tier, geoai_gpu: tier, oci_sandbox: tier, dev_authoring: tier,
})
const report = z.discriminatedUnion('schemaVersion', [
  z.object({ schemaVersion: z.literal(1), observedAt: observedAt.optional(), profiles }),
  z.object({
    schemaVersion: z.literal(2), observedAt, ttlMs: z.int().nonnegative().optional(), profiles,
    mode: z.enum(['native', 'oci']), capabilities,
  }),
])
const doctorLimit = 64 * 1024
const maxDoctorTtl = 15 * 60_000

/** Bounded report data selected for the active profile and stripped of diagnostic text. */
export type DoctorObservation = LiveSource<{
  profile: string
  ready: boolean
  mode?: 'native' | 'oci'
  capabilities?: z.infer<typeof capabilities>
}>

async function readDoctor(config: Config, signal: AbortSignal): Promise<DoctorObservation | undefined> {
  signal.throwIfAborted()
  if (!config.doctorSnapshot || !isAbsolute(config.doctorSnapshot)) return undefined
  try {
    // O_NOFOLLOW is unavailable on some hosts. Check the directory entry as well as the handle.
    const entry = await lstat(config.doctorSnapshot)
    signal.throwIfAborted()
    if (!entry.isFile()) return undefined
    await using file = await open(config.doctorSnapshot, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    signal.throwIfAborted()
    const before = await file.stat()
    signal.throwIfAborted()
    if (!before.isFile() || before.dev !== entry.dev || before.ino !== entry.ino
      || before.size <= 0 || before.size > doctorLimit) return undefined
    const bytes = Buffer.alloc(before.size + 1)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    signal.throwIfAborted()
    // An open descriptor can outlive instance cleanup or an atomic report replacement.
    const after = await lstat(config.doctorSnapshot)
    signal.throwIfAborted()
    if (!after.isFile() || before.dev !== after.dev || before.ino !== after.ino
      || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs
      || bytesRead !== before.size || after.size !== before.size) return undefined
    const result = report.safeParse(JSON.parse(bytes.subarray(0, bytesRead).toString('utf8')))
    if (!result.success) return undefined
    const [profile, duplicate] = result.data.profiles.filter(item => item.name === config.profile)
    if (!profile || duplicate) return undefined
    // A later write time cannot renew a launcher check. Standalone reports are published by rename.
    const modified = Math.floor(after.mtimeMs)
    const checked = result.data.observedAt ?? (after.birthtimeMs > 0 ? Math.floor(after.birthtimeMs) : modified)
    const now = Date.now()
    if (modified > now || checked > now) return undefined
    // The catalog retains expired source metadata and discards its readiness value.
    const publishedTtl = result.data.schemaVersion === 2 ? result.data.ttlMs : undefined
    const ttlMs = Math.min(config.doctorTtlMs ?? 60_000, publishedTtl ?? maxDoctorTtl, maxDoctorTtl)
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 0) return undefined
    return {
      observedAt: Math.min(checked, modified),
      ttlMs,
      value: { profile: profile.name, ready: profile.ready, ...(result.data.schemaVersion === 2 && {
        mode: result.data.mode, capabilities: result.data.capabilities,
      }) },
    }
  } catch {
    signal.throwIfAborted()
    return undefined
  }
}

/** Mount discovery, Session context and the optional thematic tool selector.
 * Discovery waits for the skill query and doctor file closure before reporting cancellation or failure.
 * @param ctx - Active profile.
 * @param config - Trusted deployment policy.
 * @returns Completion of projection registration and contribution setup. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  installFreezeControl(ctx)
  const skillNames = new Set(config.modelSkillAllowlist)
  const mcpNames = new Set(config.mcpToolAllowlist ?? [])
  const assertActive = (signal: AbortSignal) => {
    signal.throwIfAborted()
    if (ctx.fiber.state !== FiberState.ACTIVE) throw new DiscoveryError('DISCOVERY_UNAVAILABLE')
  }
  const readSkills = async (agent: Agent, signal: AbortSignal) => {
    const cwd = agent.session.header.cwd
    if (!cwd) return undefined
    assertActive(signal)
    const catalog = await ctx.skills.snapshot({ cwd, scope: agent, signal })
    assertActive(signal)
    return catalog.complete ? catalog.skills.filter(skill => skillNames.has(skill.name) && isModelInvocable(skill))
      .map(skill => skill.name).sort() : undefined
  }
  const readReadiness = (signal: AbortSignal) => readDoctor(config, signal)
  await installContext(ctx, config, readSkills, () =>
    installActivation(ctx, config.deferredTools ?? [], config.thematicActivation), readReadiness)
  installDiscoveryTool(ctx, config.profile, async (agent, signal) => {
    const [skillRead, doctorRead] = await Promise.allSettled([
      readSkills(agent, signal),
      readReadiness(signal),
    ])
    assertActive(signal)
    if (skillRead.status === 'rejected') throw skillRead.reason
    if (doctorRead.status === 'rejected') throw doctorRead.reason
    const skills = skillRead.value
    const doctor = doctorRead.value
    const observedAt = Date.now()
    return {
      ...(skills ? { skills: { observedAt, ttlMs: 1000, value: skills } } : {}),
      mcp: { observedAt, ttlMs: 1000, value: ctx.tools.definitions(agent).map(tool => tool.name)
        .filter(name => /^mcp__[A-Za-z0-9_-]{1,32}__[A-Za-z0-9_-]+$/u.test(name) && mcpNames.has(name)) },
      ...(doctor ? { doctor } : {}),
    }
  })
}

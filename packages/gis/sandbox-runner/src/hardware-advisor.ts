/** Cordis provider for GIS hardware measurements and placement guidance. */
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import schema from '@deepseek-ai/schemastery'
import {
  adviseHardware, hardwareFacts, hardwareGuidance, probeHardwareProfileAsync, readHardwareLeases,
  type HardwareAdvisor, type HardwareProfile,
} from '@deepseek-ai/dsh-gis-sandbox-runner/hardware'

/** Canonical plugin ID in the GIS extension inventory. */
export const name = 'gis-hardware-advisor'
const version = '0.2.2-rc.1'
/** Native registry required by the advisory tool. */
export const inject = ['tools']

/** Deployment policy for background context refresh. */
export interface Config {
  /** Maximum age of the last sample reused by context, in milliseconds. */
  guidanceTtlMs: number
}

/** Freshness window for context; the tool requests a fresh probe. */
export const Config: schema<Config> = schema.object({
  guidanceTtlMs: schema.number().step(1).min(0).max(300_000).default(60_000),
})

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Current hardware observations and placement guidance. */
    gisHardwareAdvisor: HardwareAdvisor
  }
}

const fact = {
  type: 'object', additionalProperties: false, properties: {
    name: { type: 'string', required: true }, value: { oneOf: [{ type: 'number' }, { type: 'boolean' }], required: true },
    unit: { type: 'string', required: true }, definition: { type: 'string', required: true },
    formulaVersion: { type: 'string', required: true }, sourceField: { type: 'string', required: true },
    readbackHash: { type: 'string', required: true },
  },
} as const

function receipt(profile: HardwareProfile) {
  const readbackHash = createHash('sha256').update(JSON.stringify(profile)).digest('hex')
  const verifiedFacts = hardwareFacts(profile, readbackHash)
  return {
    receiptVersion: 'gis.receipt.v2' as const, verifiedFacts,
    deliveryCard: verifiedFacts.map(({ name, value, unit, definition }) =>
      `${name}=${value}${typeof value === 'boolean' ? '' : ' ' + unit} (${definition})`).join('\n'),
  }
}

const liveProbes = { probeHardwareProfileAsync, readHardwareLeases }

/**
 * Publish the advisory service and register its point-in-time tool.
 * @param ctx - Cordis scope owning the service and tool.
 * @param config - Context sample freshness window.
 * @param probes - Hardware and lease readers for this advisor instance.
 */
export function apply(ctx: Context, config: Config, probes = liveProbes): void {
  const ended = new AbortController()
  let pending: Promise<HardwareProfile> | undefined
  let sample: { profile: HardwareProfile; at: number } | undefined

  const advisor: HardwareAdvisor = {
    async probe(signal) {
      signal.throwIfAborted()
      ended.signal.throwIfAborted()
      pending ??= probes.probeHardwareProfileAsync(ended.signal).then((profile) => {
        sample = { profile, at: performance.now() }
        return profile
      }).finally(() => { pending = undefined })
      const profile = await pending
      signal.throwIfAborted()
      return profile
    },
    async guidance(signal) {
      signal.throwIfAborted()
      ended.signal.throwIfAborted()
      if (sample && performance.now() - sample.at < config.guidanceTtlMs) {
        const { broker, gpuLeases } = probes.readHardwareLeases()
        const cached = sample.profile
        // CPU and RAM occupancy can refresh independently. Changed GPU eligibility requires new sandbox probes.
        if ((broker.status === 'read_error') === (cached.broker?.status === 'read_error')
          && isDeepStrictEqual(gpuLeases?.busyGpuUuids, cached.gpuLeases?.busyGpuUuids)
          && isDeepStrictEqual(gpuLeases?.quarantinedGpuUuids, cached.gpuLeases?.quarantinedGpuUuids)) {
          return hardwareGuidance({ ...cached, broker })
        }
      }
      const profile = await this.probe(signal)
      return hardwareGuidance(profile)
    },
  }

  ctx.provide('gisHardwareAdvisor', advisor)
  ctx.effect(() => async () => {
    ended.abort()
    try {
      await pending
    } catch (error) {
      if (error !== ended.signal.reason) throw error
    }
  }, 'settle GIS hardware probes on disposal')
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'gis_hardware_advise',
    description: 'Check host hardware and verified GIS sandbox access. Recommend placement for a workload with CPU thread and memory limits.',
    parameters: {
      workload: {
        type: 'string', enum: ['cpu', 'reviewed-gpu', 'arbitrary-gpu'],
        description: 'Workload class. Defaults to CPU. GPU advice does not grant execution.',
      },
      minVramMiB: { type: 'integer', description: 'Minimum free GPU memory in MiB. Use a nonnegative safe integer.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        success: { type: 'boolean', const: true, required: true },
        plugin: { type: 'string', const: name, required: true },
        pluginVersion: { type: 'string', const: version, required: true },
        tool: { type: 'string', const: 'gis_hardware_advise', required: true },
        callId: { type: 'string', required: true },
        sessionId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true },
        receiptVersion: { type: 'string', const: 'gis.receipt.v2', required: true },
        profile: { type: 'object', additionalProperties: true, required: true },
        advice: { type: 'object', additionalProperties: true, required: true },
        verifiedFacts: { type: 'array', items: fact, required: true },
        deliveryCard: { type: 'string', required: true },
      } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute({ workload, minVramMiB }, { signal, callId, agent }) {
      if (minVramMiB !== undefined && (!Number.isSafeInteger(minVramMiB) || minVramMiB < 0)) {
        throw new ToolArgsError(['minVramMiB must be a nonnegative safe integer'])
      }
      const profile = await advisor.probe(signal)
      const advice = adviseHardware(profile, {
        ...workload !== undefined ? { workload } : {},
        ...minVramMiB !== undefined ? { minVramMiB } : {},
      })
      const identity = { success: true, plugin: name, pluginVersion: version, tool: 'gis_hardware_advise',
        callId, sessionId: agent?.session.id ?? null } as const
      return { ...identity, profile, advice, ...receipt(profile) }
    },
  })))
}

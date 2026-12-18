/** Profile-owned GIS discovery and workspace context composition. */
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { installDiscoveryTool } from '@deepseek-ai/dsh-gis-agent-tool-discovery'
import { isModelInvocable } from '@deepseek-ai/dsh-skill'
import { z } from 'zod'
import { installContext, type ContextConfig } from './context.ts'

export const name = 'gis-context-bridge'
export const inject = ['agents', 'tools', 'sessions', 'skills', 'systemPrompt', 'sessionProjections',
  'sandboxPolicy', 'workspaceFiles', 'gisAgentContext', 'gisPluginCatalog', 'gisAgentToolDiscovery']

/** Host deployment settings for this plugin. */
export interface Config extends ContextConfig {
  /** Runtime profile selected by the operator. */
  profile: string
  /** Skills that may be advertised to the model. */
  modelSkillAllowlist: readonly string[]
  /** MCP tools eligible for admission. */
  mcpToolAllowlist?: readonly string[]
  /** Recorded runtime readiness check. */
  doctorSnapshot?: string
  /** Lifetime of the environment check in milliseconds. */
  doctorTtlMs?: number
}

const report = z.object({
  schemaVersion: z.literal(1),
  profiles: z.array(z.object({ name: z.string(), ready: z.boolean() })).max(32),
})
const doctorLimit = 64 * 1024
const maxDoctorTtl = 15 * 60_000

async function readDoctor(config: Config, signal: AbortSignal) {
  if (!config.doctorSnapshot || !isAbsolute(config.doctorSnapshot)) return undefined
  try {
    await using file = await open(config.doctorSnapshot, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const before = await file.stat()
    if (!before.isFile() || before.size <= 0 || before.size > doctorLimit) return undefined
    const bytes = Buffer.alloc(before.size + 1)
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
    const after = await file.stat()
    signal.throwIfAborted()
    if (before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || bytesRead !== before.size) return undefined
    const result = report.safeParse(JSON.parse(bytes.subarray(0, bytesRead).toString('utf8')))
    if (!result.success) return undefined
    const profile = result.data.profiles.find(item => item.name === config.profile)
    if (!profile) return undefined
    return {
      observedAt: Math.floor(after.mtimeMs),
      ttlMs: Math.min(config.doctorTtlMs ?? 60_000, maxDoctorTtl),
      value: { profile: profile.name, ready: profile.ready },
    }
  } catch {
    signal.throwIfAborted()
    return undefined
  }
}

/** Mount the profile's read-only tool and fixed/runtime context contributions. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const skillNames = new Set(config.modelSkillAllowlist)
  const mcpNames = new Set(config.mcpToolAllowlist ?? [])
  await installContext(ctx, config)
  installDiscoveryTool(ctx, config.profile, async (agent, signal) => {
    const cwd = agent.session.header.cwd
    const [catalog, doctor] = await Promise.all([
      cwd === undefined ? undefined : ctx.skills.snapshot({ cwd, scope: agent, signal }),
      readDoctor(config, signal),
    ])
    const observedAt = Date.now()
    return {
      ...(catalog?.complete ? {
        skills: { observedAt, ttlMs: 1000, value: catalog.skills
          .filter(skill => skillNames.has(skill.name) && isModelInvocable(skill)).map(skill => skill.name) },
      } : {}),
      mcp: { observedAt, ttlMs: 1000, value: ctx.tools.definitions(agent).map(tool => tool.name)
        .filter(name => /^mcp__[A-Za-z0-9_-]{1,32}__[A-Za-z0-9_-]+$/u.test(name) && mcpNames.has(name)) },
      ...(doctor ? { doctor } : {}),
    }
  })
}

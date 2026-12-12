/** Register the fixed OGC API - Processes raster subset client. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { output, parameters, tool } from './contract.ts'
import { OgcRunner } from './runner.ts'

/** One-use authorization bound to a Session and an exact raster request. */
export interface Approval {
  ref: string
  sessionId: string
  bbox: number[]
  outputDir: string
  expiresAt: string
}

/** Operator-approved server identity, source dataset, and permitted requests. */
export interface Config {
  workspaceRoot: string
  endpointRef: string
  origin: string
  caPath: string
  caSha256: string
  conformanceSha256: string
  openapiSha256: string
  descriptionSha256: string
  schemaRevision: string
  assetRef: string
  sourceRevision: string
  sourcePath: string
  sourceSha256: string
  approvalRoot: string
  approvals: Approval[]
  timeoutMs: number
}

export const name = 'gis-ext-ogc-processes'
export const inject = ['sessions', 'tools', 'subprocess', 'sandboxPolicy']
export const Config: z<Config> = z.object({
  workspaceRoot: z.string().required(), endpointRef: z.string().required(), origin: z.string().required(),
  caPath: z.string().required(), caSha256: z.string().required(), conformanceSha256: z.string().required(),
  openapiSha256: z.string().required(), descriptionSha256: z.string().required(), schemaRevision: z.string().required(),
  assetRef: z.string().required(), sourceRevision: z.string().required(), sourcePath: z.string().required(),
  sourceSha256: z.string().required(), approvalRoot: z.string().required(), approvals: z.array(z.object({
    ref: z.string().required(), sessionId: z.string().required(), bbox: z.array(z.number()).required(),
    outputDir: z.string().required(), expiresAt: z.string().required(),
  })).required(),
  timeoutMs: z.number().step(1).min(1000).max(20_000).default(12_000),
})

/** @param ctx - native DSH services. @param config - approved endpoint, data and calls. */
export async function apply(ctx: Context, config: Config) {
  const runner = new OgcRunner(ctx, config)
  await runner.preflight()
  ctx.effect(() => {
    const unregister = ctx.tools.register(defineTool({
      name: tool,
      description: 'Run an explicitly approved synchronous OGC raster subset on the pinned HTTPS service. Publish the independently verified GeoTIFF and receipt.',
      parameters,
      output: { schema: output, render: (_args, value) => [{type:'text',text:JSON.stringify(value)}] },
      execute: (args, exec) => runner.execute(args, exec),
    }))
    return async () => { unregister(); await runner.dispose() }
  })
}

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
  /** Reference used to select the approval. */
  ref: string
  /** Session authorized for this operation. */
  sessionId: string
  /** Geographic extent covered by the approval. */
  bbox: number[]
  /** Directory approved for published results. */
  outputDir: string
  /** Time after which this approval is invalid. */
  expiresAt: string
}

/** Operator-approved server identity, source dataset, and permitted requests. */
export interface Config {
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Reference to the approved service endpoint. */
  endpointRef: string
  /** Approved origin for service requests. */
  origin: string
  /** Ca path specified by the data provider. */
  caPath: string
  /** Expected SHA-256 digest of the ca. */
  caSha256: string
  /** Expected SHA-256 digest of the conformance. */
  conformanceSha256: string
  /** Expected SHA-256 digest of the openapi. */
  openapiSha256: string
  /** Expected SHA-256 digest of the description. */
  descriptionSha256: string
  /** Expected revision of the schema. */
  schemaRevision: string
  /** Identifier of the approved asset. */
  assetRef: string
  /** Expected revision of the source. */
  sourceRevision: string
  /** Path to the approved source file. */
  sourcePath: string
  /** Expected SHA-256 digest of the source. */
  sourceSha256: string
  /** Root directory for operator approvals. */
  approvalRoot: string
  /** Operator approvals for the requested resources. */
  approvals: Approval[]
  /** Execution deadline in milliseconds. */
  timeoutMs: number
}

/** Canonical plugin identity. */
export const name = 'gis-ext-ogc-processes'
/** Native dependencies used by this client. */
export const inject = ['sessions', 'tools', 'subprocess', 'sandboxPolicy']
/** One approved source per deployment. */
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
  const runner = new OgcRunner(ctx, Object.assign({}, config))
  await runner.preflight()
  ctx.effect(() => {
    const unregister = ctx.tools.register(defineTool({
      name: tool,
      description: 'Run one approved sync raster subset on pinned loopback HTTPS. Check the receipt. Never retry an unknown submission.',
      parameters,
      output: { schema: output, render: (_args, value) => [{ type:'text',text:JSON.stringify(value) }] },
      execute: (args, exec) => runner.execute(args, exec),
    }))
    return async () => { unregister(); await runner.dispose() }
  })
}

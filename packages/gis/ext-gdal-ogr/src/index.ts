/** Bounded external GDAL/OGR provider adapter. @module */
import type { Context } from '@deepseek-ai/cordis'

import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import { GdalOgrRunner } from './runner.ts'
import { outputSpec, parameters, providerTool } from './schema.ts'

export const name = 'dsh-gis-ext-gdal-ogr'
export const inject = ['tools']

/** Host deployment settings for this plugin. */
export interface Config {
  /** Python executable for the configured worker. */
  python: string
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Canonical asset registry root when Recipe packs are enabled. */
  assetRegistryRoot?: string
  /** GDAL version required by the deployment. */
  gdalVersion: string
  /** Maximum file bytes allowed by the deployment. */
  maxFileBytes: number
  /** Maximum features allowed by the deployment. */
  maxFeatures: number
  /** Maximum cells allowed by the deployment. */
  maxCells: number
  /** Maximum output bytes allowed by the deployment. */
  maxOutputBytes: number
  /** Memory budget in bytes. */
  memoryBytes: number
  /** Execution deadline in milliseconds. */
  timeoutMs: number
}

export const Config: z<Config> = z.object({
  assetRegistryRoot: z.string(),
  python: z.string().required(), workspaceRoot: z.string().required(), gdalVersion: z.string().required(),
  maxFileBytes: z.number().required(), maxFeatures: z.number().required(), maxCells: z.number().required(),
  maxOutputBytes: z.number().required(), memoryBytes: z.number().required(), timeoutMs: z.number().required(),
})

export function apply(ctx: Context, config: Config): void {
  const runner = new GdalOgrRunner(ctx, config, fileURLToPath(new URL('./backend.py', import.meta.url)))
  ctx.effect(() => {
    const stop = ctx.tools.register(defineTool({
      name: providerTool,
      description: 'Run a bounded GDAL or OGR recipe. Vector recipes require GeoPackage. For GeoJSON with an optional attribute CSV, '
        + 'use schema-clean. Run dataset.schema_validate, then dataset.attributes.clean to write a fresh .gpkg. '
        + 'No arbitrary command, SQL, URL, VFS path, or overwrite is allowed.',
      parameters,
      output: { schema: outputSpec, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, exec) {
        const session = exec.agent?.session
        const cwd = session?.header.cwd
        if (!session || !cwd) throw Object.assign(new Error('WORKSPACE_REQUIRED: A Session workspace is required'), { code: 'WORKSPACE_REQUIRED' })
        return runner.execute(args, cwd, exec.signal, { sessionId: session.id, callId: exec.callId })
      },
    }))
    return async () => { stop(); await runner.dispose() }
  })
}

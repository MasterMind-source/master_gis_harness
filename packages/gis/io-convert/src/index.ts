/** Native fixed-profile GDAL conversion tool. @module */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-subprocess'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import { Converter } from './runner.ts'
import { parameterSchema, outputSpec } from './schema.ts'

export const name = 'dsh-gis-io-convert'
export const inject = ['subprocess', 'tools']
/** Explicit worker paths, workspace authorization and per-call budgets. */
export interface Config {
  /** Python executable for the configured worker. */
  python: string
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Manifest identifying the approved runtime files. */
  runtimeManifest: string
  /** Maximum file bytes allowed by the deployment. */
  maxFileBytes: number
  /** Maximum batch bytes allowed by the deployment. */
  maxBatchBytes: number
  /** Maximum features allowed by the deployment. */
  maxFeatures: number
  /** Maximum cells allowed by the deployment. */
  maxCells: number
  /** Maximum output bytes allowed by the deployment. */
  maxOutputBytes: number
  /** Execution deadline in milliseconds. */
  timeoutMs: number
}


export const Config: z<Config> = z.object({
  python: z.string().required(), workspaceRoot: z.string().required(), runtimeManifest: z.string().required(),
  maxFileBytes: z.number().required(), maxBatchBytes: z.number().required(),
  maxFeatures: z.number().required(), maxCells: z.number().required(),
  maxOutputBytes: z.number().required(), timeoutMs: z.number().required(),
})

/** @param ctx - native tool and subprocess services. @param config - explicit runtime, workspace and budgets. */
export function apply(ctx: Context, config: Config): void {
  const converter = new Converter(ctx, config, fileURLToPath(new URL('./backend.py', import.meta.url)))
  const tool = defineTool({
    name: 'gis_io_convert.batch',
    description: 'Convert GeoJSON ↔ GeoPackage or ENVI ↔ GeoTIFF in strict mode. Use raster_envi_remote_to_gtiff for multispectral .dat + .hdr to keep raw DN with default scale/offset and a hashed .envi.json companion (reflectance scale factor, wavelength, fwhm, bbl, description and band names). Use vector_shp_to_gpkg for .shp + .shx + .dbf + .prj and optional .cpg, including projected CRS. Rejects extra sidecars. Publishes a new workspace directory after full readback QC. Scientific validity remains unverified.',
    parameters: parameterSchema,
    output: { schema: outputSpec, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      if (!exec.agent) throw Object.assign(new Error('WORKSPACE_REQUIRED: native Agent context is required'), { code: 'WORKSPACE_REQUIRED' })
      return converter.convert(args, {
        sessionId: exec.agent.id, cwd: exec.agent.session.header.cwd, callId: exec.callId, signal: exec.signal,
      })
    },
  })
  ctx.effect(() => {
    const unregister = ctx.tools.register(tool)
    return async () => { unregister(); await converter.dispose() }
  })
}

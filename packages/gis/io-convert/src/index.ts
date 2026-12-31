/** Native fixed-profile GDAL conversion tool. @module */
import { withComposite } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import type { Context } from '@deepseek-ai/cordis'

import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { fileURLToPath } from 'node:url'
import { FormatDecoder, type FormatDecodeExtensionConfig } from './format-decode.ts'
import { formatDecodeTool } from './format-decode-tool.ts'
import { Converter } from './runner.ts'
import { parameterSchema, outputSpec } from './schema.ts'

export type { FormatDecodeRequest } from './format-decode-request.ts'
export type { FormatDecodeErrorCode } from './format-decode-error.ts'
export type { BuiltinFormatDecoder, CodecDecodeResult, FormatDecodeExtensionConfig, FormatDecodeFile, FormatDecodeResult } from './format-decode.ts'
export type { ScientificDecodedArtifact } from './scientific-decode.ts'

export const name = 'dsh-gis-io-convert'
export const inject = ['tools']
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
  /** Approved codec store and public trust settings. */
  extensions?: FormatDecodeExtensionConfig
}

export const Config: z<Config> = z.object({
  python: z.string().required(), workspaceRoot: z.string().required(), runtimeManifest: z.string().required(),
  maxFileBytes: z.number().required(), maxBatchBytes: z.number().required(),
  maxFeatures: z.number().required(), maxCells: z.number().required(),
  maxOutputBytes: z.number().required(), timeoutMs: z.number().required(),
  extensions: z.object({ storeRoot: z.string(), publicKeyPath: z.string(),
    trustDomain: z.union(['release', 'dev-test', 'local-authoring']),
    revocationPublicKeyPath: z.string() }),
})

/** @param ctx - Native DSH services required by the adapter. @param config - explicit runtime, workspace and budgets. */
export function apply(ctx: Context, config: Config): void {
  const converter = new Converter(ctx, config, fileURLToPath(new URL('./backend.py', import.meta.url)))
  const decoder = new FormatDecoder(config)
  const tool = withComposite(ctx, defineTool({
    name: 'gis_io_convert.batch',
    description: 'Convert GeoJSON ↔ GeoPackage or ENVI ↔ GeoTIFF in strict mode. To join a CSV to existing GeoJSON or GeoPackage geometry, use schema-clean directly with dataset.schema_validate and dataset.attributes.clean. '
      + 'Use raster_envi_remote_to_gtiff for multispectral .dat + .hdr to keep raw DN with default scale/offset and a hashed .envi.json companion (reflectance scale factor, wavelength, fwhm, bbl, description and band names). Use vector_shp_to_gpkg for .shp + .shx + .dbf + .prj and optional .cpg, including projected CRS. Rejects extra sidecars. Publishes a new workspace directory after full readback QC. Scientific validity remains unverified.',
    parameters: parameterSchema,
    output: { schema: outputSpec, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      if (!exec.agent) throw Object.assign(new Error('WORKSPACE_REQUIRED: native Agent context is required'), { code: 'WORKSPACE_REQUIRED' })
      return converter.convert(args, {
        sessionId: exec.agent.id, cwd: exec.agent.session.header.cwd, callId: exec.callId, signal: exec.signal,
      })
    },
  }), import.meta.url,
  'Import one UTF-8 CSV or XLS/XLSX with confirmed WGS84 (EPSG:4326) coordinates. Use only composite.inputs [path], composite.output (new .gpkg or .geojson) and composite.options {longitude, latitude} or {wkt} naming columns. Omit layer, crs and batch fields. The GPKG output layer is clean. Trims values and removes duplicate rows. Preserve the original.', config)
  ctx.effect(() => {
    const unregister = ctx.tools.register(tool)
    return async () => { unregister(); await converter.dispose() }
  })
  ctx.effect(() => {
    const unregister = ctx.tools.register(formatDecodeTool(decoder))
    return async () => { unregister(); await decoder.dispose() }
  })
}

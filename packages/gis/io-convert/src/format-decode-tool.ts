/** Model-facing schema and Cordis execution carrier for format decoding. */
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { formatDecodeLimits } from './format-decode-request.ts'
import type { FormatDecoder } from './format-decode.ts'

/** @param decoder - Plugin-owned decoder. @returns Tool definition with Session workspace authorization. */
export function formatDecodeTool(decoder: FormatDecoder): ToolDefinition {
  return {
    name: 'gis_format_decode',
    description: 'Decode a GIS dataset offline. Specify the format and scientific selectors explicitly. Choose an approved codec or pin its snapshot for repeatable execution.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['input_path'],
      properties: {
        input_path: { type: 'string', description: 'Dataset path relative to the Session workspace.' },
        output_dir: { type: 'string', description: 'New workspace directory for verified artifacts and result.json.' },
        output_path: { type: 'string', description: 'New workspace file for a single verified artifact. Omit output_dir when using this field.' },
        format: { type: 'string', description: 'Format tag such as netcdf, hdf5, zarr, cog or geoparquet. Use an exact tag for custom formats.' },
        variable: { type: 'string', description: 'Exact variable name or group-qualified path. Required for multidimensional formats.' },
        time_slice: { oneOf: [{ type: 'integer' }, { type: 'string' }], description: 'Zero-based time index, UTC ISO timestamp or none for an absent time axis.' },
        level: { oneOf: [{ type: 'number' }, { type: 'string', const: 'none' }], description: 'Numeric vertical coordinate in source units or none for an absent vertical axis.' },
        crs: { type: 'string', description: 'Explicit CRS authority code such as EPSG:4326.' },
        qa_mask: {
          type: 'object', additionalProperties: false, required: ['variable', 'accepted_values'],
          properties: { variable: { type: 'string' }, accepted_values: { type: 'array', items: { type: 'integer' } } },
          description: 'Exact QA variable and distinct integer values to retain.',
        },
        target_grid: {
          oneOf: [
            { type: 'string', const: 'native' },
            {
              type: 'object', additionalProperties: false, required: ['bounds', 'width', 'height'],
              properties: {
                bounds: { type: 'array', items: { type: 'number' } }, width: { type: 'integer' }, height: { type: 'integer' },
              },
            },
          ],
          description: 'Explicit bounds [xmin, ymin, xmax, ymax] in crs and grid width and height, or native for a unique source grid.',
        },
        max_decompressed_bytes: {
          type: 'integer', default: formatDecodeLimits.max_decompressed_bytes.default,
          description: `Decoded byte limit. Maximum ${formatDecodeLimits.max_decompressed_bytes.max}.`,
        },
        max_chunks: {
          type: 'integer', default: formatDecodeLimits.max_chunks.default,
          description: `Chunk count limit. Maximum ${formatDecodeLimits.max_chunks.max}.`,
        },
        codec_extension_id: { type: 'string', description: 'Exact approved codec ID. Required if multiple enabled codecs match a tag.' },
        extension_id: { type: 'string', description: 'Alias for codec_extension_id. Supply one ID field.' },
        capability_tag: { type: 'string', description: 'Exact signed capability tag. Defaults to the format tag for codec lookup.' },
        snapshot_id: { type: 'string', description: 'Frozen codec snapshot SHA-256 from approved extension discovery.' },
        expected_manifest_sha256: { type: 'string', description: 'Optional expected SHA-256 of the signed manifest.' },
        params: { type: 'object', additionalProperties: true, description: 'Parameters matching the signed codec schema.' },
        codec_params: { type: 'object', additionalProperties: true, description: 'Alias for params. Supply one parameter object.' },
      },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false, required: ['value', 'files', 'format'],
        properties: {
          format: { type: 'string' }, value: { type: 'object', additionalProperties: true },
          files: {
            type: 'array', items: {
              type: 'object', additionalProperties: false, required: ['path', 'size_bytes', 'sha256'],
              properties: { path: { type: 'string' }, size_bytes: { type: 'integer' }, sha256: { type: 'string' } },
            },
          },
          extension_id: { type: 'string' }, snapshot_id: { type: 'string' }, manifest_sha256: { type: 'string' },
          image: { type: 'string', enum: ['cpu', 'sci'] },
          sandbox: {
            type: 'object', additionalProperties: false,
            required: ['backend', 'image', 'network', 'exitCode', 'durationMs', 'readback_verified'],
            properties: {
              backend: { type: 'string', enum: ['L1_BWRAP', 'L1_OCI'] }, image: { type: 'string' },
              network: { type: 'string', const: 'none' }, exitCode: { type: 'integer', const: 0 },
              durationMs: { type: 'integer' }, readback_verified: { type: 'boolean', const: true },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: (args, exec) => decoder.decode(args, exec.agent?.session.header.cwd, exec.signal),
  }
}

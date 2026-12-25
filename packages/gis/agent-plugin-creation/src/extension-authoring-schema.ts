/** Model-facing arguments for the authorized dev extension authoring tool. */
import type { JsonSchemaNode, ObjectJsonSchema, ToolDefinition } from '@deepseek-ai/dsh-tools'

const pythonInvoke = 'The worker reads {entrypoint, request} JSON from stdin. The callable takes one request with '
  + 'protocol gis.extension.invoke.v1, kind, params, inputs (paths under /input), and output_dir (/output). '
  + 'Return {value: object, files: string[]} with the exact names of flat files written under /output. '
  + 'Use [] for JSON-only output. The worker writes the reserved result.json from the return value. Keep stdout free of result data.'

const codecInvoke = 'Custom text codecs decode one sample through request.inputs.source. request.decode contains format, optional crs, '
  + 'max_decompressed_bytes, max_chunks, and input_path equal to inputs.source. The Host sets both paths.'

const qgisInvoke = 'QGIS uses a CPU operator manifest with entrypoint adapter.run in adapter.py and a capability tag matching '
  + 'contract.kind (qgis_script or qgis_model). contract.artifact names the only other payload file. '
  + 'Use a projected GeoPackage staged as source.gpkg in offline OCI. The Host supplies the adapter and pins the QGIS backend.'

/** Exact adapter bytes required by the custom QGIS verifier. */
export const qgisAuthoringAdapter = 'def run(request):\n    raise RuntimeError("Use gis_ext_qgis_processing.run")\n'

function closed(properties: Record<string, JsonSchemaNode>, optional: readonly string[] = []) {
  return {
    type: 'object', additionalProperties: false, properties,
    required: Object.keys(properties).filter(name => !optional.includes(name)),
  } satisfies ObjectJsonSchema
}

const fileText = { type: 'string', description: 'Complete UTF-8 file contents.' } satisfies JsonSchemaNode
const file = closed({
  name: { type: 'string', description: 'Payload-relative filename. Use forward slashes for package directories.' },
  text: fileText,
})
const sample = closed({
  name: { type: 'string', description: 'Flat sample filename with its original extension.' },
  text: { type: 'string', description: 'Small UTF-8 trial input.' },
})
const python = {
  entrypoint: closed({
    runtime: { type: 'string', const: 'python' },
    module: { type: 'string', description: 'Dotted module matching exactly one .py file or package __init__.py in files.' },
    callable: { type: 'string', description: 'One undecorated synchronous function taking exactly one request argument.' },
  }),
  files: { type: 'array', items: file },
  capability_tags: { type: 'array', items: { type: 'string' }, description: 'Nonempty list of unique capability tags.' },
  schema: { type: 'object', additionalProperties: true, description: 'Manifest parameter schema in the DSH object JSON Schema subset.' },
  output_schema: { type: 'object', additionalProperties: true, description: 'Optional manifest contract.output_schema for the returned value object.' },
  params: { type: 'object', additionalProperties: true, description: 'Trial arguments matching the manifest parameter schema.' },
  image_profile: { type: 'string', enum: ['cpu', 'sci'] },
} satisfies Record<string, JsonSchemaNode>

const qgisSample = closed({
  path: { type: 'string', description: 'Authorized workspace-relative path to the sample GeoPackage.' },
  layer: { type: 'string', description: 'Input layer in that GeoPackage.' },
})
const processingArtifact = (description: string) => closed({
  name: { type: 'string', description },
  text: fileText,
})

/** Tool description and parameters for the dev Host to bind to its authorized executor. */
export const extensionAuthoringSchema = {
  description: 'Author and run one offline trial of a Python operator, custom text codec, or custom QGIS Processing extension. '
    + pythonInvoke + ' ' + codecInvoke + ' ' + qgisInvoke
    + ' A .py script uses only DISTANCE in params. A .model3 model uses {}. '
    + 'Revise the candidate at most once and only when selfRepair is once. Stop immediately on cleanup, trust, revocation, or security failures. '
    + 'A passing trial requires human approval before publication.',
  parameters: closed({
    extension_id: { type: 'string', description: 'Extension ID starting with a lowercase letter. Use lowercase letters, digits, underscores and hyphens, up to 96 characters.' },
    version: { type: 'string', description: 'Extension version, for example 1.0.0. The Host supplies created_at and owns approval, signing and snapshot identity.' },
    candidate: {
      description: 'Select one candidate kind and supply its files and offline trial sample.',
      oneOf: [
        { ...closed({
          kind: { type: 'string', const: 'operator' },
          ...python,
          inputs: { type: 'array', items: sample, description: 'Optional named text samples available as request.inputs.' },
        }, ['inputs', 'output_schema']), description: 'Python operator manifest with kind operator. ' + pythonInvoke },
        { ...closed({
          kind: { type: 'string', const: 'codec' },
          ...python,
          input: sample,
          decode: closed({
            format: { type: 'string', description: 'Custom text format matching a capability tag. NetCDF, HDF5 and Zarr use built-in decoders.' },
            crs: { type: 'string', description: 'Optional authority:code coordinate reference system, for example EPSG:3857.' },
            max_decompressed_bytes: { type: 'integer', description: 'Positive output bound up to 16 MiB. Defaults to 16 MiB.' },
            max_chunks: { type: 'integer', description: 'Positive chunk bound up to 65,536. Defaults to 4,096.' },
          }, ['crs', 'max_decompressed_bytes', 'max_chunks']),
        }, ['output_schema']), description: 'Python codec manifest with kind codec. ' + codecInvoke + ' Use the operator return format.' },
        { ...closed({
          kind: { type: 'string', const: 'qgis' },
          input: qgisSample,
          processing: {
            oneOf: [
              closed({
                kind: { type: 'string', const: 'qgis_script' },
                artifact: processingArtifact('Flat .py filename other than adapter.py. Define one QgsProcessingAlgorithm with INPUT, DISTANCE and OUTPUT.'),
                params: closed({ DISTANCE: { type: 'number', description: 'Script distance in metres from 0.001 to 100000.' } }),
              }),
              closed({
                kind: { type: 'string', const: 'qgis_model' },
                artifact: processingArtifact('Flat .model3 filename. Use audited native children with INPUT and one vector destination.'),
                params: closed({}),
              }),
            ],
          },
        }), description: 'Custom QGIS Processing. ' + qgisInvoke },
      ],
    },
  }),
} satisfies Pick<ToolDefinition, 'description' | 'parameters'>

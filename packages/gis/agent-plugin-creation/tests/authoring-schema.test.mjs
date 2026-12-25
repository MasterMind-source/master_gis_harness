import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assertObjectJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { extensionAuthoringSchema, qgisAuthoringAdapter } from '../src/index.ts'

const { description, parameters } = extensionAuthoringSchema
const brief = { extension_id: 'survey-demo', version: '1' }
const object = { type: 'object', additionalProperties: false }
const python = {
  entrypoint: { runtime: 'python', module: 'worker', callable: 'run' },
  image_profile: 'cpu', capability_tags: ['survey'], schema: object, params: {},
  files: [{ name: 'worker.py', text: 'def run(request): return {"value": {}, "files": []}' }],
}
const input = { name: 'sample.txt', text: 'sample' }
const codec = { ...python, kind: 'codec', input, decode: { format: 'survey', max_chunks: 2 } }
const qgis = { kind: 'qgis', input: { path: 'data/example.gpkg', layer: 'roads' } }
const script = {
  kind: 'qgis_script', artifact: { name: 'distance.py', text: '# Processing script' }, params: { DISTANCE: 10 },
}
const model = {
  kind: 'qgis_model', artifact: { name: 'outline.model3', text: '<model/>' }, params: {},
}

test('dev authoring schema documents each offline execution contract', () => {
  assertObjectJsonSchema(parameters)
  assert.match(description, /stdin.*gis\.extension\.invoke\.v1.*result\.json/)
  assert.match(description, /inputs\.source.*decode.*input_path/)
  assert.match(description, /adapter\.py.*\.py script.*DISTANCE.*\.model3 model uses \{\}/)
  assert.match(description, /at most once.*Stop immediately on cleanup, trust, revocation, or security/)
  const [operator, codec, qgis] = parameters.properties.candidate.oneOf
  assert.match(operator.properties.entrypoint.properties.callable.description, /undecorated synchronous function/)
  assert.match(operator.properties.entrypoint.properties.module.description, /\.py file or package __init__\.py/)
  assert.match(codec.description, /inputs\.source.*format.*crs.*max_decompressed_bytes.*max_chunks/)
  assert.match(codec.properties.decode.properties.format.description, /matching a capability tag/)
  assert.match(qgis.description, /adapter\.run.*contract\.kind.*contract\.artifact.*source\.gpkg/)
  assert.equal(qgisAuthoringAdapter, 'def run(request):\n    raise RuntimeError("Use gis_ext_qgis_processing.run")\n')
})

test('accepts each candidate kind and denies authority fields and mismatched trial arguments', () => {
  function validate(candidate, root = {}) {
    return validateJsonSchemaValue(parameters, { ...brief, candidate, ...root })
  }
  const operator = { ...python, kind: 'operator', inputs: [input] }
  for (const candidate of [operator, codec, { ...qgis, processing: script }, { ...qgis, processing: model }]) {
    assert.deepEqual(validate(candidate), [])
  }
  for (const candidate of [
    { ...operator, decode: codec.decode },
    { ...operator, entrypoint: { ...operator.entrypoint, runtime: 'node' } },
    { ...operator, schema: 'object' },
    { ...codec, input: undefined },
    { ...codec, decode: { ...codec.decode, input_path: '/input/sample.txt' } },
    { ...codec, decode: { format: 'survey', max_chunks: 1.5 } },
    { ...qgis, processing: { ...script, params: {} } },
    { ...qgis, processing: { ...script, params: { DISTANCE: '10' } } },
    { ...qgis, processing: { ...model, params: script.params } },
    { ...qgis, processing: { ...model, executable: '/bin/qgis_process' } },
  ]) {
    assert.notDeepEqual(validate(candidate), [], JSON.stringify(candidate))
  }
  for (const authority of ['approvedBy', 'trialProof', 'storeRoot', 'keyDirectory', 'snapshot_id']) {
    assert.notDeepEqual(validate(operator, { [authority]: 'model-supplied' }), [])
  }
})

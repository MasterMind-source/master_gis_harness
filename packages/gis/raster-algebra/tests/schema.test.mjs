import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parameterSchemaSpecToJsonSchema, valueSchemaSpecToJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { algebraParameters, reclassParameters, outputSpec } from '../src/schema.ts'

const mask = { path: 'mask.tif', band: 1, trueValues: [1], falseValues: [0], unknownValues: [2] }
const algebra = { inputs: [{ path: 'input.tif', band: 1, id: 'a' }], expression: 'a', output: 'out', outputType: 'Float32', outputNoData: 'preserve_or_explicit', maskMode: 'all_inputs_valid', explicitMask: null, blockSize: 128 }
const reclass = { input: { path: 'input.tif', band: 1 }, mask, mapping: [{ when: 'true', minInclusive: 0, maxExclusive: 10, class: 1 }], unmapped: 'NoData', output: 'out', outputType: 'Byte', outputNoData: 0 }
const schemas = [parameterSchemaSpecToJsonSchema(algebraParameters), parameterSchemaSpecToJsonSchema(reclassParameters)]
const valid = (schema, value) => validateJsonSchemaValue(schema, value, '').length === 0

// The compiler is authoritative for allowed keys; independently traverse every
// container to ensure required annotations occur only on property-map entries.
function audit(node, property = false) {
  if (Object.hasOwn(node, 'required')) assert.ok(property && node.required === true)
  for (const child of Object.values(node.properties ?? {})) audit(child, true)
  if (node.items) audit(node.items)
  for (const branch of node.oneOf ?? []) audit(branch)
}

test('both complete parameter schemas and receipt schema compile; recursive required audit', () => {
  for (const parameters of [algebraParameters, reclassParameters]) for (const property of Object.values(parameters)) audit(property, true)
  audit(outputSpec)
  valueSchemaSpecToJsonSchema(outputSpec)
  assert.deepEqual(schemas[0].properties.inputs.items.required, ['path', 'band', 'id'])
  assert.deepEqual(schemas[0].properties.explicitMask.oneOf[1].required, ['path', 'band', 'trueValues', 'falseValues', 'unknownValues'])
  assert.ok(schemas[1].required.includes('mask'))
})

test('normal requests and every top-level required field', () => {
  for (const [i, request] of [algebra, reclass].entries()) {
    assert.ok(valid(schemas[i], request))
    assert.deepEqual([...schemas[i].required].sort(), Object.keys(request).sort())
    for (const key of Object.keys(request)) {
      const bad = structuredClone(request)
      delete bad[key]
      assert.equal(valid(schemas[i], bad), false, key)
    }
  }
  for (const key of ['path', 'band', 'id']) {
    const bad = structuredClone(algebra)
    delete bad.inputs[0][key]
    assert.equal(valid(schemas[0], bad), false, key)
  }
})

test('null/object oneOf branches preserve all nested mask constraints', () => {
  assert.ok(valid(schemas[0], { ...algebra, maskMode: 'explicit_mask', explicitMask: mask }))
  assert.ok(valid(schemas[0], { ...algebra, outputNoData: { value: -9999 } }))
  for (const field of Object.keys(mask)) {
    const bad = { ...mask }
    delete bad[field]
    assert.equal(valid(schemas[0], { ...algebra, explicitMask: bad }), false, field)
    assert.equal(valid(schemas[1], { ...reclass, mask: bad }), false, field)
  }
  for (const bad of [false, 0, '', [], {}, { ...mask, extra: true }, { ...mask, band: 1.5 }, { ...mask, trueValues: ['1'] }]) {
    assert.equal(valid(schemas[0], { ...algebra, explicitMask: bad }), false)
    assert.equal(valid(schemas[1], { ...reclass, mask: bad }), false)
  }
  assert.equal(valid(schemas[1], { ...reclass, mask: null }), false)
  for (const bad of [null, 'NaN', {}, { value: 0, extra: true }, { value: '0' }]) assert.equal(valid(schemas[0], { ...algebra, outputNoData: bad }), false)
  // Cross-field maskMode/codes/finite-range semantics belong to the backend,
  // unchanged by this syntax fix; backend tests cover their refusal paths.
})

test('per-input validity accepts optional fill codes and an independent domain', () => {
  const input = { ...algebra.inputs[0], missingValues: [-9, -10] }
  const qa = { ...algebra, maskMode: 'per_input_validity', expression: 'where(valid(a), a, 0)', inputs: [input] }
  assert.ok(valid(schemas[0], qa))
  assert.ok(valid(schemas[0], { ...qa, explicitMask: mask }))
  for (const missingValues of [false, 0, null, {}, ['0'], [true]]) {
    assert.equal(valid(schemas[0], { ...qa, inputs: [{ ...input, missingValues }] }), false)
  }
  assert.equal(valid(schemas[0], { ...qa, explicitMask: input }), false)
  assert.equal(valid(schemas[0], { ...qa, maskMode: 'unknown' }), false)
  assert.equal(valid(schemas[1], { ...reclass, input: { ...reclass.input, missingValues: [0] } }), false)
})

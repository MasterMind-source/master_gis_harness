import assert from 'node:assert/strict'
import { test } from 'node:test'
import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import { outputSpec, parseReceipt, tool, validateRange } from '../src/schema.ts'

test('filter facts require plausible counts and verified native coordinates', () => {
  const sha256 = 'a'.repeat(64)
  const request = { input: 'source.las', output: 'selected.las', dimension: 'Z', minimum: 2, maximum: 5 }
  const identity = { sessionId: 'session', callId: 'call' }
  const reply = {
    tool, qc: 'VERIFIED_READBACK', scientificValidation: 'UNVERIFIED', removed: 2,
    pointSchema: { format: 'LAS_1_2_FORMAT_0', crs: null, coordinateUnit: null, scale: [0.01, 0.01, 0.01], offset: [0, 0, 0] },
    input: { path: request.input, sizeBytes: 307, pointCount: 4, bounds: [0, 0, 0, 9, 8, 9], sha256 },
    output: { path: request.output, sizeBytes: 267, pointCount: 2, bounds: [1, 2, 2, 3, 4, 5], sha256 },
    provenance: { ...identity, backend: 'PDAL', version: '2.9.3', binarySha256: sha256, recipe: 'las-range/v1',
      parameters: { dimension: 'Z', minimum: 2, maximum: 5 } },
  }
  const result = parseReceipt(reply, request, identity)
  assert.deepEqual(validateJsonSchemaValue(valueSchemaSpecToJsonSchema(outputSpec), result, ''), [])
  assert.deepEqual(result.verifiedFacts.map(fact => fact.value), [2, 2])
  assert.deepEqual(parseReceipt(structuredClone(reply), request, identity), result)
  assert.throws(() => parseReceipt({ ...reply, removed: 3 }, request, identity), { code: 'RECOVERY_REQUIRED' })
  assert.throws(() => validateRange({ ...request, minimum: Infinity }), { code: 'INVALID_ARGUMENT' })
})

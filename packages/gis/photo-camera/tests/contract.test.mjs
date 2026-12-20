import assert from 'node:assert/strict'
import { test } from 'node:test'
import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import { outputSchema, parseInspection, tool } from '../src/contract.ts'

test('intake evidence is deterministic and bound to the requested JPEG and invocation', () => {
  const sha256 = 'b'.repeat(64)
  const args = { images: [{ path: 'scene.jpg', imageId: 'scene' }], cameraModelRef: null, controlDatasetRef: null,
    detail: 'intake', limits: { maxBytes: 20, timeoutMs: 1000 } }
  const expected = { sessionId: 'session', callId: 'call', version: '13.50', sha256 }
  const reply = {
    status: 'SUCCEEDED', detail: 'intake', scientific_validation: 'UNVERIFIED', gps_units: 'signed_decimal_degrees',
    images: [{ image_id: 'scene', source: { path: 'scene.jpg', sha256, bytes: 20 }, width_px: 16, height_px: 12,
      make: null, model: null, gps_latitude: null, gps_longitude: null, gps_map_datum: null }],
    backend: { name: 'ExifTool', version: expected.version, sha256 },
    receipt: { tool, pluginVersion: '0.2.0', session_id: expected.sessionId, call_id: expected.callId },
  }
  const receipt = parseInspection(reply, args, expected)
  assert.deepEqual(validateJsonSchemaValue(valueSchemaSpecToJsonSchema(outputSchema), receipt, ''), [])
  assert.deepEqual(parseInspection(structuredClone(reply), args, expected), receipt)
  assert.equal(receipt.evidence.verifiedFacts[0].value, 1)
  assert.throws(() => parseInspection(reply, args, { ...expected, callId: 'other' }), { code: 'METADATA_PARSE_FAILED' })
  const changed = structuredClone(reply)
  changed.images[0].source.bytes += 1
  assert.throws(() => parseInspection(changed, args, expected), { code: 'METADATA_PARSE_FAILED' })
})

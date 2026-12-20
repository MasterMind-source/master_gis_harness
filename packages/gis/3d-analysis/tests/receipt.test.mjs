import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { checkDistance, receiptEvidence, workflowContract } from '../src/v8.ts'

test('distance evidence binds signed height displacement to the result bytes', () => {
  const result = Buffer.from('{"distance_m":13,"horizontal_m":5,"delta_z_m":-12}')
  const measurement = [['verticalDeltaM', -12, 'm', 'Right point height minus left point height', 'delta_z_m']]
  const evidence = receiptEvidence('runs/measure/result.json', result, measurement)
  assert.deepEqual(evidence, receiptEvidence('runs/measure/result.json', Buffer.from(result), measurement))
  assert.equal(evidence.receiptVersion, 'gis.receipt.v2')
  assert.equal(evidence.verifiedFacts[0].readbackHash, createHash('sha256').update(result).digest('hex'))
  assert.equal(evidence.verifiedFacts[0].value, -12)
  assert.notEqual(evidence.output.sha256, receiptEvidence(evidence.output.path, Buffer.from('{}'), measurement).output.sha256)
  assert.deepEqual(workflowContract['three_d.analyze'].inputs.map(input => [input.name, input.unitPolicy]),
    [['model_a', 'meter'], ['model_b', 'meter']])
})

test('independent distance readback keeps the sign of height and refuses a false native distance', () => {
  const left = [0n, 0n, 12_000_000_000n]
  const right = [3_000_000_000n, 4_000_000_000n, 0n]
  assert.deepEqual(checkDistance(left, right, 13, 1e-9)?.displacement,
    { delta_x_m: 3, delta_y_m: 4, delta_z_m: -12, horizontal_m: 5 })
  assert.equal(checkDistance(left, right, 5, 1e-9), undefined)
  assert.equal(checkDistance(left, left, 1e-16, 1e-9), undefined)
})

test('workflow declarations and native output schemas accept all eight 3D tool definitions', async () => {
  const { defineTool } = await import('@deepseek-ai/dsh-tools')
  const { workflowToolContractSchema } = await import('../../agent-planning/src/workflow-contracts.ts')
  const analysis = await import('../src/contract.ts')
  const conversion = await import('../../3d-conversion/src/contract.ts')
  const extensions = await Promise.all([
    import('../../3d-conversion/src/v8.ts'), import('../../3d-digital-twin/src/v8.ts'),
    import('../../3d-modeling/src/v8.ts'), import('../../3d-scene/src/v8.ts'),
    import('../../3d-tiles/src/v8.ts'), import('../../3d-web/src/v8.ts'),
  ])
  const declarations = [workflowContract, ...extensions.map(plugin => plugin.workflowContract)]
  const schemas = [analysis.output, conversion.output, conversion.surfaceOutput,
    ...extensions.flatMap(plugin => plugin.output ? [plugin.output] : [])]
  const entries = declarations.flatMap(Object.entries)
  assert.equal(new Set(entries.map(([name]) => name)).size, 8)
  assert.equal(schemas.length, 8)
  for (const [toolName, contract] of entries) {
    assert.equal(workflowToolContractSchema.parse(contract).toolName, toolName)
    assert.equal(contract.sideEffects, 'workspace_write')
    assert.equal(contract.authScope, 'workspace')
  }
  for (const output of schemas) {
    const { output: compiled } = defineTool({
      name: 'test_3d_schema', description: 'Compile 3D output schema', parameters: {},
      output: { schema: output, render: () => [] },
      async execute() { throw new Error('Schema compilation invokes no worker') },
    })
    const schema = compiled.schema
    assert.equal(schema.additionalProperties, false)
    assert(schema.required.includes('evidence'))
    assert(schema.properties.evidence.properties.verifiedFacts.items.required.includes('readbackHash'))
  }
})

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createConnectorPolicy, ExclusiveRoutes, geoserverPublish, postgisReadonly, schemaPin } from '../src/index.ts'

const inputSchema = { type: 'object' }
const tool = { schemaSha256: schemaPin({ inputSchema }), description: 'Approved operation' }
const call = async () => true

test('PostGIS allows only pinned read operations and rejects raw SQL before dispatch', async () => {
  const { policy, execute } = postgisReadonly({ list_layers: tool, describe_layer: tool, read_features: tool })
  const bridge = createConnectorPolicy(policy, execute)
  const tools = ['read_features', 'describe_layer', 'list_layers', 'execute_sql'].map(name => ({ name, inputSchema }))
  assert.deepEqual([...bridge.tools(tools).keys()], tools.slice(0, 3).map(value => value.name))
  assert.throws(() => bridge.tools(tools.map((value, i) => i > 0 ? value : { ...value, inputSchema: { ...inputSchema, required: [] } })), /drift/)
  assert.equal(await execute('read_features', { layer: 'assets.roads' }, {}, call), true)
  await assert.rejects(bridge.execute('execute_sql', {}, {}, call), { code: 'METHOD_DENIED' })
  await assert.rejects(execute('execute_sql', { sql: 'DELETE FROM roads' }, {}, call), /POSTGIS_READ_ONLY/)
  await assert.rejects(execute('read_features', { layer: 'roads', sql: 'SELECT 1' }, {}, call), /POSTGIS_READ_ONLY/)
})

test('GeoServer requires explicit publish authorization and blocks replay and unverified writes', async () => {
  const routes = new ExclusiveRoutes()
  const key = { task: 'publish', target: 'geoserver:workspace/roads', capability: 'publish' }
  const revision = routes.select(key, { provider: 'mcp', write: false })
  const args = { target: key.target, idempotencyKey: 'publication-0001' }
  const denied = geoserverPublish(tool, routes, key, revision)
  await assert.rejects(denied.execute('publish_layer', args, {}, call), /route denied/)
  const enabled = geoserverPublish(tool, routes, key, routes.select(key, { provider: 'mcp', write: true }))
  await assert.rejects(enabled.execute('publish_layer', { ...args, target: 'other' }, {}, call), /PUBLISH_DENIED/)
  await assert.rejects(enabled.execute('publish_layer', { ...args, path: '/tmp/payload' }, {}, call), { code: 'GEOSERVER_PUBLISH_DENIED' })
  await assert.rejects(enabled.execute('publish_layer', args, {}, async () => { throw new Error('transport lost') }), /UNKNOWN_OUTCOME/)
  await assert.rejects(enabled.execute('publish_layer', { ...args, idempotencyKey: 'publication-0002' }, {}, call), /write blocked/)
  routes.reconcile(key.target, args.idempotencyKey)
  await assert.rejects(enabled.execute('publish_layer', args, {}, call), /token rejected/)
})

test('instructions are denied by default and approved instructions are byte-bounded and pinned', () => {
  const { policy, execute } = postgisReadonly({ list_layers: tool, describe_layer: tool, read_features: tool })
  assert.equal(createConnectorPolicy(policy, execute).instructions('X'.repeat(32768)), '')
  const approved = createConnectorPolicy({ ...policy, resources: ['qgis://project/summary'], instructions: {
    allowSystemPrompt: true, maxBytes: 16, pinnedInstructionsSha256: '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824',
  } }, execute)
  assert.equal(approved.instructions('hello'), 'hello')
  assert.throws(() => approved.instructions('HELLO'), /instructions drift/)
  assert.throws(() => approved.instructions('图'.repeat(6)), /instructions drift/)
  assert.equal(approved.allowsResource('qgis://project/summary'), true)
  assert.equal(approved.allowsResource('qgis://project/summary/deeper'), false)
})

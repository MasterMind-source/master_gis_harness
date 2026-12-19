import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply, createQgisDesktopProtocol, ExclusiveRoutes, mountRoutePolicy } from '../src/index.ts'

const caller = { endpoint: 'local-qgis', sessionId: 'session-1' }
const digest = 'a'.repeat(64)
const projectPath = 'project.qgz'
const layer = { layerId: 'roads', name: 'Roads', kind: 'vector', dataDigest: digest, crs: 'EPSG:3857', visible: true }
const layout = { layoutId: 'sheet', name: 'Sheet', pages: [{ widthMm: 210, heightMm: 297 }] }
const symbology = { format: 'symbology', color: '#eaf121', opacity: 0.5 }
const selection = { revision: 4, dataDigest: digest, layerId: layer.layerId }

async function fixture(t) {
  const workspaceRoot = await mkdtemp(join(await realpath(tmpdir()), 'qgis-desktop-protocol-'))
  t.after(() => rm(workspaceRoot, { recursive: true, force: true }))
  for (const file of [projectPath, 'roads.gpkg', 'roads.qml', 'roads.sld', 'private.qml']) {
    await writeFile(join(workspaceRoot, file), 'fixture')
  }
  const metadata = { path: projectPath, revision: 4, dirty: false, title: 'Project', crs: layer.crs, sha256: digest }
  const calls = []
  let selected = []
  const backend = {
    project_inspect: () => metadata,
    project_open: () => metadata,
    project_save: () => metadata,
    project_revision: () => ({ revision: 4 }),
    layer_list: () => [layer],
    layer_add: () => ({ ...layer, revision: 4 }),
    layer_remove: ({ layerId }) => ({ layerId, revision: 4 }),
    layer_visibility: ({ layerId, visible }) => ({ layerId, visible, revision: 4 }),
    layer_order: ({ layerIds }) => ({ layerIds, revision: 4 }),
    layer_metadata: () => layer,
    style_get: ({ layerId, format }) => format === 'symbology'
      ? { layerId, ...symbology } : { layerId, format, document: '<style />' },
    style_apply: ({ layerId }) => ({ layerId, revision: 4 }),
    layout_list: () => [layout],
    layout_inspect: () => layout,
    layout_export: ({ path, format }) => ({ layout, path, format, revision: 4, sizeBytes: 12, sha256: digest }),
    selection_get: args => ({ ...args, fids: selected }),
    selection_set: ({ fid, fids, ...args }) => ({ ...args, fids: selected = fids ?? [fid] }),
    selection_clear: args => ({ ...args, fids: selected = [] }),
  }
  for (const [method, fn] of Object.entries(backend)) {
    backend[method] = async params => { calls.push([method, params]); return fn(params) }
  }
  const policy = { ...caller, workspaceRoot, projectPath, methods: Object.keys(backend), stylePaths: ['roads.qml', 'roads.sld'] }
  const dispatch = createQgisDesktopProtocol(policy, backend)
  const send = (method, params, authenticated = caller) => dispatch(authenticated, { version: 1, method, params })
  return { send, policy, backend, calls }
}

test('desktop protocol dispatches the declared project, layer, style, layout and selection methods', async t => {
  const { send, calls } = await fixture(t)
  const rev = { revision: 4 }
  const layerId = { layerId: layer.layerId }
  const layoutId = { layoutId: layout.layoutId }
  const cases = [
    ['project_inspect', {}], ['project_open', { ...rev, path: projectPath }], ['project_save', rev], ['project_revision', {}],
    ['layer_list', {}], ['layer_add', { ...rev, path: 'roads.gpkg', name: 'Roads', layer: 'roads' }],
    ['layer_remove', { ...rev, ...layerId }], ['layer_visibility', { ...rev, ...layerId, visible: false }],
    ['layer_order', { ...rev, layerIds: ['roads'] }], ['layer_metadata', layerId],
    ['style_get', { ...layerId, format: 'qml' }], ['style_get', { ...layerId, format: 'sld' }],
    ['style_get', { ...layerId, format: 'symbology' }],
    ['style_apply', { ...rev, ...layerId, style: { format: 'qml', path: 'roads.qml' } }],
    ['style_apply', { ...rev, ...layerId, style: { format: 'sld', path: 'roads.sld' } }],
    ['style_apply', { ...rev, ...layerId, style: symbology }],
    ['layout_list', {}], ['layout_inspect', layoutId],
    ['layout_export', { ...rev, ...layoutId, path: 'sheet.pdf', format: 'pdf', dpi: 300 }],
    ['selection_set', { ...selection, fid: '9223372036854775807' }], ['selection_get', selection],
    ['selection_set', { ...selection, fids: ['1', 3] }], ['selection_clear', selection],
  ]
  for (const [method, params] of cases) {
    const reply = await send(method, params)
    assert.equal(reply.ok, true, JSON.stringify(reply))
    assert.equal(reply.method, method)
    if (method === 'selection_get') assert.deepEqual(reply.value, { ...selection, fids: ['9223372036854775807'] })
    if (method === 'selection_clear') assert.deepEqual(reply.value, { ...selection, fids: [] })
    if (method === 'layout_export') assert.deepEqual(reply.value.layout, layout)
  }
  assert.equal(new Set(calls.map(([method]) => method)).size, 18)
})

test('desktop policy rejects undeclared identities, methods, unsafe paths and stale selections', async t => {
  const { send, policy, backend, calls } = await fixture(t)
  await symlink(join(policy.workspaceRoot, 'roads.gpkg'), join(policy.workspaceRoot, 'linked.gpkg'))
  const rev = { revision: 4 }
  const expect = async (method, params, code, auth) => {
    const answer = await send(method, params, auth)
    assert.equal(answer.ok, false)
    assert.equal(answer.error.code, code, JSON.stringify(answer))
  }
  await expect('project_inspect', {}, 'ENDPOINT_DENIED', { ...caller, endpoint: 'other' })
  await expect('project_inspect', {}, 'ENDPOINT_DENIED', { ...caller, sessionId: 'other' })
  await expect('constructor', {}, 'METHOD_DENIED')
  await expect('style_eval', {}, 'METHOD_DENIED')
  await expect('project_open', { ...rev, path: '../project.qgz' }, 'INVALID_ARGUMENT')
  await expect('project_open', { ...rev, path: 'other.qgz' }, 'PATH_DENIED')
  await expect('project_save', { revision: 3 }, 'REVISION_MISMATCH')
  await expect('layer_add', { ...rev, path: 'roads.gpkg|layername=other', layer: 'roads', name: 'Roads' }, 'INVALID_ARGUMENT')
  await expect('layer_add', { ...rev, path: 'linked.gpkg', layer: 'roads', name: 'Roads' }, 'PATH_DENIED')
  await writeFile(join(policy.workspaceRoot, 'roads.gpkg-wal'), 'active WAL')
  await expect('layer_add', { ...rev, path: 'roads.gpkg', layer: 'roads', name: 'Roads' }, 'PATH_DENIED')
  await expect('style_apply', { ...rev, layerId: 'roads', style: { format: 'qml', path: 'private.qml' } }, 'PATH_DENIED')
  await expect('style_apply', { ...rev, layerId: 'roads', style: { ...symbology, expression: 'not a color' } }, 'INVALID_ARGUMENT')
  await expect('layout_export', { ...rev, layoutId: 'sheet', path: 'project.qgz', format: 'pdf', dpi: 72 }, 'INVALID_ARGUMENT')
  await expect('selection_get', { ...selection, revision: 3 }, 'REVISION_MISMATCH')
  await expect('selection_get', { ...selection, dataDigest: 'b'.repeat(64) }, 'DATA_DIGEST_MISMATCH')
  await expect('selection_set', { ...selection, fids: [1, '1'] }, 'INVALID_ARGUMENT')
  await expect('selection_set', { ...selection, fid: '9223372036854775808' }, 'INVALID_ARGUMENT')
  assert(calls.every(([method]) => method === 'project_revision' || method === 'layer_metadata'))
  const limited = createQgisDesktopProtocol({ ...policy, methods: ['project_inspect'] }, backend)
  assert.equal((await limited(caller, { version: 1, method: 'layer_list', params: {} })).error.code, 'METHOD_DENIED')
  assert.throws(() => createQgisDesktopProtocol(policy, {}), { code: 'METHOD_DENIED' })
})

test('desktop serializes requests and blocks reuse after an unconfirmed mutation', async t => {
  const { policy, backend } = await fixture(t)
  const active = Promise.withResolvers()
  const entered = Promise.withResolvers()
  backend.project_save = async () => {
    entered.resolve()
    await active.promise
    throw new Error('backend interrupted')
  }
  const dispatch = createQgisDesktopProtocol(policy, backend)
  const pending = dispatch(caller, { version: 1, method: 'project_save', params: { revision: 4 } })
  await entered.promise
  const inspect = { version: 1, method: 'project_inspect', params: {} }
  assert.equal((await dispatch(caller, inspect)).error.code, 'BUSY')
  active.resolve()
  assert.equal((await pending).error.code, 'UNKNOWN_OUTCOME')
  assert.equal((await dispatch(caller, inspect)).error.code, 'UNKNOWN_OUTCOME')
})

test('unbound route decisions, providers and redirected transports fail before dispatch', async () => {
  const routes = new ExclusiveRoutes()
  const ctx = { provide() {} }
  const key = { task: 'task', capability: 'qgis', target: 'project' }
  let called = 0
  const call = async () => { ++called }
  const policy = mountRoutePolicy(ctx, routes, [
    { name: 'inspect', sessionId: 'session', key, provider: 'mcp', write: false, matchesTarget: () => false },
  ])
  const revision = routes.select(key, { provider: 'native', write: true })
  await assert.rejects(policy.execute('session', 'inspect', revision, {}, 'token', call), { code: 'ROUTE_DENIED' })
  await assert.rejects(policy.execute('session', 'undeclared', revision, {}, 'token', call), { code: 'ROUTE_DENIED' })
  await assert.rejects(routes.execute(key, 'mcp', revision, undefined, call), { code: 'ROUTE_DENIED' })
  await assert.rejects(apply(ctx, { policy: {}, server: { transport: 'streamable-http' } }), { code: 'ENDPOINT_DENIED' })
  assert.equal(called, 0)
})

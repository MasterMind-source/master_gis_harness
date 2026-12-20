import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import GisAgentContext from '../src/index.ts'

const unavailable = { detected: false, runnableInSandbox: false, isolationTier: 'unavailable' }
const guidance = {
  backends: {
    cuda: { ...unavailable, detected: true, reason: 'No GPU devices are mapped' },
    rocm: unavailable, mps: unavailable,
    cpu: { detected: true, runnableInSandbox: true, isolationTier: 'cpu_only' },
  },
  logicalCores: 8, availableRamMiB: 1400,
  reviewedWorkload: { recommendedBackend: 'cpu', isolationTier: 'cpu_only', gpuEligible: false,
    fallbackReason: 'No verified sandbox GPU', memoryCapMiB: 1400,
    threadBudgets: { OMP_NUM_THREADS: 4, OPENBLAS_NUM_THREADS: 1, GDAL_NUM_THREADS: 1 } },
}

test('agent context packs hardware guidance within JSON limits and projects it into prompt assembly', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const session = { id: 'live-session', header: { cwd: '/workspace' } }
  ctx.provide('sessions', { get: id => id === session.id ? session : undefined })
  ctx.provide('fs', { resolve: async cwd => cwd })
  const plugin = ctx.plugin(GisAgentContext)
  await plugin
  const service = ctx.get('gisAgentContext')
  const signal = new AbortController().signal
  const select = (maxBytes = 2048) => service.select(session,
    { candidates: [], taskFacets: [], requiredFields: [], maxItems: 1, maxBytes }, () => true, signal)
  const original = await select()
  assert.equal(original.hardwareGuidance, undefined)
  ctx.provide('gisHardwareAdvisor', { guidance: async () => guidance })

  const snapshot = await select()
  assert.deepEqual(snapshot.hardwareGuidance, guidance)
  assert.notEqual(snapshot.snapshotId, original.snapshotId)
  assert.deepEqual(await select(Buffer.byteLength(JSON.stringify(snapshot))), snapshot)
  assert.deepEqual(await select(Buffer.byteLength(JSON.stringify(original))), original)

  const presentation = { sections: [], contexts: [], variables: {} }
  const assemble = agent => ctx.waterfall('system-prompt/assemble', presentation, { agent, signal },
    async () => presentation)
  const model = await assemble({ session })
  assert.equal(model.contexts[0].interpolate, false)
  assert.deepEqual(JSON.parse(model.contexts[0].text), { hardwareGuidance: guidance })
  assert.deepEqual(await assemble({ session: { ...session } }), presentation)
})

test('drops metadata when a file revision changes during publication authorization', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const session = { id: 'context-revision', header: { cwd: '/workspace' } }
  let current = 'observed'
  ctx.provide('sessions', { get: id => id === session.id ? session : undefined })
  ctx.provide('fs', {
    resolve: async (path, options) => options.cwd ? options.cwd + '/' + path : path,
    fileUrl: path => new URL('file://' + path).href,
    processPath: path => path,
    contains: (root, target) => target.startsWith(root + '/'),
    lstat: async () => ({ type: 'file', version: current, size: 1 }),
    stat: async () => ({ type: 'file', version: current, size: 1 }),
  })
  await ctx.plugin(GisAgentContext)
  let grants = 0
  const snapshot = await ctx.get('gisAgentContext').select(session, {
    candidates: [{ id: 'dataset', relativePath: 'a.gpkg', kind: 'vector', selection: 'selected', expectedVersion: 'observed',
      observations: [{ field: 'crs', value: 'EPSG:4326', source: { kind: 'inspection', ref: 'receipt', observedAt: 0 } }] }],
    taskFacets: [], requiredFields: ['crs'], maxItems: 1, maxBytes: 2048,
  }, () => {
    if (++grants === 2) current = 'updated'
    return true
  }, new AbortController().signal)
  assert.equal(snapshot.status, 'STALE')
  assert.deepEqual(snapshot.items[0].fields, [{ field: 'crs', state: 'STALE', observations: [] }])
})

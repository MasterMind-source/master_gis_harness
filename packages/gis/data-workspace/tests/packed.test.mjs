import { test } from 'node:test'
import { opendir } from 'node:fs/promises'
import { setup, assert, ok, failure, join, readFile, hash, evidence } from './harness.mjs'
test('C: unpacked native package mounts and executes against public GIS bytes', async () => {
 const s = await setup()
 try {
  await s.files()
  const datasetSources = JSON.parse(await readFile(new URL('./data/sources.json', import.meta.url), 'utf8'))
  const receipts = []
  for (const [path, fixture] of [['points.geojson', 'featurecollection_point.json'], ['elevation.tif', 'byte.tif']]) {
   const expected = datasetSources.records.find(x => x.file === fixture)
   const original = await readFile(new URL(`./data/${fixture}`, import.meta.url))
   assert.equal(hash(original), expected.sha256); assert.equal(original.length, expected.sizeBytes)
   const created = ok(await s.call('reference', { path, layer: 'user-layer', metadata: { note: 'Not a parser result' } }))
   const resolved = ok(await s.call('resolve', { ref: created.ref }))
   const target = await s.ctx.fs.resolve(resolved.absolutePath)
   const bytes = await s.ctx.fs.readBytes(target, new AbortController().signal, 4096)
   assert.equal(hash(bytes), expected.sha256); assert.equal(resolved.receipt.sessionId, s.session.id)
   assert.equal(resolved.absolutePath, join(s.root, path)); receipts.push(resolved)
  }
  const organized = ok(await s.call('initializeDirectory', { path: 'results/maps' }))
  assert.match(await readFile(join(s.root, organized.readme), 'utf8'), /source URLs/)
  await evidence('C-packed-native.json', { receipts, organized, schemaNames: s.ctx.tools.schemas().map(x => x.name), fixtureChecks: datasetSources })
 } finally { await s.cleanup() }
})

test('C: versioned pages follow the same directory order and reject invalid bounds', async () => {
 const s = await setup()
 try {
  await s.files()
  const expected = []
  for await (const child of await opendir(s.root)) expected.push(child.name)
  const discover = args => s.call('discover', { path: '.', ...args })
  const first = ok(await discover({ limit: 1 }))
  const { version } = first
  assert.equal(first.nextOffset, 1)
  assert.equal(first.truncated, true)
  assert.equal(first.total, null)
  const last = ok(await discover({ offset: first.nextOffset, limit: 1, version }))
  assert.equal(last.nextOffset, null)
  assert.equal(last.truncated, false)
  assert.equal(last.total, expected.length)
  const entries = [...first.entries, ...last.entries]
  assert.deepEqual(entries.map(x => x.name), expected)
  assert.deepEqual(ok(await discover({ version })).entries, entries)
  for (const entry of entries) {
   assert.equal(entry.bytes, (await readFile(join(s.root, entry.path))).length)
   assert.equal(entry.candidate, true)
  }
  const end = ok(await discover({ version, offset: last.total }))
  assert.equal(end.returned, 0)
  assert.equal(end.nextOffset, null)
  const rejected = []
  for (const [key, values] of [['offset', [-1, 0.5, '1', null, 3, 1_000_001]], ['limit', [-1, 0, 0.5, '1', null, 3, 201]]]) {
   for (const value of values) {
    const result = failure(await discover({ version, [key]: value }), Number.isInteger(value) ? 'WORKSPACE_INPUT' : undefined)
    rejected.push({ key, value, result })
   }
  }
  await evidence('C-pagination.json', { expected, first, last, rejected })
  await s.fiber.dispose()
  assert.equal(s.ctx.tools.schemas().length, 0)
 } finally { await s.cleanup() }
})

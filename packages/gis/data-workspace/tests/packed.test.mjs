import { test } from 'node:test'
import { setup, assert, ok, join, readFile, hash, evidence } from './harness.mjs'
test('C: unpacked native package mounts and executes against public GIS bytes', async () => {
 const s = await setup()
 try {
  await s.files()
  const provenance = JSON.parse(await readFile(new URL('./data/sources.json', import.meta.url), 'utf8'))
  const receipts = []
  for (const [path, fixture] of [['points.geojson', 'featurecollection_point.json'], ['elevation.tif', 'byte.tif']]) {
   const expected = provenance.records.find(x => x.file === fixture)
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
  await evidence('C-packed-native.json', { receipts, organized, schemaNames: s.ctx.tools.schemas().map(x => x.name), fixtureChecks: provenance })
 } finally { await s.cleanup() }
})

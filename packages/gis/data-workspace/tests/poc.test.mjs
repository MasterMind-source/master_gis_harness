import { test } from 'node:test'
import { setup, assert, ok, evidence } from './harness.mjs'
test('A: real native extension mounts, discovers and initializes via composed FS', async () => {
 const s = await setup()
 try {
  assert.deepEqual(s.ctx.tools.schemas().map(x => x.name).sort(), ['workspace.discover','workspace.initializeDirectory','workspace.reference','workspace.resolve'].sort())
  const initialized = ok(await s.call('initializeDirectory', { path: 'inputs/vector' }))
  const listing = ok(await s.call('discover', { path: 'inputs' }))
  assert.equal(initialized.operation, 'create'); assert.equal(listing.entries[0].name, 'vector')
  await evidence('A-native-poc.json', { initialized, listing })
 } finally { await s.cleanup() }
})

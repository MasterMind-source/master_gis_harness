import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import GisPluginActivation from '../src/index.ts'

test('refuses ambiguous duplicate inventory records before projecting activation state', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'gis-activation-inventory-'))
  const ctx = new Context()
  t.after(async () => { await ctx.fiber.dispose(); await rm(dir, { recursive: true, force: true }) })
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixture', dsh: { profile: { bundles: [] } } }))
  const bundle = { name: 'fixture-bundle' }
  const loaderEntry = { id: 'one', options: { name: 'fixture-bundle' }, parent: { tree: { ctx: {} } } }
  let bundles = [bundle]
  let entries = [loaderEntry]
  ctx.provide('profileContext', { name: 'fixture', dir, home: dir, patchPath: join(dir, 'missing.yml'), overlays: [], startedBundles: [] })
  ctx.provide('loader', { entries: () => entries })
  ctx.provide('pluginManager', { listBundles: async () => bundles })
  ctx.provide('sessions', { list: () => [] })
  const service = new GisPluginActivation(ctx, { schemaVersion: 1, revision: 'fixture', entries: [
    { id: 'gis-fixture', readiness: 'not-required', binding: null, requires: [], optional: [] },
  ] })
  const read = () => service.readActivationStatus({ kind: 'profile', id: 'fixture' })
  assert.equal((await read()).entries.length, 1)
  bundles = [bundle, bundle]
  await assert.rejects(read(), { code: 'HOST_UNAVAILABLE' })
  bundles = [bundle]
  entries = [loaderEntry, loaderEntry]
  await assert.rejects(read(), { code: 'HOST_UNAVAILABLE' })
})

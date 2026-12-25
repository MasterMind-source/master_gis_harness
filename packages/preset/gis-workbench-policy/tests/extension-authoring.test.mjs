/** Developer workbench binding through the Loader and a replaceable Host provider. */
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { boot } from '../../../boot/app-boot/lib/index.js'

async function workbench(t, authoring) {
  const workspaceRoot = await realpath(await mkdtemp(join(tmpdir(), 'gis-workbench-binding-')))
  const config = join(workspaceRoot, 'cordis.yml')
  const rows = [
    'core/session', 'core/system-prompt', 'core/tools', 'session/session-projection', 'sandbox/sandbox-policy',
  ].map(path => ({ id: path.split('/').at(-1), name: new URL(`../../../${path}/lib/index.js`, import.meta.url).href, required: true }))
  await writeFile(config, JSON.stringify([...rows, {
    id: 'gis-workbench-policy', name: new URL('../src/index.ts', import.meta.url).href,
    required: true, config: { workspaceRoot, authoring },
  }]))
  t.after(() => rm(workspaceRoot, { recursive: true, force: true }))
  const ctx = await boot('gis-workbench-binding', config)
  t.after(() => ctx.fiber.dispose())
  return ctx
}

test('developer tools bind on provider availability and are withdrawn when the provider unloads', async t => {
  const ctx = await workbench(t, true)
  const toolNames = () => ctx.tools.definitions().map(tool => tool.name)
  assert.deepEqual(toolNames(), ['gis_author_trial'])
  for (let revision = 0; revision < 2; revision++) {
    const provider = ctx.plugin(scope => {
      scope.provide('gisExtensionAuthoring', {
        bindWorkbench(owner) {
          return owner.tools.register({
            name: 'gis_extension_fixture', description: 'Exercise the active Host binding.',
            parameters: { type: 'object' }, execute: async () => ({}),
            output: { schema: { type: 'object' }, render: () => [] },
          })
        },
      })
    })
    await provider
    await setImmediate()
    assert.deepEqual(toolNames().sort(), ['gis_author_trial', 'gis_extension_fixture'])
    await provider.dispose()
    await setImmediate()
    assert.deepEqual(toolNames(), ['gis_author_trial'])
  }
})

test('an ordinary workbench does not bind a present extension authoring provider', async t => {
  const ctx = await workbench(t, false)
  let bound = false
  await ctx.plugin(scope => {
    scope.provide('gisExtensionAuthoring', {
      bindWorkbench() {
        bound = true
        return () => {}
      },
    })
  })
  await setImmediate()
  assert.equal(bound, false)
  assert.deepEqual(ctx.tools.definitions(), [])
})

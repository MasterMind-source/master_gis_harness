/** Stage untrusted build output with the independently distributed tool and no subprocess permission. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { addAuthoringFixture, fixture, run, signer } from '../../packages/gis/launcher-core/tests/release-fixture.mjs'

test('developer staging requires a regular prebuilt runner and signs only the imported catalog chunks', t => {
  const { root, checkout, marker } = fixture(t)
  const trusted = join(root, 'trusted')
  run(signer, 'test-build', trusted)
  const tool = join(trusted, 'scripts/gis-pack/sign.mjs')
  const archives = join(root, 'archives')
  const dev = 'gis-pack-geoai-dev'
  writeFileSync(join(archives, dev + '.dspack'), 'developer')
  const index = join(archives, 'sha256.json')
  writeFileSync(index, JSON.stringify({ ...JSON.parse(readFileSync(index)), [dev]: createHash('sha256').update('developer').digest('hex') }))
  writeFileSync(join(checkout, 'packages/gis/bundle-manifest/packs', dev + '.pack.json'),
    JSON.stringify({ id: dev, plugins: ['gis-plugin-catalog'] }))
  const catalog = join(checkout, 'packages/gis/plugin-catalog')
  const lib = join(catalog, 'lib')
  mkdirSync(lib)
  writeFileSync(join(catalog, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-gis-plugin-catalog', files: ['lib/*.js'],
    exports: { '.': { default: './lib/index.js' }, './contracts': { default: './lib/contracts.js' } },
  }))
  writeFileSync(join(lib, 'index.js'), 'import { data } from "./catalog.generated-current.js"\n')
  writeFileSync(join(lib, 'contracts.js'), 'export { data } from "./catalog.generated-current.js"\n')
  writeFileSync(join(lib, 'catalog.generated-current.js'), 'export const data = 1\n')
  writeFileSync(join(lib, 'catalog.generated-stale.js'), 'throw new Error()\n')
  addAuthoringFixture(checkout)
  const bin = join(checkout, 'node_modules/.bin/esbuild')
  mkdirSync(join(checkout, 'node_modules/.bin'))
  writeFileSync(bin, '#!/bin/sh\ntouch "' + marker + '"\nexit 1\n', { mode: 0o755 })
  const runner = join(checkout, 'scripts/gis-authoring/runner.bundle.mjs')
  const output = join(root, 'developer')
  const bytes = readFileSync(runner)
  run('--permission', '--allow-fs-read=*', '--allow-fs-write=*', tool,
    'stage', checkout, archives, output, '--include-dev')
  assert.equal(existsSync(marker), false)
  run(tool, 'test-sign', output)
  run(tool, 'test-verify', output)
  const { files } = JSON.parse(readFileSync(join(output, 'gis-release-manifest.v2.json')))
  assert.equal(files['runtime/scripts/gis-authoring/runner.bundle.mjs'], createHash('sha256').update(bytes).digest('hex'))
  assert.deepEqual(Object.keys(files).filter(file => file.startsWith('runtime/packages/gis/plugin-catalog/lib/')),
    ['catalog.generated-current.js', 'contracts.js', 'index.js'].map(name => 'runtime/packages/gis/plugin-catalog/lib/' + name))
})

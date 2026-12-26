/** A small built workspace with a transitive dependency and inert archive validator for signature tests. */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { installRelease } from '../src/release.ts'

export const signer = resolve(import.meta.dirname, '../../../../scripts/gis-pack/sign.mjs')

export function run(...args) {
  return execFileSync(process.execPath, args, { encoding: 'utf8', stdio: 'pipe' }).trim()
}

/** Provide the authoring files and prebuilt runner needed by the synthetic developer release. */
export function addAuthoringFixture(checkout) {
  const put = (file, text) => {
    const path = join(checkout, file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
  put('packages/bundle/gis-dev-authoring/package.json', '{"files":["cordis.patch.yml"]}')
  put('packages/bundle/gis-dev-authoring/cordis.patch.yml', '[]')
  for (const file of [
    'gis-authoring/trial.mjs', 'gis-authoring/scaffold.mjs', 'gis-authoring/inspect.mjs',
    'gis-authoring/probe.mjs', 'gis-skills/check-skills.mjs', 'gis-skills/profiles.mjs', 'gis-pack/tasks.mjs',
  ]) put('scripts/' + file, 'export {}\n')
  put('scripts/gis-authoring/runner.bundle.mjs', 'console.log("bundled trial fixture")\n')
  for (const name of ['zod', 'typescript']) put('node_modules/' + name + '/package.json', '{}')
}

export function fixture(t, bin = '', withDeveloper = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gis-signed-')))
  const checkout = join(root, 'checkout')
  const source = join(root, 'source')
  const store = join(root, 'store')
  const archives = join(root, 'archives')
  const marker = join(root, 'executed')
  function unlock(path) {
    if (!lstatSync(path).isDirectory()) return
    chmodSync(path, 0o700)
    for (const child of readdirSync(path)) unlock(join(path, child))
  }
  t.after(() => {
    unlock(root)
    rmSync(root, { recursive: true })
  })
  function put(path, text) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
  const id = 'gis-pack-vector-data'
  const dev = 'gis-pack-geoai-dev'
  put(join(archives, id + '.dspack'), 'archive')
  const index = { [id]: createHash('sha256').update('archive').digest('hex') }
  if (withDeveloper) {
    put(join(archives, dev + '.dspack'), 'developer')
    index[dev] = createHash('sha256').update('developer').digest('hex')
    addAuthoringFixture(checkout)
  }
  put(join(archives, 'sha256.json'), JSON.stringify(index))
  for (const [path, text] of Object.entries({
    'package.json': '{"type":"module"}',
    'apps/cli/package.json': '{"dependencies":{"engine":"1"}}',
    'apps/cli/lib/bin.js': bin,
    'node_modules/engine/package.json': '{"dependencies":{"helper":"1"}}',
    'node_modules/helper/package.json': '{"main":"index.js"}',
    'node_modules/helper/index.js': 'module.exports = 1',
    'node_modules/js-yaml/package.json': '{}',
    'packages/core/agent-loop/package.json': '{}',
    'packages/core/agent-loop/lib/index.js': '',
    'packages/gis/launcher-core/package.json': '{}',
    'packages/gis/launcher-core/lib/cli.js': '',
    'packages/gis/launcher-core/lib/bridge.js': readFileSync(new URL('../src/bridge.ts', import.meta.url)),
    'packages/gis/bundle-manifest/package.json': '{}',
    'packages/gis/bundle-manifest/compile.mjs': `
      import { readFileSync } from 'node:fs'
      if (process.argv[2] === '--pack-options') console.log(JSON.stringify([
        { id: '${id}', kind: 'core', requiresSeparateAuthorization: false }
      ]))
      else {
        console.log('- id: gis-context-bridge')
        if (process.argv.includes('--trusted-dev-extensions')) {
          const storage = JSON.parse(process.env.GIS_TRUSTED_DEV_EXTENSIONS)
          console.log('- id: extension-storage-fixture')
          console.log('  config: ' + JSON.stringify(storage))
        }
        if (process.env.GIS_PACK_CONFIG) {
          const config = JSON.parse(readFileSync(process.env.GIS_PACK_CONFIG, 'utf8'))
          console.log('  config: ' + JSON.stringify(config['gis-spatial-db']))
        }
      }`,
    'packages/gis/bundle-manifest/packs.mjs': '',
    'packages/gis/bundle-manifest/packs/fixture.json': '{}',
    'packages/gis/bundle-manifest/profiles.json': '{}',
    'packages/gis/plugin-catalog/src/catalog.generated.ts': '',
    'packages/gis/plugin-catalog/v8-extensions.json': '{}',
    'packages/bundle/gis-core/cordis.patch.yml': '[]',
    'packages/bundle/gis-core/package.json': '{"files":["cordis.patch.yml"]}',
    'scripts/gis-pack/business.py': 'def verify_balanced(path, *, runtime):\n    assert runtime and (path / "sha256.json").is_file()\n',
    'scripts/gis-pack/probe.py': '',
    'skills/fixture/SKILL.md': 'fixture',
    'lib/recipes/example.json': '{}',
  })) put(join(checkout, path), text)
  run(signer, 'stage', checkout, archives, source, ...withDeveloper ? ['--include-dev'] : [])
  return { root, checkout, source, store, marker }
}

export function installed(t, bin, withDeveloper) {
  const { source, store } = fixture(t, bin, withDeveloper)
  run(signer, 'test-sign', source)
  return { release: { directory: installRelease(source, store, 'dev-test') }, domain: 'dev-test', authorize: false }
}

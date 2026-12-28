/** Verified Node selection and private installation of signed dev-test releases. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { trustedPython } from '../../packages/gis/launcher-core/lib/types/common.js'
import { offlinePricing } from '../../packages/gis/launcher-core/lib/types/pricing.js'
import { liveOptions, verifiedMode } from './live-options.mjs'

/** @param env - Runner or proxy environment. @returns The running Node path after checking its pin. */
export function pinnedNode(env) {
  const file = env.GIS_LAUNCHER_NODE ?? process.execPath
  const pin = env.GIS_LAUNCHER_NODE_SHA256
  if (file !== process.execPath || realpathSync(file) !== file || (lstatSync(file).mode & 0o6022) !== 0 ||
      !/^[a-f0-9]{64}$/u.test(pin) || createHash('sha256').update(readFileSync(file)).digest('hex') !== pin) {
    throw new Error('CHECK_LAUNCHER_NODE')
  }
  return file
}

/**
 * Install the dev-test version in private scratch storage under the host temporary directory, which honors TMPDIR.
 * @param checkout - Built checkout to stage.
 * @param archives - Clean balanced archives and checksum index. A sibling materialized runtime
 * with a closure inventory supplies the runtime payload for the signed test release.
 * @param options - Explicit developer release selection and launch grant.
 * @returns Installed policy directory, explicit test launcher and scratch cleanup.
 */
export async function prepareTestRelease(checkout, archives, options = liveOptions()) {
  if (options.includeDev === true && options.authorizeGeoaiDev !== true) throw new Error('DEVELOPER_GRANT_REQUIRED')
  const verified = verifiedMode(process.env)
  const executable = verified ? pinnedNode(process.env) : process.execPath
  const pins = verified ? { GIS_LAUNCHER_PYTHON:process.env.GIS_LAUNCHER_PYTHON,
    GIS_LAUNCHER_PYTHON_SHA256:process.env.GIS_LAUNCHER_PYTHON_SHA256 } : {}
  const scratch = mkdtempSync(join(tmpdir(), 'gis-e2e-release-'))
  const trusted = join(scratch, 'trusted')
  const source = join(scratch, 'source')
  const store = join(scratch, verified ? 'releases' : 'store')
  const tool = join(trusted, 'scripts/gis-pack/sign.mjs')
  const node = (...args) => execFileSync(executable, ['--no-global-search-paths', ...args],
    { encoding: 'utf8', stdio: 'pipe', env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, ...pins } }).trim()
  function cleanup() {
    function unlock(dir) {
      chmodSync(dir, 0o700)
      for (const child of readdirSync(dir, { withFileTypes: true })) {
        if (child.isDirectory()) unlock(join(dir, child.name))
      }
    }
    unlock(scratch)
    rmSync(scratch, { recursive: true })
  }
  try {
    node(resolve(import.meta.dirname, '../gis-pack/sign.mjs'), 'test-build', trusted)
    const runtime = join(dirname(archives), 'runtime')
    const materialized = lstatSync(join(runtime, 'gis-runtime-closure.json'), { throwIfNoEntry: false }) !== undefined
    node(tool, 'stage', materialized ? runtime : checkout, archives, source,
      ...(materialized ? ['--materialized'] : []), ...(options.includeDev === true ? ['--include-dev'] : []))
    node(tool, 'test-sign', source, ...(materialized ? ['--build-python', trustedPython()] : []))
    node(tool, 'test-verify', source)
    const directory = node(tool, 'test-install', source, store)
    const entry = pathToFileURL(join(trusted, 'packages/gis/launcher-core/src/test-launcher.ts'))
    const launcher = await import(entry.href)
    const { prepare } = await import(new URL('./packs.ts',entry).href)
    const installed = { directory, testLauncher:launcher.testLauncher, prepare, cleanup }
    if (!verified) return installed
    const candidates = launcher.discoverReleases({resources:scratch},'dev-test')
    if (candidates.length !== 1 || candidates[0].directory !== directory) throw new Error('RELEASE_SELECTION_REQUIRED')
    assert.deepEqual(launcher.offlinePricing,offlinePricing)
    return {...installed,candidate:candidates[0]}
  } catch (error) {
    cleanup()
    throw error
  }
}

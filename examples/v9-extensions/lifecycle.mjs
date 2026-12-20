/** Phase 1 lifecycle for example payloads and an isolated native workbench for acceptance tests. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import Llm from '@deepseek-ai/dsh-llm'
import PluginManager from '@deepseek-ai/dsh-plugin-manager'
import {
  confirmAndMountExtension, inspectExtensionPayload, runExtensionTrial, verifyExtensionSnapshot, verifyTrialReceipt,
} from '@deepseek-ai/dsh-gis-agent-plugin-creation'
import * as Convert from '@deepseek-ai/dsh-gis-io-convert'
import Activation from '@deepseek-ai/dsh-gis-plugin-activation'
import * as WorkbenchPolicy from '@deepseek-ai/dsh-gis-workbench-policy'
import { nativeHost } from '../../scripts/gis-data-contracts/native-host.mjs'

const toolName = 'gis_extension_run_operator'

/** @param {Uint8Array} bytes - Exact file contents. @returns {string} Lowercase SHA-256 digest. */
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

/**
 * @param {string} id - Sibling example directory containing a descriptor and a payload.
 * @returns {Promise<object>} Phase 1 candidate metadata and payload path.
 */
export async function loadExample(id) {
  const directory = join(import.meta.dirname, id)
  const descriptor = JSON.parse(await readFile(join(directory, 'descriptor.json'), 'utf8'))
  return { directory, descriptor, source: join(directory, 'payload') }
}

/**
 * @param {object} example - Candidate from loadExample.
 * @param {object} sample - Params and optional named input bytes for the offline trial.
 * @returns {Promise<object>} Live Phase 1 receipt. Keep it in process until confirmation.
 */
export function trialExample({ source, descriptor }, sample) {
  return runExtensionTrial({ ...sample, source, descriptor })
}

/**
 * @param {object} example - Candidate reviewed by the Host.
 * @param {object} trial - Original passing receipt from trialExample.
 * @param {object} target - Host-owned storeRoot, keyDirectory and optional enabled selection.
 * @param {object} approval - Explicit confirmation from the Host's authenticated reviewer.
 * @returns {Promise<object>} Mounted release and verified immutable identity.
 */
export async function confirmExample({ source, descriptor }, trial, target, approval) {
  const { payload_sha256 } = await inspectExtensionPayload(source)
  assert(verifyTrialReceipt(trial, descriptor, payload_sha256), 'Expected a passing trial for this exact payload')
  const release = await confirmAndMountExtension({ ...target, source, descriptor, trial, approval })
  const { snapshot, publicKey } = release
  const manifest = await verifyExtensionSnapshot(snapshot.snapshotDirectory, publicKey.pem)
  assert.deepEqual(manifest, snapshot.manifest)
  assert.equal(manifest.descriptor.approval.review_digest, trial.trial_digest)
  return {
    ...release,
    snapshot_id: manifest.descriptor.snapshot_id,
    manifest_sha256: sha256(await readFile(join(snapshot.snapshotDirectory, 'manifest.json'))),
  }
}

async function writableDirectories(path) {
  await chmod(path, 0o700)
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isDirectory()) await writableDirectories(join(path, entry.name))
  }
}

/**
 * @param {import('node:test').TestContext} t - Owns cleanup of workers, scratch and the local signing key.
 * @returns {Promise<object>} Private test workspace and install target. Use one per process at a time.
 */
export async function exampleWorkspace(t) {
  const root = await mkdtemp(join(await realpath(import.meta.dirname), '.run-'))
  const workspace = join(root, 'work')
  const scratch = join(root, 'scratch')
  const target = { storeRoot: join(root, 'store'), keyDirectory: join(root, 'keys') }
  const env = {
    TMPDIR: scratch, NARB_NATIVE_CACHE_DIR: join(root, 'native-cache'),
    GIS_RESOURCE_BROKER_DB: join(root, 'broker.sqlite'), GIS_SANDBOX_MODE: 'L1_OCI',
  }
  const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  const cleanups = []
  t.after(async () => {
    const errors = []
    try {
      for (const dispose of cleanups.reverse()) {
        try {
          await dispose()
        } catch (error) {
          errors.push(error)
        }
      }
      assert.deepEqual(await readdir(scratch), [])
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      await writableDirectories(root)
      await rm(root, { recursive: true })
    }
    if (errors.length) throw new AggregateError(errors, 'Could not dispose the example workbench')
  })
  await mkdir(scratch, { mode: 0o700 })
  await mkdir(workspace, { mode: 0o700 })
  Object.assign(process.env, env)
  return { root, workspace, target, cleanups }
}

/**
 * @param {object} isolated - Paths and cleanup owner from exampleWorkspace.
 * @param {object} publicKey - Local signing public identity from the approved release.
 * @returns {Promise<object>} Workbench context and native tool caller bound to its Session.
 */
export async function openWorkbench({ root, workspace, target, cleanups }, publicKey) {
  const publicKeyPath = join(root, 'trusted-public.pem')
  await writeFile(publicKeyPath, publicKey.pem, { mode: 0o600, flag: 'wx' })
  const ctx = await nativeHost({ after: fn => cleanups.push(fn) }, workspace)
  ctx.baseUrl = pathToFileURL(root + '/').href
  ctx.provide('profileContext', { name: 'v9-examples', dir: root, home: root, cwd: workspace, startedBundles: [], overlays: [] })
  for (const service of [Loader, PluginManager, Llm, AgentRegistry, AgentLoop]) await ctx.plugin(service)
  const extensions = { storeRoot: target.storeRoot, publicKeyPath }
  await ctx.plugin(Activation, {
    schemaVersion: 1, revision: 'v9-examples', extensions,
    entries: ['gis-plugin-activation', 'gis-io-convert'].map(id =>
      ({ id, binding: null, requires: [], optional: [], readiness: 'not-required' })),
  })
  await ctx.plugin(Convert, {
    workspaceRoot: workspace, extensions, python: '/usr/bin/python3', runtimeManifest: join(root, 'runtime.json'),
    maxFileBytes: 8 * 2 ** 20, maxBatchBytes: 8 * 2 ** 20, maxOutputBytes: 8 * 2 ** 20, maxFeatures: 1000, maxCells: 1000,
    timeoutMs: 60_000,
  })
  await ctx.plugin(WorkbenchPolicy, { workspaceRoot: workspace })
  const handle = await ctx.agents.create({
    sessionId: 'v9-extension-examples', meta: { cwd: workspace }, agentOptions: { provider: 'fixture', model: 'offline' },
  })
  cleanups.push(() => handle.dispose())
  const { agent } = handle
  assert.equal(ctx.get('gisAgentPluginCreation'), undefined)
  let callId = 0
  async function call(name, args) {
    assert(ctx.tools.executable(name, agent), name)
    const { results: [{ result }] } = await ctx.tools.execute({
      agent, signal: AbortSignal.timeout(75_000),
      calls: [{ type: 'tool-call', id: 'v9-example-' + ++callId, name, arguments: JSON.stringify(args) }],
    })
    return result
  }
  return { ctx, call, runOperator: args => call(toolName, args), decode: args => call('gis_format_decode', args) }
}

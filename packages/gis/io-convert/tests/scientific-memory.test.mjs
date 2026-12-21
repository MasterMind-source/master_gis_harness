/** Observe native decode sizing before a container is started. */
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { ResourceBroker } from '@deepseek-ai/dsh-gis-sandbox-runner'
import profiles from '../../bundle-manifest/profiles.json' with { type: 'json' }
import '../../sandbox-runner/tests/isolated-broker.mjs'
import { FormatDecoder } from '../src/format-decode.ts'
import { resolveDecodeRequest } from '../src/format-decode-request.ts'
import { officialScientificCodec } from '../src/scientific-decode.ts'

test('scientific decode forwards the explicit tier and the profile opt-in to admission', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'gis-decode-memory-')))
  const env = profiles.optIn['scientific-memory-6gib'].environment
  const tierKey = 'GIS_SCIENTIFIC_MEMORY_TIER_GIB'
  const originalTier = process.env[tierKey]
  const originalMode = process.env.GIS_SANDBOX_MODE
  t.after(async () => {
    if (originalTier === undefined) delete process.env[tierKey]
    else process.env[tierKey] = originalTier
    if (originalMode === undefined) delete process.env.GIS_SANDBOX_MODE
    else process.env.GIS_SANDBOX_MODE = originalMode
    await rm(root, { recursive: true, force: true })
  })
  process.env.GIS_SANDBOX_MODE = 'L1_OCI'
  delete process.env[tierKey]
  const input = { input_path: 'image.cog.tif' }
  await writeFile(join(root, input.input_path), 'fixture')
  const request = { ...resolveDecodeRequest(input), format: 'cog' }
  const limits = { maxFileBytes: 1024, maxOutputBytes: 1024 }
  const decoder = new FormatDecoder({ ...limits, workspaceRoot: root, timeoutMs: 5000 })
  t.after(() => decoder.dispose())
  const signal = new AbortController().signal
  const stop = new Error('stop at admission')
  const grants = []
  t.mock.method(ResourceBroker.prototype, 'reserve', ({ ramMiB }) => { grants.push(ramMiB); throw stop })

  await assert.rejects(decoder.decode(input, root, signal), error => error === stop)
  await assert.rejects(officialScientificCodec.decode({ ...request, memoryTierGiB: 6 }, root, limits, signal, () => true),
    error => error === stop)
  Object.assign(process.env, env)
  await assert.rejects(decoder.decode(input, root, signal), error => error === stop)
  await assert.rejects(officialScientificCodec.decode({ ...request, memoryTierGiB: 4 }, root, limits, signal, () => true),
    error => error === stop)
  process.env[tierKey] = '4'
  await assert.rejects(decoder.decode(input, root, signal), { code: 'CONFIG' })
  assert.deepEqual(grants, [2048, 6144, 6144, 4096])
})

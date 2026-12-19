/** Cold profiling and read-only bytecode support in the real bubblewrap namespace. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, readlink, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createScope } from '@deepseek-ai/dsh-scope'
import { nativeHost } from '../../../../scripts/gis-data-contracts/native-host.mjs'
import { admittedTool, gateTool } from '../../plugin-activation/src/admission.ts'
import { withSandbox } from '../src/index.ts'

const repo = fileURLToPath(new URL('../../../../', import.meta.url))
const python = '/usr/bin/python3'
const linux = { skip: process.platform !== 'linux' }
const env = { ...process.env, GIS_SANDBOX_MODE: 'L1_BWRAP', GIS_HOST_PYTHON: python }
const fixture = join(repo, 'packages/gis/raster-algebra/tests/data/public/byte.tif')

test('standalone confirmation keeps its wrapper private to the admission', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gis-cold-admission-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const ctx = await nativeHost(t, root)
  const session = ctx.sessions.create('standalone', { meta: { cwd: root } })
  const agent = { id: session.id, session }
  await ctx.plugin(Object.assign(inner => { agent.ctx = createScope(inner, agent).ctx }, { inject: ['tools'] }))
  const name = 'cold_admission'
  ctx.effect(() => ctx.tools.register({
    name, description: 'Report admission', parameters: { type: 'object', additionalProperties: false },
    output: { schema: { type: 'object' }, render: () => [] },
    execute: async () => ({ ran: true }),
  }))
  const signal = new AbortController().signal
  const admission = gateTool(ctx, agent, name)
  assert.equal(admission.confirm(signal), true)
  const toolSet = await ctx.tools.resolve({ agent, signal, modelSelection: { provider: 'fixture', model: 'fixture' } })
  try {
    assert(ctx.tools.executable(name, agent, toolSet))
    assert.equal(admittedTool(ctx, agent, name, toolSet, new WeakMap()), undefined)
  } finally {
    toolSet.dispose()
    admission.restore()
  }
})

test('Loader, GIS admission and first sandbox call publish all nine timings', linux, async t => {
  const lane = await mkdtemp(join(tmpdir(), 'gis-cold-phases-'))
  t.after(() => rm(lane, { recursive: true, force: true }))
  const root = join(lane, 'workspace')
  const cache = join(lane, 'cache')
  await mkdir(root)
  await mkdir(cache, { mode: 0o700 })
  await copyFile(fixture, join(root, 'byte.tif'))
  const stdout = execFileSync(process.execPath, ['--import', 'tsx/esm',
    join(repo, 'scripts/benchmark-gis-coldstart.mjs'), '--sample', root], {
    cwd: repo, encoding: 'utf8', timeout: 60000,
    env: { ...env, GIS_SANDBOX_PYCACHE: cache, GIS_RESOURCE_BROKER_DB: join(lane, 'broker.sqlite') },
  })
  const stages = JSON.parse(stdout.trim().split('\n').at(-1))
  assert.deepEqual(Object.keys(stages), ['loader', 'activation', 'first_call', 'prepare_lease', 'input_snapshot',
    'sandbox_spawn', 'python_boot_import', 'worker_execute', 'output_readback_settle', 'total'])
  assert(Object.values(stages).every(ms => Number.isFinite(ms) && ms >= 0))
  assert(stages.first_call < stages.total)
  assert((await stat(join(root, 'stats.json'))).size > 0)
})

test('one-shot workers consume prewarmed bytecode and receive independent read-only inputs', linux, async t => {
  const lane = await mkdtemp(join(tmpdir(), 'gis-cold-cache-'))
  t.after(() => rm(lane, { recursive: true, force: true }))
  const root = join(lane, 'workspace')
  const cache = join(lane, 'cache')
  const worker = join(lane, 'worker.py')
  const module = join(lane, 'coldfixture.py')
  const source = join(root, 'data')
  await mkdir(root)
  await writeFile(source, 'source')
  await writeFile(module, 'VALUE = 42\n')
  await writeFile(worker, `
import errno
import importlib.util
from pathlib import Path
import json
import os
import sys

sys.path.insert(0, '/app')
bytecode = Path(importlib.util.cache_from_source('/app/coldfixture.py'))
payload = bytecode.read_bytes()
loaded = []
sys.addaudithook(lambda event, args: loaded.append(True) if event == 'marshal.loads' and args[0] == payload[16:] else None)
import coldfixture
assert coldfixture.VALUE == 42 and loaded
cache = os.stat('/pycache')
for fd in os.listdir('/proc/self/fd'):
    try:
        held = os.fstat(int(fd))
    except OSError as error:
        assert error.errno == errno.EBADF
    else:
        assert not os.path.samestat(held, cache)
for path in (bytecode, Path('/input/data')):
    try:
        path.open('wb').close()
    except OSError as error:
        assert error.errno == errno.EROFS or path == Path('/input/data') and error.errno == errno.EACCES
    else:
        raise AssertionError(path)
nonce = Path('/tmp/nonce')
assert not nonce.exists()
nonce.touch()
print(json.dumps(dict(namespace=os.readlink('/proc/self/ns/pid'), source=Path('/input/data').read_text())))
`)
  execFileSync(python, ['-I', '-B', join(repo, 'packages/gis/sandbox-runner/host/prewarm.py'), cache, '--app', module])
  const [name] = await readdir(join(cache, 'app'))
  const file = join(cache, 'app', name)
  const original = await readFile(file)
  const originalSource = await stat(source)
  const namespace = await readlink('/proc/self/ns/pid')
  const saved = Object.fromEntries(['GIS_SANDBOX_MODE', 'GIS_SANDBOX_PYCACHE', 'GIS_HOST_PYTHON', 'GIS_RESOURCE_BROKER_DB']
    .map(key => [key, process.env[key]]))
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
  Object.assign(process.env, { GIS_SANDBOX_MODE: 'L1_BWRAP', GIS_SANDBOX_PYCACHE: cache, GIS_HOST_PYTHON: python })
  process.env.GIS_RESOURCE_BROKER_DB = join(lane, 'broker.sqlite')
  const spec = { root, worker, resources: [module], inputBytes: 64, outputBytes: 1024, stdoutBytes: 1024,
    inputs: [{ path: 'data', name: 'data', maxBytes: 64 }] }
  const signal = AbortSignal.timeout(10000)
  for (let i = 0; i < 2; ++i) {
    await withSandbox(spec, signal, async job => {
      const staged = await stat(join(job.input, 'data'))
      assert.notEqual(staged.ino, originalSource.ino)
      assert.equal(staged.nlink, 1)
      const result = JSON.parse((await job.run({})).stdout)
      assert.notEqual(result.namespace, namespace)
      assert.equal(result.source, 'source')
    })
    assert.deepEqual(await readdir(root), ['data'])
  }
  assert.equal((await stat(source)).nlink, 1)
  assert.deepEqual(await readFile(file), original)
})

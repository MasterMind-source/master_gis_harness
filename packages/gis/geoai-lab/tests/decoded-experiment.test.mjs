import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import '../../sandbox-runner/tests/isolated-broker.mjs'
import { apply } from '../src/index.ts'

test('an approved experiment uses the pinned sci runtime and stages only the authorized decoder bytes', async t => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'geoai-sci-'))
  t.after(() => rm(workspaceRoot, { recursive: true, force: true }))
  await mkdir(join(workspaceRoot, 'assets'))
  await mkdir(join(workspaceRoot, 'runs'))
  const path = 'assets/observations.tif'
  execFileSync('/usr/bin/python3', ['-B', '-c', `
from osgeo import gdal
import sys
gdal.UseExceptions()
gdal.GetDriverByName("GTiff").Create(sys.argv[1], 1, 1, 1).Close()
`, join(workspaceRoot, path)])
  const sha256 = createHash('sha256').update(await readFile(join(workspaceRoot, path))).digest('hex')
  const session = { id: 'session', header: { cwd: workspaceRoot } }
  let reviewer, tool, dispose
  t.after(async () => dispose?.())
  await apply({
    inject() {},
    get() {},
    provide: (_, value) => { reviewer = value },
    effect: callback => { dispose = callback() },
    tools: { register: definition => { tool = definition; return () => {} } },
    sessions: { get: () => session },
    sandboxPolicy: { resolve: () => ({ workspaceRoot, mode: 'workspace-write' }) },
  }, { workspaceRoot, inputBytes: 2 ** 20, outputBytes: 2 ** 20,
    memoryBytes: 2 ** 30, stdoutBytes: 8192, timeoutMs: 30000 })
  assert.match(tool.description, /gis_extension_run_operator with capability_tag geoai\.lab/)
  const source = { artifact_kind: 'geotiff', path, sha256 }
  const request = { expId: 'decoded', script: 'import sklearn\nfrom PIL import Image\nwith Image.open("/input/' + path + '") as ds:\n    assert ds.width == 1\n',
    inputs: [source], image: 'sci', memoryTierGiB: 1, stagingBytes: 64 * 2 ** 20 }
  const issue = review => ({ ...review, device: 'cpu', ...reviewer.approveOnce(session, review) })
  const exec = { agent: { id: session.id, session }, callId: 'experiment', signal: AbortSignal.timeout(35000) }
  await assert.rejects(tool.execute({ ...issue(request), stagingBytes: 32 * 2 ** 20 }, exec), { code: 'APPROVAL_REQUIRED' })
  const result = await tool.execute({ ...issue(request), inputs: [path] }, exec)
  assert.equal(result.image, 'sci')
  assert.deepEqual(result.decodedSources, [source])
  const persisted = JSON.parse(await readFile(join(workspaceRoot, 'runs/decoded/config/request.json'), 'utf8'))
  assert.equal(persisted.memoryTierGiB, 1)
  assert.equal(persisted.stagingBytes, 64 * 2 ** 20)
  const other = { ...request, expId: 'changed', inputs: [{ ...source, sha256: 'a'.repeat(64) }] }
  await assert.rejects(tool.execute(issue(other), exec), { code: 'APPROVAL_DIGEST_MISMATCH' })
})

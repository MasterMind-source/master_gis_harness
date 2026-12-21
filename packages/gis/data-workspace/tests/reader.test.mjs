import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { WorkspaceDirectoryReader } from '../src/workspace.ts'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'workspace-reader-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  return { root, scope: 'session', path: '.', recursive: true, maxDepth: 4, maxEntries: 12,
    maxBytes: 1024, maxPathLength: 512, timeoutMs: 5000, limit: 1, signal: new AbortController().signal,
    authorize: async () => true }
}

test('recursive pages provide complete stat evidence and detect nested mutation across pages', async t => {
  const request = await fixture(t), reader = new WorkspaceDirectoryReader()
  await mkdir(join(request.root, 'folder'))
  await writeFile(join(request.root, 'folder', 'first.nc'), '12345')
  await writeFile(join(request.root, 'folder', 'second.nc'), '1234')
  const first = await reader.read(request)
  assert.equal(first.entries[0].type, 'directory')
  const second = await reader.read({ ...request, cursor: first.nextCursor })
  const last = await reader.read({ ...request, cursor: second.nextCursor })
  assert.equal(last.nextCursor, null)
  assert.equal(last.truncated, false)
  assert.equal(last.totalBytes, 9)
  assert.deepEqual([second.entries[0].path, last.entries[0].path].sort(), ['folder/first.nc', 'folder/second.nc'])
  await writeFile(join(request.root, second.entries[0].path), 'changed')
  await assert.rejects(reader.read({ ...request, cursor: second.nextCursor }), { code: 'WORKSPACE_STALE' })
})

test('the scanner reports depth, total bytes, elapsed time and omitted entries', async t => {
  const request = { ...await fixture(t), limit: 10 }, reader = new WorkspaceDirectoryReader()
  await mkdir(join(request.root, 'folder'))
  const path = join(request.root, 'folder', 'huge.nc')
  await writeFile(path, '')
  await truncate(path, 2 ** 35)
  assert.equal((await reader.read({ ...request, maxDepth: 1 })).truncation, 'depth')
  const bytes = await reader.read(request)
  assert.equal(bytes.truncation, 'bytes')
  assert.equal(bytes.nextCursor, null)
  assert.equal(bytes.totalBytes, 0)
  const exact = await reader.read({ ...request, maxBytes: 2 ** 35, maxEntries: 2 })
  assert.equal(exact.truncated, false)
  assert.equal(exact.totalBytes, 2 ** 35)
  const keepAlive = setInterval(() => {}, 1000)
  try {
    const timed = await reader.read({ ...request, timeoutMs: 10, authorize: (_path, signal) => new Promise((_resolve, reject) => {
      if (signal.aborted) reject(signal.reason)
      else signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }) })
    assert.equal(timed.truncation, 'time')
    assert.equal(timed.entries.length, 0)
  } finally { clearInterval(keepAlive) }
  await symlink(path, join(request.root, 'linked.nc'))
  const omitted = await reader.read({ ...request, maxBytes: 2 ** 35 })
  assert.equal(omitted.truncation, 'omitted')
  assert.equal(omitted.omitted, 1)
})

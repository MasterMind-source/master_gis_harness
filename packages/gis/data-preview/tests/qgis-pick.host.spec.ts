import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { selectionReader } from '../src/selection.ts'

it('checks the Studio selection again after hashing the authorized project', async () => {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'gis-pick-revision-'))
  onTestFinished(() => rm(workspaceRoot, { recursive: true, force: true }))
  const path = 'project.qgz'
  const bytes = Buffer.from('project bytes')
  await writeFile(join(workspaceRoot, path), bytes)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const intent = { kind: 'qgis', revision: 1, layerId: 'points', dataDigest: 'a'.repeat(64), fid: 42 }
  let reads = 0
  const read = await selectionReader({
    sessionId: 'preview', deployment: workspaceRoot, workspaceRoot, live: () => true,
    qgis: async () => ({ path, sha256: ++reads <= 3 ? sha256 : 'b'.repeat(64) }),
    inspect: async () => { throw new Error('unexpected inspection') },
    viewer: async () => { throw new Error('unexpected viewer') },
  }, intent)
  expect(JSON.parse(await read())).toMatchObject({ ...intent, path, fileSha256: sha256 })
  await expect(read()).rejects.toThrow('Selection unavailable')
  expect(reads).toBe(4)
})

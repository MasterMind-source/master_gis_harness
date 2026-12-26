/** Literal matches use the original bytes across file stream chunks. */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createSecretScanner } from './secret-scan.mjs'

test('finds UTF-8 and binary secrets split across a file stream boundary', async t => {
  const root = await mkdtemp(join(tmpdir(), 'gis-secret-scan-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const text = '地图'
  const secret = Buffer.concat([Buffer.from(text), Buffer.from([0, 0xff, 0xfe])])
  const padding = Buffer.alloc(64 * 1024 - 2, 0xff)
  const prefix = Buffer.concat([padding, secret.subarray(0, 2)])
  const suffix = secret.subarray(2)
  const splitFile = join(root, 'split.bin')
  const prefixFile = join(root, 'prefix.bin')
  const suffixFile = join(root, 'suffix.bin')
  await writeFile(splitFile, Buffer.concat([prefix, suffix]))
  await writeFile(prefixFile, prefix)
  await writeFile(suffixFile, suffix)

  const containsSecret = createSecretScanner(new Set(['absent', secret]))
  assert.equal(await containsSecret(prefixFile), false)
  assert.equal(await containsSecret(suffixFile), false)
  assert.equal(await containsSecret(splitFile), true)
  assert.equal(await createSecretScanner([text])(splitFile), true)
  assert.equal(await createSecretScanner(['', Buffer.alloc(0)])(splitFile), false)
  await assert.rejects(containsSecret(join(root, 'missing.bin')), { code: 'ENOENT' })
})

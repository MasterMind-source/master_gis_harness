import assert from 'node:assert/strict'
import { access } from 'node:fs/promises'
import test from 'node:test'

test('the package exports the standalone Python runtime resource', async () => {
  const resource = import.meta.resolve('@deepseek-ai/dsh-raster-runtime/runtime.py')
  assert.equal(resource, new URL('../runtime.py', import.meta.url).href)
  await access(new URL(resource))
})

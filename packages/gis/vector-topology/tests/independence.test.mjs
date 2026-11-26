import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'

const packageRoot = join(import.meta.dirname, '..')
const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'))
const dependencies = Object.keys({
  ...manifest.dependencies,
  ...manifest.peerDependencies,
  ...manifest.devDependencies,
})

test('vector-topology has no GIS Plugin dependency', async () => {
  assert.deepEqual(dependencies.filter(name => name.startsWith('@deepseek-ai/dsh-gis-')), [])
  const sourceFiles = ['src/index.ts', 'src/engine.ts', 'src/backend.py']
  for (const file of sourceFiles) {
    const source = await readFile(join(packageRoot, file), 'utf8')
    assert.doesNotMatch(source, /@deepseek-ai\/dsh-gis-/)
  }
})

test('vector-topology keeps one fixed topology Tool owner', async () => {
  const source = await readFile(join(packageRoot, 'src/index.ts'), 'utf8')
  assert.equal((source.match(/name: 'vector\.topology\.validate'/g) ?? []).length, 1)
  assert.match(source, /ruleSetVersion: \{ type: 'string', required: true, enum: \['topology-v1'\]/)
})

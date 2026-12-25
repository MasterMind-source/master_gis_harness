/** Exercise the package build that supplies the foundation archive's JavaScript. */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { build } from 'tsdown'
import planning from '../../packages/gis/agent-planning/tsdown.config.ts'

test('rebuilding agent planning replaces the shared chunk and preserves compiler output', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'gis-planning-build-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ name: 'planning-fixture', type: 'module' }))
  mkdirSync(join(cwd, 'src'))
  mkdirSync(join(cwd, 'lib/types'), { recursive: true })
  const compiled = join(cwd, 'lib/types/workflow-types.js')
  writeFileSync(compiled, 'export {}\n')
  for (const entry of planning.entry) {
    writeFileSync(join(cwd, entry), 'export { value } from "./workflow-dag-contract.js"\n')
  }
  async function bundle(value) {
    writeFileSync(join(cwd, 'src/workflow-dag-contract.ts'), `export const value = ${value}\n`)
    await build({ ...planning, cwd, config: false, logLevel: 'silent' })
    const chunks = readdirSync(join(cwd, 'lib')).filter(name => name.startsWith('workflow-dag-contract-'))
    assert.equal(chunks.length, 1)
    for (const entry of ['index.js', 'workflow-dag.js']) {
      assert.ok(readFileSync(join(cwd, 'lib', entry), 'utf8').includes(chunks[0]))
    }
    return chunks[0]
  }
  const previous = await bundle(1)
  assert.notEqual(await bundle(2), previous)
  assert.equal(readFileSync(compiled, 'utf8'), 'export {}\n')
})

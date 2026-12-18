/** Inspect a sealed stage in a separate process before executing any of its code. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { probe } from './probe.mjs'

const read = path => JSON.parse(readFileSync(path, 'utf8'))
const profile = read('/home/trial/profiles/user/bundle.json')
const { stage, id, kind, sha256 } = profile
const files = readdirSync(stage, { recursive: true, withFileTypes: true }).filter(item => item.isFile())
  .map(item => (item.parentPath + '/' + item.name).slice(stage.length + 1)).sort()
const entries = files.map(file => [file, readFileSync(stage + '/' + file, 'utf8')])
assert.equal(createHash('sha256').update(JSON.stringify(entries)).digest('hex'), sha256)
const probes = await probe(profile.host)
let compiled
if (kind === 'workbench') {
  const task = read(stage + '/task.json')
  assert.equal(task.id, id)
  assert.equal(task.installablePack, false)
  assert.ok(task.steps.every(step => step.plugin === 'gis-data-workspace'
    && ['workspace.discover', 'workspace.reference'].includes(step.tool)))
} else {
  const pkg = read(stage + '/package.json')
  const schema = read(stage + '/schema.json')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.cordis.name, id)
  assert.equal(pkg.scripts, undefined)
  assert.equal(schema.input.properties.points.items.items.type, 'number')
  assert.equal(schema.output.properties.count.type, 'integer')
  assert.ok(readFileSync(stage + '/SKILL.md', 'utf8').startsWith('---\nname: ' + id + '\n'))
  assert.ok(files.includes('tests/sample.test.mjs'))
  if (kind === 'ts') {
    execFileSync(process.execPath, ['/compiler/lib/tsc.js', '-p', stage, '--outDir', '/tmp/dist'])
    compiled = readFileSync('/tmp/dist/index.js', 'utf8')
    assert.match(compiled, /export function apply/u)
  } else execFileSync(process.execPath, ['--check', stage + '/src/index.js'])
}
console.log(JSON.stringify({ probes, compiled }))

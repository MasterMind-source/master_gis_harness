/** Offline acceptance using prior synthetic vision exports and locally fitted tabular fixtures. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, after } from 'node:test'
import { evaluateStatic } from '../../sandbox-runner/src/index.ts'
import { evaluatePublishedArtifact } from '../src/trainer.ts'

const record = process.env.GEOAI_EVAL_FIXTURES
assert.ok(record && process.env.GIS_RESOURCE_BROKER_DB, 'Set the fixture index and a private broker database')
const fixtures = JSON.parse(readFileSync(record, 'utf8'))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const root = mkdtempSync(join(tmpdir(), 'gis-eval-cases-'))
after(() => rmSync(root, { force: true, recursive: true }))

for (const fixture of fixtures) {
  test(fixture.name, async () => {
    const report = await evaluatePublishedArtifact(fixture.request, AbortSignal.timeout(35000))
    for (const [key, value] of Object.entries(fixture.expected)) assert.deepEqual(report[key], value)
    console.log(JSON.stringify({ name: fixture.name, ...report }))
  })
}

const check = (path, hash) => evaluateStatic({ root, model: { path, sha256: hash } }, AbortSignal.timeout(20000))
for (const extension of ['pkl', 'pickle', 'joblib', 'pt', 'pth']) {
  test('rejects .' + extension + ' before launch', async () => {
    const body = Buffer.from('inert test fixture')
    const path = 'unsafe.' + extension
    writeFileSync(join(root, path), body)
    await assert.rejects(check(path, sha256(body)), { code: 'UNSUPPORTED_ARTIFACT' })
  })
}

for (const value of [NaN, Infinity, -Infinity]) {
  test('rejects ' + value + ' safetensors in the evaluator', async () => {
    const header = Buffer.from(JSON.stringify({ 'layer.weight': { dtype: 'F32', shape: [1], data_offsets: [0, 4] } }))
    const size = Buffer.alloc(8)
    const data = Buffer.alloc(4)
    size.writeBigUInt64LE(BigInt(header.length))
    data.writeFloatLE(value)
    const body = Buffer.concat([size, header, data])
    const path = 'nonfinite.safetensors'
    writeFileSync(join(root, path), body)
    await assert.rejects(check(path, sha256(body)), { code: 'NONFINITE' })
  })
}

test('rejects tampered bytes and symbolic links before launch', async () => {
  const linear = fixtures.find(entry => entry.name === 'tabular pure Python linear')
  const path = 'model.json'
  copyFileSync(join(linear.request.root, linear.request.model.path), join(root, path))
  symlinkSync(path, join(root, 'link.json'))
  await assert.rejects(check(path, '0'.repeat(64)), { code: 'INPUT_CHANGED' })
  await assert.rejects(check('link.json', linear.request.model.sha256), { code: 'PATH_DENIED' })
})

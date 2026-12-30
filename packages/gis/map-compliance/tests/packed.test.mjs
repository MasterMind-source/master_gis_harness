/** Run with node --test after bundle, or supply MAP_COMPLIANCE_TGZ and DSH_HOST_ROOT. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { mount } from './host.mjs'

function chunk(type, data = Buffer.alloc(0)) {
  const bytes = Buffer.alloc(data.length + 12)
  bytes.writeUInt32BE(data.length)
  bytes.write(type, 4)
  data.copy(bytes, 8)
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4)
  return bytes
}

const png = Buffer.concat([
  Buffer.from('89504e470d0a1a0a', 'hex'),
  chunk('IHDR', Buffer.from('00000002000000010800000000', 'hex')),
  chunk('IDAT', deflateSync(Buffer.from([0, 0, 255]))), chunk('IEND'),
])
const files = { map: 'map.png', metadata: 'meta.json', rules: 'rules.json' }
const report = 'compliance-report.json'
const size = { id: 'size', type: 'png_dimensions', category: 'technical', expected: { width: 2, height: 1 } }
const title = { id: 'title', type: 'metadata_required', category: 'technical', field: 'title' }
const legal = { id: 'law', type: 'publication', category: 'Legal' }
const future = { id: 'scale', type: 'scale', category: 'technical' }
const metadata = { schemaVersion: 1, title: 'Atlas' }
const ruleSet = rules => ({ schemaVersion: 1, ruleSetId: 'atlas', ruleSetVersion: '2.3', rules })
const receipt = (path, data) => ({ path, sha256: createHash('sha256').update(data).digest('hex'), sizeBytes: data.length })

test('packed compliance checks in Cordis', { timeout: 60000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'compliance-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const host = await mount(t, root)
  await t.test('invalid deployment budgets and trusted root', host.checkBudgets)
  await t.test('cancel before dispatch', async () => {
    const result = await host.call(root, files, AbortSignal.abort())
    assert.equal(result.isError, true)
    assert.match(result.error.message, /aborted before dispatch/)
  })

  async function invoke({ rules = [size], meta = metadata, map = png, args = {}, setup, outside = false, set = ruleSet(rules) }) {
    const cwd = mkdtempSync(join(root, outside ? 'trusted-other-' : 'trusted/map-'))
    const bytes = [map, meta, set].map(x => Buffer.isBuffer(x) ? x : Buffer.from(typeof x === 'string' ? x : JSON.stringify(x)))
    const inputs = Object.values(files).map((path, i) => {
      writeFileSync(join(cwd, path), bytes[i])
      return receipt(path, bytes[i])
    })
    setup?.(cwd)
    const result = await host.call(cwd, { ...files, ...args })
    for (const input of inputs) assert.deepEqual(receipt(input.path, readFileSync(join(cwd, input.path))), input)
    return { result, inputs, output: join(cwd, report) }
  }

  const passSize = 'PNG dimensions match the rule'
  const failSize = 'PNG dimensions do not match the rule'
  const declared = 'Metadata field is declared'
  const absent = 'Metadata field title is missing'
  const review = 'Legal or jurisdictional rule requires expert review'
  const unknown = 'Rule type scale is not implemented in this slice'
  const mismatch = { ...size, expected: { width: 2, height: 2 } }
  const many = n => Array.from({ length: n }, (_, i) => ({ ...title, id: 'field-' + i }))

  async function check(name, fixture, overall, expected, technicalStatus = overall) {
    await t.test(name, async () => {
      const { result, inputs, output } = await invoke(fixture)
      assert.equal(result.isError, false, result.error?.message)
      const { value } = result
      assert.equal(value.success, true)
      assert.equal(value.tool, 'map.compliance_check')
      assert.deepEqual(value.execution, { state: 'completed' })
      assert.deepEqual(JSON.parse(result.content[0].text), value)
      assert.deepEqual(value.inputs, inputs)
      const checks = fixture.rules.map(({ id, category }, i) => {
        const [status, message] = expected[i]
        return { id, category: category.toLowerCase(), result: status, message, reviewRequired: status === 'UNKNOWN' }
      })
      const summary = { overall, technicalStatus, legalStatus: 'UNKNOWN', reviewRequired: true,
        ruleSetId: 'atlas', ruleSetVersion: '2.3', checks }
      assert.deepEqual(value.summary, summary)
      const data = readFileSync(output)
      assert.deepEqual(value.report, { ...receipt(report, data), mediaType: 'application/json' })
      assert.deepEqual(JSON.parse(data), {
        schemaVersion: 1, tool: 'map.compliance_check', dimensions: { width: 2, height: 1 },
        map: inputs[0], metadata: inputs[1], rules: inputs[2], summary,
      })
      console.log(name, value.callId, value.report.sha256, overall, checks.length)
      if (checks.length < 4) console.log(data.toString())
    })
  }

  await check('dimensions and title', { rules: [size, title] }, 'PASS', [['PASS', passSize], ['PASS', declared]])
  await check('wrong height', { rules: [mismatch] }, 'FAIL', [['FAIL', failSize]])
  await check('missing title', { rules: [title], meta: { schemaVersion: 1 } }, 'FAIL', [['FAIL', absent]])
  await check('numeric zero', { rules: [title], meta: { ...metadata, title: 0 } }, 'PASS', [['PASS', declared]])
  await check('legal review', { rules: [size, legal] }, 'UNKNOWN', [['PASS', passSize], ['UNKNOWN', review]], 'PASS')
  await check('unimplemented check', { rules: [future] }, 'UNKNOWN', [['UNKNOWN', unknown]])
  await check('failure takes precedence', { rules: [future, title, legal], meta: { ...metadata, title: '  ' } },
    'FAIL', [['UNKNOWN', unknown], ['FAIL', absent], ['UNKNOWN', review]])
  await check('64 rules', { rules: many(64) }, 'PASS', many(64).map(() => ['PASS', declared]))

  const invalidInput = ['INVALID_INPUT', 'input', 'INVALID']
  const invalidSchema = ['SCHEMA_INVALID', 'input', 'INVALID']
  const reportLimit = ['RESOURCE_LIMIT', 'export', 'LIMIT_EXCEEDED']
  async function refuse(name, fixture, code, fields) {
    await t.test(name, async () => {
      const { result, output } = await invoke(fixture)
      assert.equal(result.isError, true)
      if (fields) {
        const [phase, reason] = fields
        const action = code === 'RESOURCE_LIMIT' ? 'Inspect the failure before retrying. Do not retry automatically.'
          : 'Correct the input before retrying.'
        assert.equal(result.error.message, `${code} — phase=${phase} reason=${reason}. ${action}`)
      } else {
        assert.match(result.error.message, new RegExp('^' + code + '(?: — |:)'))
      }
      if (code === 'OUTPUT_EXISTS') assert.equal(readFileSync(output, 'utf8'), 'existing')
      else assert.equal(existsSync(output), false)
    })
  }
  function refuseWorker(name, fixture, [code, ...fields]) {
    return refuse(name, fixture, code, fields)
  }
  for (const key of Object.keys(files)) {
    await refuse('missing ' + key, { args: { [key]: 'missing.' + files[key].split('.')[1] } }, 'PATH_DENIED')
  }
  for (const path of ['../map.png', '/map.png', 'a//map.png', 'map.jpg', '', 'a'.repeat(256) + '.png']) {
    await refuse('invalid path ' + path.slice(0, 16), { args: { map: path } }, 'PATH_DENIED')
  }
  await refuse('sibling workspace', { outside: true }, 'WORKSPACE')
  await refuse('symbolic link', { args: { map: 'alias.png' }, setup: cwd => symlinkSync(files.map, join(cwd, 'alias.png')) }, 'PATH_DENIED')
  await check('only the declared PNG enters the private workspace', {
    rules: [size], setup: cwd => writeFileSync(join(cwd, files.map + '.aux.xml'), 'untrusted'),
  }, 'PASS', [['PASS', passSize]])
  await refuse('existing report', { setup: cwd => writeFileSync(join(cwd, report), 'existing') }, 'OUTPUT_EXISTS')
  await refuseWorker('aliased JSON inputs', { args: { metadata: files.rules } }, invalidInput)
  await refuse('empty map', { map: '' }, 'INPUT_SIZE')
  await refuse('file above limit', { meta: ' '.repeat(host.config.maxFileBytes + 1) }, 'BUDGET_EXCEEDED')
  await refuseWorker('oversized report', { rules: [{ ...size, id: '圖'.repeat(2650) }] }, reportLimit)
  await refuse('oversized job', { args: { rules: 'x'.repeat(65536) } }, 'INPUT')

  const corrupt = Buffer.from(png)
  corrupt[43] ^= 1
  for (const [name, map] of [
    ['bad signature', 'not a map'], ['truncated dimensions', png.subarray(0, 18)],
    ['header without image', png.subarray(0, 24)], ['corrupt image', corrupt],
    ['zero width', invalidWidth(0)], ['extreme width', invalidWidth(10001)],
  ]) await refuseWorker(name, { map }, invalidInput)

  function invalidWidth(width) {
    const header = Buffer.from(png.subarray(16, 29))
    header.writeUInt32BE(width)
    return Buffer.concat([png.subarray(0, 8), chunk('IHDR', header), png.subarray(33)])
  }
  for (const meta of ['{', [], { schemaVersion: true }, { schemaVersion: 2 }, '{"schemaVersion":1,"title":NaN}']) {
    await refuseWorker('invalid metadata ' + JSON.stringify(meta), { meta }, invalidSchema)
  }
  for (const set of ['{', [], {}, { ...ruleSet([size]), schemaVersion: true }, { ...ruleSet([title]), ruleSetId: '' }]) {
    await refuseWorker('invalid rule set ' + JSON.stringify(set), { set }, invalidSchema)
  }
  for (const [name, rules] of [
    ['no rules', []], ['65 rules', many(65)], ['non-object', [null]], ['missing fields', [{}]],
    ['unknown category', [{ ...title, category: 'other' }]], ['empty id', [{ ...title, id: '' }]],
    ['bad field', [{ ...title, field: 'a.b' }]], ['long field', [{ ...title, field: 'x'.repeat(65) }]],
    ['missing dimensions', [{ ...size, expected: {} }]],
  ]) await refuseWorker(name, { rules }, invalidSchema)
  for (const width of [true, 0, -1, 1.5, 2 ** 50]) {
    await refuseWorker('invalid expected width ' + width, { rules: [{ ...size, expected: { width, height: 1 } }] }, invalidSchema)
  }
  await t.test('tool schema rejects missing and non-string arguments', async () => {
    for (const args of [{}, { ...files, metadata: 7 }]) {
      const result = await host.call(root, args)
      assert.equal(result.isError, true)
      assert.match(result.error.message, /map|metadata/)
    }
  })
  await t.test('dispose removes tool and prevents further calls', host.dispose)
})

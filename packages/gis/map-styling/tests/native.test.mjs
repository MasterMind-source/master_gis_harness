/** Run inside a native fixture host with the packed styling plugin installed. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, symlinkSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { boot } from '@deepseek-ai/dsh-app-boot'

test('style publication preserves the v1 consumer and checks v2 codes, labels and colors', async t => {
  const root = mkdtempSync(join(tmpdir(), 'style-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const profile = join(root, 'cordis.yml')
  const services = ['session', 'session-projection', 'system-prompt', 'tools', 'tool-executor-native']
  writeFileSync(profile, JSON.stringify([
    ...services.map(id => ({ id, name: '@deepseek-ai/dsh-' + id })),
    { id: 'policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { workspaceRoot: root, mode: 'workspace-write' } },
    { id: 'style', name: '@deepseek-ai/dsh-gis-map-styling', config: { trustedRoots: [root] } },
  ]))
  const ctx = await boot('map-style-test', profile, undefined, undefined, new URL('.', import.meta.url).href)
  t.after(() => ctx.fiber.dispose())
  const session = ctx.sessions.create('styling', { meta: { cwd: root } })
  const schemas = ctx.tools.schemas()
  assert.equal(schemas.length, 1)
  const snapshot = new URL('model-schema.snapshot.json', import.meta.url)
  assert.deepEqual(schemas, JSON.parse(readFileSync(snapshot)))
  let id = 0
  async function create(args, refusal) {
    const result = await ctx.tools.execute({
      agent: { id: session.id, session, ctx }, signal: AbortSignal.timeout(10000),
      calls: [{ type: 'tool-call', id: 'style-' + ++id, name: 'map.create_style', arguments: JSON.stringify(args) }],
    })
    const { isError, content, value } = result.results[0].result
    assert.equal(isError, Boolean(refusal), JSON.stringify(content))
    if (refusal) return assert.match(JSON.stringify(content), refusal)
    const file = readFileSync(join(root, args.output))
    assert.equal(value.output.sha256, createHash('sha256').update(file).digest('hex'))
    assert.equal(value.output.sizeBytes, file.length)
    return JSON.parse(file)
  }
  const legacy = { upperBounds: [2], classes: [{ label: 'Low', color: '#123456' }, { label: 'High', color: '#abcdef' }],
    noData: { label: 'Missing', color: '#999999' } }
  const v1 = { ...legacy, output: 'legacy.json' }
  assert.deepEqual(await create(v1), { schemaVersion: 1, ...legacy })
  const consumer = process.env.GIS_LAYOUT_BACKEND
  assert.ok(consumer, 'Provide the read-only v1 layout backend path for compatibility verification')
  execFileSync('/usr/bin/python3', ['-I', '-B', '-c', `
import json, runpy, sys
from pathlib import Path
from types import SimpleNamespace
reader = runpy.run_path(sys.argv[1])['read_style']
file = Path(sys.argv[2])
assert reader(SimpleNamespace(destination=file)) == json.loads(file.read_text())
`, consumer, join(root, v1.output)])
  await create(v1, /OUTPUT_EXISTS/)
  await create({ ...v1, noData: { label: 'White', color: '#ffffff' } }, /COLOR/)
  await create({ ...v1, noData: { label: '空', color: '#112233' } }, /LABEL/)
  const classes = ['#ffffff', '#cccccc', '#000000', '#cccc11', '#DDeeff', '#fee400']
    .map((color, i) => ({ label: '变化 ' + i + ' 公顷 10%', color }))
  const v2 = { ...v1, schemaVersion: 2, classes, upperBounds: [-.25, -.1, 0, .1, .25], output: 'style.json' }
  const style = await create(v2)
  assert.deepEqual(style.classCodes, [1, 2, 3, 4, 5, 6])
  assert.equal(style.classes[4].color, '#ddeeff')
  await create({ ...v2, classCodes: [1, 2, 3, 4, 5, 5] }, /CODES/)
  await create({ ...v2, noData: classes[2] }, /LABEL/)
  await create({ ...v2, upperBounds: [0, 1, 1, 2, 3] }, /BOUNDS/)
  await create({ ...v2, output: '../style.json' }, /PATH/)
  mkdirSync(join(root, '图例'))
  const nested = await create({ ...v2, output: '图例/变化.json', classCodes: [10, 20, 30, 40, 50, 60] })
  assert.equal(nested.classCodes[0], 10)
  symlinkSync(join(root, '图例'), join(root, 'alias'))
  await create({ ...v2, output: 'alias/escape.json' }, /ELOOP|ENOTDIR|PATH/)
  assert.deepEqual(readdirSync(join(root, '图例')), ['变化.json'])
  assert.deepEqual(readdirSync(root).sort(), ['alias', 'cordis.yml', 'legacy.json', 'style.json', '图例'])
  await [...ctx.loader.entries()].find(e => e.options.name.endsWith('gis-map-styling')).fiber.dispose()
  await ctx.loader.await()
  assert.deepEqual(ctx.tools.schemas(), [])
})

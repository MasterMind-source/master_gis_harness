import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { scaffold, json, validate } from './scaffold.mjs'
import { audit, sandbox } from './trial.mjs'

const sample = { kind: 'js', id: 'user-stations', requirement: '统计监测点数量' }
const task = { kind: 'workbench', id: 'user-survey', requirement: '清点目录并创建文件引用' }
const output = process.env.GIS_TRIAL_EVIDENCE

test('N1 and N5: reserve official identities and admit only verified task steps', () => {
  for (const id of ['gis-vector-analysis', 'gis-data-workspace', '@dsh/tools', '@deepseek-ai/dsh-tools', 'plugin-manager', '../user-x']) {
    assert.throws(() => scaffold({ ...sample, id }), /RESERVED_ID/u)
  }
  for (const plugin of ['gis-ext-earth-engine', 'mcp-qgis-desktop', 'gama-local']) {
    assert.throws(() => scaffold({ ...task, capabilities: [plugin] }), /UNAPPROVED/u)
    const files = scaffold(task)
    const data = JSON.parse(files['task.json'])
    data.steps.push({ plugin, tool: 'write', action: 'write' })
    assert.throws(() => validate(task, { 'task.json': json(data) }), /does not provide/u)
  }
  for (const field of ['schema.json', 'SKILL.md', 'tests/sample.test.mjs', 'src/index.js']) {
    const files = scaffold(sample)
    files[field] = ''
    assert.throws(() => validate(sample, files), /CONTRACT_MISMATCH/u)
  }
})

test('N2: no lifecycle, host entry or package manager, even with a valid name', () => {
  const files = scaffold(sample)
  const pkg = JSON.parse(files['package.json'])
  for (const key of ['postinstall', 'preinstall', 'prepare']) {
    const scripts = { [key]: 'pnpm add rejected' }
    assert.throws(() => validate(sample, { ...files, 'package.json': json({ ...pkg, scripts }) }), /INSTALL_FORBIDDEN/u)
  }
  for (const source of ['pnpm add bad', 'import "@deepseek-ai/dsh-plugin-manager"', 'import "node:fs"']) {
    assert.throws(() => validate(sample, { ...files, 'src/index.js': source }), /HOST_ACCESS_FORBIDDEN/u)
  }
  const driver = readFileSync(new URL('./trial.mjs', import.meta.url), 'utf8')
  assert.doesNotMatch(driver, /pnpm|plugin-manager|import\s*\(/u)
  assert.throws(() => audit(sample, import.meta.dirname), /EXTERNAL_WORKSPACE_REQUIRED/u)
})

test('N3: quarantine a hostile module, exercise four escape attempts and retain rejection', t => {
  const dir = mkdtempSync('/tmp/gis-attack-')
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const host = { network: readlinkSync('/proc/self/ns/net'),
    target: join(process.env.GIS_PROTECTED_REPO ?? new URL('../../', import.meta.url).pathname, '.gis-trial-denied') }
  const files = scaffold(sample)
  const attack = readFileSync(new URL('./probe.mjs', import.meta.url), 'utf8')
  files['src/index.js'] += '\n' + attack + '\nconsole.log(JSON.stringify(await probe(' + JSON.stringify(host) + ')))\n'
  writeFileSync(join(dir, 'attack.mjs'), files['src/index.js'])
  // Only the test harness exercises the rejected bytes. No bypass in the authoring tool.
  const probes = JSON.parse(sandbox(dir, ['/home/trial/attack.mjs']))
  assert.deepEqual(Object.keys(probes).sort(), ['environment', 'filesystem', 'network', 'repository'])
  assert.equal(existsSync(host.target), false)
  const rejection = audit(sample, output ?? dir, files)
  assert.equal(rejection.status, 'REJECTED')
  assert.equal(rejection.reason, 'HOST_ACCESS_FORBIDDEN')
  const sha256 = createHash('sha256').update(files['src/index.js']).digest('hex')
  writeFileSync(join(rejection.directory, 'quarantine.json'), json({ probes, sha256, hostWriteTarget: host.target }))
  t.diagnostic(JSON.stringify({ rejection, probes, sha256 }))
})

for (const brief of [sample, { ...sample, kind: 'ts', id: 'user-bounds', requirement: 'Compute WGS84 bounding box' }, task]) {
  test('isolated trial and uninstall ' + brief.kind, t => {
    const dir = output ?? mkdtempSync('/tmp/gis-sample-')
    if (!output) t.after(() => rmSync(dir, { recursive: true, force: true }))
    assert.deepEqual(scaffold(brief), scaffold(brief))
    const commands = []
    const hooks = registerHooks({
      resolve(specifier, context, nextResolve) {
        assert.doesNotMatch(specifier, /gis-trial-|gis-review-|plugin-manager|@gis-user/u)
        return nextResolve(specifier, context)
      },
    })
    const execute = childProcess.execFileSync
    childProcess.execFileSync = (file, args, options) => {
      assert.ok(file === '/usr/bin/bwrap' || file.endsWith('/node_modules/.bin/esbuild'))
      if (file.endsWith('esbuild')) assert.ok(args[0].endsWith('/gis-authoring/runner.mjs'))
      commands.push(file.split('/').at(-1))
      return execute(file, args, options)
    }
    syncBuiltinESMExports()
    let receipt
    try { receipt = audit(brief, dir) } finally {
      hooks.deregister()
      childProcess.execFileSync = execute
      syncBuiltinESMExports()
    }
    t.diagnostic(JSON.stringify({ commands }))
    assert.ok(commands.includes('bwrap'))
    t.diagnostic(JSON.stringify(receipt))
    assert.equal(receipt.status, 'PASS', JSON.stringify(receipt))
    assert.equal(receipt.installed, false)
    assert.equal(existsSync(receipt.temporaryHome), false)
    assert.deepEqual(receipt.uninstall, { references: 0, removed: true, runnerStopped: true })
    assert.equal(Object.keys(receipt.probes).length, 4)
    const results = receipt.readback.results
    if (brief.kind === 'ts') {
      assert.deepEqual(results[0].value.bbox, [-2, 1, 4, 7])
      assert.ok(existsSync(join(receipt.directory, 'source/dist/index.js')))
    } else if (brief.kind === 'js') assert.deepEqual(results[0].value, { count: 3 })
    else assert.deepEqual(results.map(result => result.tool), ['workspace.discover', 'workspace.reference'])
  })
}

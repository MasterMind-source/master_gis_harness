/** Exercise the built plugin through the Loader, native executor and real CPU namespace. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { matchesReceiptV2 } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { boot } from '@deepseek-ai/dsh-app-boot'
import { trainerConfig } from '../lib/trainer.js'

const pkg = resolve(import.meta.dirname, '..')
const sha = data => createHash('sha256').update(data).digest('hex')
const read = path => JSON.parse(readFileSync(path, 'utf8'))

test('the trainer interface requires monitoring, hard RAM and test-volume exclusion', () => {
  const trainer = {
    status: 'APPROVED_TRAINER_SOFT_BUDGET', trainerSha256: '0'.repeat(64), allocatorFraction: 0.6,
    nvmlLimitBytes: 2 ** 30, nvmlPollMs: 100, cgroupRamBytes: 2 ** 30, swapBytes: 0,
    mountTestVolume: false, onOvershootOrOom: 'KILL_TREE_IMMEDIATELY',
    onMonitorLoss: 'QUARANTINE_DEVICE', releaseAfter: 'NVML_CONTEXT_ZERO',
  }
  assert.deepEqual(trainerConfig.parse(trainer), trainer)
  for (const patch of [{ swapBytes: 1 }, { mountTestVolume: true }, { script: 'print(1)' }, { allocatorFraction: 2 }]) {
    assert.equal(trainerConfig.safeParse({ ...trainer, ...patch }).success, false)
  }
})

test('a live Session needs a fresh independent review before every CPU run', async t => {
  const work = mkdtempSync(join(pkg, '.lab-test-'))
  let ctx
  t.after(async () => {
    try { await ctx?.fiber.dispose() } finally { rmSync(work, { recursive: true, force: true }) }
  })
  const workspace = join(work, 'project')
  const runs = join(workspace, 'runs')
  mkdirSync(runs, { recursive: true })
  mkdirSync(join(workspace, 'assets'))
  writeFileSync(join(workspace, 'assets/test.csv'), 'x,y\n1,2\n')
  writeFileSync(join(workspace, 'private'), 'inaccessible')
  symlinkSync('../private', join(workspace, 'assets/link.csv'))
  const profile = join(work, 'cordis.test.yml')
  const plugin = read(join(pkg, 'package.json'))
  assert.equal(plugin.requiresExplicitFreeCodeApproval, true)
  const settings = { workspaceRoot: workspace, depsRoot: process.env.GEOAI_TEST_DEPS,
    inputBytes: 1024 ** 2, outputBytes: 1024 ** 2, stdoutBytes: 65536, memoryBytes: 2 ** 31, timeoutMs: 15000 }
  writeFileSync(profile, JSON.stringify([
    ...['session', 'session-projection', 'system-prompt', 'tools', 'tool-executor-native'].map(id =>
      ({ id, name: '@deepseek-ai/dsh-' + id })),
    { id: 'policy', name: '@deepseek-ai/dsh-sandbox-policy', config: { mode: 'workspace-write', workspaceRoot: workspace } },
    { id: 'lab', name: plugin.name, required: true, config: settings },
  ]))
  ctx = await boot('geoai-test', profile, undefined, undefined, pathToFileURL(pkg + '/').href)
  assert.deepEqual(ctx.tools.schemas().map(s => s.name), ['geoai.run_python'])
  function agent(id) {
    const session = ctx.sessions.create(id, { meta: { cwd: workspace } })
    return { ctx, session, id: session.id }
  }
  const owner = agent('review-session')
  const other = agent('other-session')
  const reviewer = ctx.get('gisGeoaiReview')
  let sequence = 0
  async function call(args, who = owner) {
    const { results } = await ctx.tools.execute({ agent: who, signal: new AbortController().signal,
      calls: [{ id: 'call-' + ++sequence, name: 'geoai.run_python', type: 'tool-call', arguments: JSON.stringify(args) }] })
    return results[0].result
  }
  const refusals = []
  async function deny(label, args, pattern, who) {
    const result = await call(args, who)
    assert.equal(result.isError, true, label)
    assert.match(JSON.stringify(result.content), pattern, label + ' ' + JSON.stringify(result.content))
    refusals.push(label)
  }
  const request = {
    expId: 'trial', inputs: [{ path: 'assets/test.csv', sha256: sha('x,y\n1,2\n') }],
    script: `import errno, json, socket
from pathlib import Path
from gis_geoai_kit.tiling import window
from gis_geoai_kit.projection import Affine
assert window(Affine(0,1,0,0,0,-1),1,1,2,2).offset == (1,1)
assert Path('/input/assets/test.csv').read_text() == "x,y\\n1,2\\n"
assert not Path(${JSON.stringify(join(workspace, 'private'))}).exists()
import os
assert os.environ["CUDA_VISIBLE_DEVICES"] == ""
assert not list(Path("/dev").glob("nvidia*"))
assert not Path('/dev/dri').exists()
try:
    Path('/input/assets/test.csv').write_text('changed')
except OSError as e:
    assert e.errno in (errno.EROFS, errno.EACCES)
else:
    raise AssertionError('writable input')
interfaces = [name for _,name in socket.if_nameindex()]
assert set(interfaces) <= {'lo'}
with socket.socket() as sock:
    sock.settimeout(1)
    status = sock.connect_ex(('192.0.2.1', 443))
    assert status in (errno.ENETUNREACH, errno.EPERM, errno.EACCES)
Path('/output/eval-isolation.json').write_text(json.dumps(dict(interfaces=interfaces, connect_errno=status)))
Path('/output/metrics.jsonl').write_text('{"step":1,"name":"tiles","value":1}\\n')
`,
  }
  function issue(req = request) {
    return { ...req, device: 'cpu', ...reviewer.approveOnce(owner.session, req) }
  }
  await deny('missing approval', { ...request, device: 'cpu' }, /approval|nonce/i)
  await deny('forged credential', { ...request, device: 'cpu', approval: '0'.repeat(64), nonce: '0'.repeat(32) }, /APPROVAL_REQUIRED/)
  const superseded = issue()
  const ticket = issue()
  await deny('superseded review', superseded, /APPROVAL_REQUIRED/)
  await deny('missing credential', { ...ticket, approval: undefined }, /approval/i)
  await deny('other session', ticket, /APPROVAL_REQUIRED/, other)
  await deny('wrong nonce', { ...ticket, nonce: 'f'.repeat(32) }, /APPROVAL_REQUIRED/)
  await deny('script tampering', { ...ticket, script: 'pass' }, /APPROVAL_REQUIRED/)
  await deny('replay after tampering', ticket, /APPROVAL_REQUIRED/)
  await deny('GPU', { ...issue(), device: 'cuda' }, /BLOCKED_NO_HW_VRAM_ISOLATION/)
  await deny('different destination', { ...issue(), expId: 'other' }, /APPROVAL_REQUIRED/)
  assert.throws(() => issue({ ...request, expId: '../escape' }), /INVALID_REQUEST/)
  await deny('changed input list', { ...issue(), inputs: [] }, /APPROVAL_REQUIRED/)
  const invalid = issue({ ...request, inputs: [{ path: 'assets/link.csv', sha256: sha('inaccessible') }] })
  await deny('symlink input', invalid, /PATH_DENIED/)
  const changed = issue({ ...request, inputs: [{ ...request.inputs[0], sha256: '0'.repeat(64) }] })
  await deny('changed input', changed, /APPROVAL_DIGEST_MISMATCH/)
  const failed = issue({ ...request, script: "open('/outside', 'w')" })
  await deny('outside write', failed, /PROCESS_FAILED/)
  await deny('replay after failure', failed, /APPROVAL_REQUIRED/)
  await deny('bad metrics', issue({ ...request, script: "open('/output/metrics.jsonl','w').write('NaN')" }), /INVALID_METRICS/)
  await deny('linked output', issue({ ...request, script: "import os; os.symlink('/etc/passwd','/output/eval-link')" }), /PATH_DENIED/)
  assert.deepEqual(readdirSync(runs), [])
  const grant = issue()
  const pair = await Promise.all([call(grant), call(grant)])
  const success = pair.filter(r => !r.isError)
  assert.equal(success.length, 1, JSON.stringify(pair.map(r => r.content)))
  assert.match(JSON.stringify(pair.find(r => r.isError).content), /APPROVAL_REQUIRED/)
  await deny('spent credential', grant, /APPROVAL_REQUIRED/)
  await deny('existing destination', issue(), /OUTPUT_EXISTS/)
  const receipt = success[0].value
  assert.equal(receipt.sessionId, owner.id)
  assert.ok(!JSON.stringify(receipt).includes(grant.approval))
  const trial = join(runs, 'trial')
  assert.deepEqual(read(join(trial, 'receipt.json')), receipt)
  assert.deepEqual(readdirSync(trial).sort(), ['checkpoints','config','eval','manifest.json','metrics.jsonl','receipt.json','scripts'])
  const isolation = read(join(trial, 'eval/isolation.json'))
  assert.equal(isolation.connect_errno, 101)
  assert.deepEqual(isolation.interfaces, ['lo'])
  const manifest = read(join(workspace, receipt.output.path))
  assert.equal(sha(readFileSync(join(workspace, receipt.output.path))), receipt.output.sha256)
  const { receiptVersion, verifiedFacts, deliveryCard, readback, ...base } = receipt
  assert.equal(matchesReceiptV2(receipt), true)
  assert.equal(matchesReceiptV2({ ...receipt, readback: { ...readback, fileCount: 99 } }), false)
  assert.equal(matchesReceiptV2({ ...receipt, verifiedFacts: [] }), false)
  assert.equal(matchesReceiptV2({ ...receipt, deliveryCard: 'ok' }), false)
  assert.equal(matchesReceiptV2({ ...receipt, output: { ...receipt.output, path: 'runs/../manifest.json' } }), false)
  assert.equal(receiptVersion, 'gis.receipt.v2')
  assert.equal(deliveryCard, 'experimentFiles=5 files (Hashed experiment files)')
  assert.equal(verifiedFacts[0].readbackHash, sha(JSON.stringify([base, readback])))
  assert.deepEqual(readback, { fileCount: manifest.files.length, scriptMetricRows: manifest.scriptMetricRows })
  assert.equal(receipt.verifiedFacts[0].value, manifest.files.length)
  assert.equal(read(join(trial,'config/request.json')).scriptSha256, sha(request.script))
  for (const item of manifest.files) {
    const bytes = readFileSync(join(workspace, item.path))
    assert.equal(item.sha256, sha(bytes))
    assert.equal(item.sizeBytes, bytes.length)
  }
  assert.equal(readFileSync(join(workspace,'private'),'utf8'), 'inaccessible')
  assert.deepEqual(readdirSync(workspace).sort(), ['assets','private','runs'])
  assert.deepEqual(readdirSync(runs), ['trial'])
  const minimal = await call(issue({ expId: 'plain', script: 'print(42)', inputs: [] }))
  assert.equal(minimal.isError, false, JSON.stringify(minimal.content))
  assert.deepEqual(read(join(runs, 'plain/metrics.jsonl')), { step: 0, name: 'completed', value: 1 })
  assert.deepEqual(readdirSync(runs).sort(), ['plain', 'trial'])
  const readonly = agent('readonly-session')
  readonly.session.append('sandbox/mode', { mode: 'read-only' })
  assert.throws(() => reviewer.approveOnce(readonly.session, request), /PATH_DENIED/)
  const entry = Array.from(ctx.loader.entries()).find(item => item.options.name === plugin.name)
  await entry.fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(), [])
  assert.throws(() => reviewer.approveOnce(owner.session, request), /PATH_DENIED/)
  t.diagnostic(JSON.stringify({ refusals, concurrentSuccesses: success.length, isolation, receipt, manifest }))
})

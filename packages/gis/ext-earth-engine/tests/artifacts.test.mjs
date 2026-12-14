import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, rename, symlink, writeFile } from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'
import { SessionId } from '@deepseek-ai/dsh-session'
import { cancelImageExport, collectImageExport, planImageExport, reconcileImageExport, submitImageExport } from '@deepseek-ai/dsh-gis-ext-earth-engine'
import { sessionFor, storedEvents } from './recovery-fixture.mjs'

const plugin = '@deepseek-ai/dsh-gis-ext-earth-engine'
const tool = 'gis_ext_earth_engine.export_image'
const read = async path => JSON.parse(await readFile(path, 'utf8'))
const write = (path, value) => writeFile(path, JSON.stringify(value, null, 2) + '\n')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const evidence = resolve('artifact-evidence')
const workspace = resolve('artifact-workspace')
const manifest = await read('original-manifest.json')
const report = { result: 'FAIL', package: import.meta.resolve(plugin), cases: [], publications: {} }
const generation = '9007199254740993'

function crc32c(bytes) {
  let sum = 0xffffffff
  for (const value of bytes) {
    sum ^= value
    for (let bit = 0; bit < 8; bit++) sum = (sum >>> 1) ^ (sum & 1 ? 0x82f63b78 : 0)
  }
  const encoded = Buffer.alloc(4)
  encoded.writeUInt32BE((sum ^ 0xffffffff) >>> 0)
  return encoded.toString('base64')
}
assert.equal(crc32c(Buffer.from('123456789')), '4waSgw==')

async function synthetic(name) {
  const spec = manifest[name]
  const path = join('original', spec.filename)
  const bytes = await readFile(path)
  assert.equal(sha(bytes), spec.sha256)
  assert.equal((await lstat(path)).mode & 0o222, 0)
  return { bytes, spec }
}

async function provision(ctx, id, source = 'nodata', config = {}) {
  const { spec, bytes } = await synthetic(source)
  const root = config.root ?? join(workspace, id)
  await mkdir(join(root, 'runs'), { recursive: true, mode: 0o700 })
  const session = ctx.sessions.create(SessionId(id), { meta: { cwd: root } })
  await ctx.sessionPersistence.create(session.header)
  const caller = { principal: 'offline-actor', sessionId: session.id, requestId: 'run-' + id,
    now: '2026-12-14T00:00:00.000Z' }
  const output = config.output ?? id
  const [x, dx, , y, , dy] = spec.affine
  const grid = { ref: 'grid', crs: 'EPSG:4326', width: spec.width, height: spec.height, scaleX: dx, scaleY: dy,
    translateX: x, translateY: y, ...config.grid }
  const names = config.bandOrder ?? spec.bandNames
  const scope = { origin: 'https://storage.googleapis.com', bucket: 'offline-private-fixture', prefix: 'private/exports/' + caller.requestId + '/export' }
  const request = { provider_ref: 'offline-ee', template_id: 'image_export_v1', catalog_revision: 'catalog-v2',
    asset_ref: 'synthetic', bands: names, aoi: { crs: 'OGC:CRS84',
      bbox: [grid.translateX, grid.translateY + grid.height * grid.scaleY, grid.translateX + grid.width * grid.scaleX, grid.translateY] },
    grid_ref: 'grid', destination_ref: 'private-fixture', output_dir: 'runs/' + output, approval_ref: 'approval-' + id }
  const validity = config.validity ?? (spec.mode === 'nodata' ? { mode: 'nodata', value: -32768 } : { mode: 'internal-mask' })
  const catalog = { providerRef: 'offline-ee', catalogRevision: 'catalog-v2', projectRef: 'offline-project',
    projectId: 'offline-fixture-project', apiOrigin: 'https://earthengine.googleapis.com', storageOrigin: scope.origin,
    credentialPolicyRevision: 'offline-transport', costPolicyRevision: 'offline-no-charge', maxPixels: 40000, maxWorkingBytes: 500000,
    destinations: [{ ref: 'private-fixture', bucket: scope.bucket, prefix: 'private/exports', region: 'us' }], grids: [grid],
    assets: [{ ref: 'synthetic', remoteName: 'fixtures/synthetic', datasetVersion: 'cc0-v1', metadataSha256: sha(JSON.stringify(spec)),
      gridRefs: ['grid'], allowedAoi: [0, 0, 90, 90],
      bands: spec.bandNames.map((name, index) => ({
        name, sampleBytes: 2, unit: '1', artifact: { dataType: 'Int16', scale: index === 0 ? 0.5 : 1, offset: index === 0 ? -2 : 0, validity },
      })) }] }
  const operation = 'projects/' + catalog.projectId + '/operations/fixture-' + id
  const grant = { ref: request.approval_ref, principal: caller.principal, sessionId: session.id,
    expiresAt: '2026-12-14T00:01:00.000Z', parameterSha256: planImageExport(request, catalog).parameterSha256,
    costPolicyRevision: catalog.costPolicyRevision, credentialPolicyRevision: catalog.credentialPolicyRevision }
  const identity = { bucket: scope.bucket, key: scope.prefix + '.tif', generation }
  const object = { ...identity, size: bytes.length, crc32c: crc32c(bytes) }
  const storageCalls = [], operationCalls = []
  const host = { workspaceRoot: root, session, sessions: ctx.sessions, persistence: ctx.sessionPersistence,
    caller, catalog, signal: config.signal ?? new AbortController().signal, subprocess: ctx.get('subprocess'),
    backend: { sandbox: '/usr/bin/bwrap', python: '/usr/bin/python3', gdalVersion: '3.11.5' },
    limits: { maxObjectBytes: config.maxObjectBytes ?? bytes.length, timeoutMs: config.timeoutMs ?? 10000 },
    transport: {
      async submit(plan) {
        assert.equal(plan.sdkArguments.fileExportOptions.cloudStorageDestination.filenamePrefix, scope.prefix)
        operationCalls.push('submit')
        return { name: operation }
      },
      async get(name) {
        assert.equal(name, operation)
        operationCalls.push('get')
        return { name: operation, done: true, response: {} }
      },
      async cancel(name) {
        assert.equal(name, operation)
        operationCalls.push('cancel')
      },
    },
    storage: {
      async list(input, signal) {
        assert.deepEqual(input, scope)
        storageCalls.push({ list: input })
        return config.list ? config.list(object, signal) : { objects: [object], complete: true }
      },
      async readRange(range, signal) {
        const { offset, length } = range
        assert.deepEqual(range, { ...scope, ...identity, ifGenerationMatch: generation, offset, length })
        assert.ok(length > 0 && length <= 65536 && offset + length <= bytes.length)
        storageCalls.push({ range })
        const reply = { ...identity, offset, bytes: bytes.subarray(offset, offset + length), totalBytes: bytes.length }
        return config.range ? config.range(reply, signal) : reply
      },
    },
  }
  const settle = async () => {
    assert.equal(await submitImageExport(host, request, grant), 'REMOTE_PENDING')
    if (config.remoteCancel) assert.equal(await cancelImageExport(host, request), 'CANCEL_REQUESTED_UNCONFIRMED')
    assert.equal(await reconcileImageExport(host, request), config.remoteCancel ? 'REMOTE_SUCCEEDED_AFTER_CANCEL' : 'REMOTE_SUCCEEDED')
    assert.equal((await storedEvents(ctx, session)).at(-1).data.kind, 'settled')
  }
  const out = join(root, request.output_dir)
  return { host, request, settle, out, runs: join(root, 'runs'), bytes, spec, storageCalls, operationCalls }
}

async function record(row, label, code) {
  report.cases.push({ label, code, storageCalls: row.storageCalls, operationCalls: row.operationCalls,
    remainingStaging: (await readdir(row.runs)).filter(path => path.startsWith('.ee-')) })
  assert.deepEqual(report.cases.at(-1).remainingStaging, [], 'owned staging must be removed')
}

async function published(row, label, result) {
  assert.equal(result.status, 'SUCCEEDED')
  assert.equal(result.remote.object.generation, generation)
  assert.equal(result.artifact.sha256, row.spec.sha256)
  assert.equal(result.artifact.size, row.spec.size)
  assert.deepEqual(result.qc.bands.map(band => band.validPixels), row.spec.validPixels)
  assert.equal(result.validation.scientific, 'UNVERIFIED')
  assert.deepEqual(await read(join(row.out, 'receipt.json')), result)
  assert.deepEqual(await readFile(join(row.out, 'export.tif')), row.bytes)
  const dst = join(evidence, label)
  await mkdir(dst)
  await write(join(dst, 'receipt.json'), result)
  await writeFile(join(dst, 'export.tif'), await readFile(join(row.out, 'export.tif')), { mode: 0o444 })
  report.publications[label] = { fixture: row.spec.filename, sha256: row.spec.sha256,
    rangeLengths: row.storageCalls.flatMap(call => call.range ? [call.range.length] : []) }
}

test('packed Earth Engine recovery and publication through native DSH', async t => {
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo'])
  await mkdir(evidence)
  await mkdir(workspace, { mode: 0o700 })
  const profile = resolve('cordis.artifact.yml')
  await write(profile, [
    { id: 'session', name: '@deepseek-ai/dsh-session', required: true },
    { id: 'persistence', name: '@deepseek-ai/dsh-session-persistence-jsonl', config: { root: resolve('artifact-native-jsonl'), compression: 'none' }, required: true },
    { id: 'projection', name: '@deepseek-ai/dsh-session-projection' },
    { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt' },
    { id: 'tools', name: '@deepseek-ai/dsh-tools' },
    { id: 'executor', name: '@deepseek-ai/dsh-tool-executor-native' },
    { id: 'subprocess', name: '@deepseek-ai/dsh-subprocess-local' },
    { id: 'earthengine', name: plugin, disabled: true },
  ])
  const bootProfile = () => boot('earth-engine-artifact-offline', profile, undefined, undefined, pathToFileURL(process.cwd() + '/').href)
  let ctx = await bootProfile()
  t.after(async () => {
    await ctx.fiber.dispose()
    await write(join(evidence, 'artifact-result.json'), report)
  })
  assert.deepEqual([...ctx.loader.entries()].filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
    .map(entry => entry.options.name), [plugin])
  assert.equal(ctx.tools.get(tool), undefined)
  assert.deepEqual(ctx.tools.schemas(), [])
  const probe = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: 'offline-disabled', name: tool, arguments: '{}' }],
    signal: new AbortController().signal })
  assert.equal(probe.results[0].result.isError, true)
  report.host = { profile: 'cordis.artifact.yml', gisBundles: [plugin], toolSchemas: [], disabledToolRejected: true, services: [] }

  for (const source of ['nodata', 'internal-mask']) {
    const row = await provision(ctx, 'publish-' + source, source)
    await row.settle()
    const result = await collectImageExport(row.host, row.request)
    await published(row, source, result)
    const events = await storedEvents(ctx, row.host.session)
    assert.deepEqual(events.map(event => event.data.kind), ['intent', 'operation', 'settled', 'artifact-selected', 'artifact-prepared', 'artifact-published'])
    const receiptDigest = sha(await readFile(join(row.out, 'receipt.json')))
    assert.equal(events.at(-1).data.receiptSha256, receiptDigest)
    assert.equal(events.at(-2).data.receiptSha256, receiptDigest)
    const legacy = await import('./legacy-package/lib/index.js')
    assert.equal(await legacy.reconcileImageExport(row.host, row.request), 'RECOVERY_REQUIRED')
    const before = row.storageCalls.length
    await assert.rejects(collectImageExport(row.host, row.request), { code: 'OUTPUT_EXISTS' })
    assert.equal(row.storageCalls.length, before)
    assert.deepEqual(await read(join(row.out, 'receipt.json')), result)
    assert.deepEqual(row.operationCalls, ['submit', 'get'])
    await record(row, source, 'SUCCEEDED')
    await record(row, 'previous-reader-' + source, 'RECOVERY_REQUIRED')
  }

  const refused = [
    ['absent-object', 'OUTPUT_INCOMPLETE', { list: () => ({ complete: true, objects: [] }) }],
    ['incomplete-list', 'OUTPUT_INCOMPLETE', { list: object => ({ complete: false, objects: [object] }) }],
    ['multiple-objects', 'OUTPUT_INCOMPLETE', { list: object => ({ complete: true, objects: [object, object] }) }],
    ['wrong-bucket', 'OUTPUT_INCOMPLETE', { list: object => ({ complete: true, objects: [{ ...object, bucket: 'another-bucket' }] }) }],
    ['wrong-object', 'OUTPUT_INCOMPLETE', { list: object => ({ complete: true, objects: [{ ...object, key: object.key + '.other' }] }) }],
    ['bad-generation', 'OUTPUT_INCOMPLETE', { list: object => ({ complete: true, objects: [{ ...object, generation: Number(generation) }] }) }],
    ['changed-generation', 'OUTPUT_INCOMPLETE', { range: reply => ({ ...reply, generation: '9007199254740994' }) }],
    ['precondition-failed', 'OUTPUT_INCOMPLETE', { range: () => { throw Error('simulated precondition failure') } }],
    ['wrong-range', 'OUTPUT_INCOMPLETE', { range: reply => ({ ...reply, offset: reply.offset + 1 }) }],
    ['changed-range-total', 'OUTPUT_INCOMPLETE', { range: reply => ({ ...reply, totalBytes: reply.totalBytes + 1 }) }],
    ['truncated-second-range', 'OUTPUT_INCOMPLETE', { range: reply => reply.offset === 0 ? reply : { ...reply, bytes: reply.bytes.subarray(1) } }],
    ['wrong-checksum', 'OUTPUT_INCOMPLETE', { list: object => ({ complete: true, objects: [{ ...object, crc32c: 'AAAAAA==' }] }) }],
    ['oversize-metadata', 'OUTPUT_LIMIT', { maxObjectBytes: manifest.nodata.size - 1 }],
    ['oversize-chunk', 'OUTPUT_LIMIT', { range: reply => ({ ...reply, bytes: Buffer.concat([reply.bytes, Buffer.alloc(1)]) }) }],
    ['wrong-crs', 'QC_FAILED', { source: 'wrong-crs' }],
    ['wrong-affine', 'QC_FAILED', { grid: { translateX: 9.875 } }],
    ['wrong-dimensions', 'QC_FAILED', { grid: { width: 255 } }],
    ['wrong-band-order', 'QC_FAILED', { bandOrder: ['quality', 'signal'] }],
    ['wrong-nodata', 'QC_FAILED', { validity: { mode: 'nodata', value: -32767 } }],
    ['wrong-mask', 'QC_FAILED', { source: 'internal-mask', validity: { mode: 'nodata', value: -32768 } }],
  ]
  for (const [id, code, config] of refused) {
    const row = await provision(ctx, id, config.source, config)
    await row.settle()
    await assert.rejects(collectImageExport(row.host, row.request), { code }, id)
    await assert.rejects(lstat(row.out), { code: 'ENOENT' })
    if (id === 'oversize-metadata') assert.equal(row.storageCalls.length, 1)
    assert.deepEqual(row.operationCalls, ['submit', 'get'])
    await record(row, id, code)
  }

  const pending = await provision(ctx, 'unsettled', 'internal-mask')
  await assert.rejects(collectImageExport(pending.host, pending.request), { code: 'AUTHORIZATION_DENIED' })
  const cancelled = await provision(ctx, 'remote-cancel', 'internal-mask', { remoteCancel: true })
  await cancelled.settle()
  assert.equal(await collectImageExport(cancelled.host, cancelled.request), 'REMOTE_NOT_COLLECTIBLE')
  assert.equal(cancelled.storageCalls.length, 0)
  await record(cancelled, 'remote-success-after-cancel', 'REMOTE_NOT_COLLECTIBLE')

  let retryAfterRestart
  for (const kind of ['cancel', 'timeout']) {
    const ctrl = new AbortController()
    let signalSeen, release, entered
    const blocked = new Promise(resolve => { entered = resolve })
    const row = await provision(ctx, 'local-' + kind, 'nodata', { signal: ctrl.signal, timeoutMs: kind === 'timeout' ? 120 : 10000,
      range(reply, signal) {
        if (reply.offset === 0) return reply
        signalSeen = signal
        return new Promise(resolve => { release = () => resolve(reply); entered() })
      },
    })
    await row.settle()
    const collect = collectImageExport(row.host, row.request)
    const code = kind === 'cancel' ? 'CANCELLED' : 'TIMEOUT'
    const rejection = assert.rejects(collect, { code })
    await blocked
    if (kind === 'cancel') {
      assert.equal(await collectImageExport(row.host, row.request), 'IN_PROGRESS')
      ctrl.abort()
    }
    await rejection
    assert.ok(signalSeen.aborted)
    release()
    await delay(10)
    await assert.rejects(lstat(row.out), { code: 'ENOENT' })
    await record(row, kind, code)
    if (kind === 'timeout') retryAfterRestart = row
  }

  const qcCancel = new AbortController()
  const qcRow = await provision(ctx, 'cancel-native-qc', 'internal-mask', { signal: qcCancel.signal })
  await qcRow.settle()
  let qcProcess
  const duringQc = { ...qcRow.host, subprocess: { spawn(spec) {
    assert.equal(spec.argv.at(-1), 'qc')
    qcProcess = qcRow.host.subprocess.spawn(spec)
    qcCancel.abort()
    return qcProcess
  } } }
  await assert.rejects(collectImageExport(duringQc, qcRow.request), { code: 'CANCELLED' })
  assert.equal(await qcProcess.waitForExit(), true)
  await assert.rejects(lstat(qcRow.out), { code: 'ENOENT' })
  await record(qcRow, 'cancel-native-qc', 'CANCELLED')

  const uncertain = await provision(ctx, 'unconfirmed-worker-exit', 'internal-mask')
  await uncertain.settle()
  let terminated = false
  const stalled = { ...uncertain.host, subprocess: { spawn(spec) {
    assert.equal(spec.argv.at(-1), 'qc')
    return {
      done: new Promise(() => {}),
      async waitForExit() { return false },
      terminate() { terminated = true },
    }
  } } }
  const resultWithDeadline = Promise.race([
    collectImageExport(stalled, uncertain.request),
    delay(1500).then(() => assert.fail('unconfirmed process exit stalled artifact collection')),
  ])
  await assert.rejects(resultWithDeadline, { code: 'RECOVERY_REQUIRED' })
  assert.ok(terminated)
  assert.equal((await readdir(uncertain.runs)).filter(path => path.startsWith('.ee-')).length, 1)
  await assert.rejects(lstat(uncertain.out), { code: 'ENOENT' })
  report.cases.push({ label: 'unconfirmed-worker-exit', code: 'RECOVERY_REQUIRED',
    terminated, stagingRetained: true, operationCalls: uncertain.operationCalls })

  const stuckSignal = new AbortController()
  const stuck = await provision(ctx, 'stalled-worker-after-cancel', 'internal-mask', { signal: stuckSignal.signal })
  await stuck.settle()
  let exitWait
  let stopRequested = false
  const stalledAfterAbort = { ...stuck.host, subprocess: { spawn(spec) {
    assert.equal(spec.argv.at(-1), 'qc')
    stuckSignal.abort()
    return {
      done: new Promise(() => {}),
      waitForExit(signal) {
        exitWait = signal
        return new Promise(() => {})
      },
      terminate() { stopRequested = true },
    }
  } } }
  await assert.rejects(Promise.race([
    collectImageExport(stalledAfterAbort, stuck.request),
    delay(4000).then(() => assert.fail('caller cancellation did not bound the exit wait')),
  ]), { code: 'RECOVERY_REQUIRED' })
  assert.ok(stopRequested && exitWait.aborted)
  await assert.rejects(lstat(stuck.out), { code: 'ENOENT' })
  report.cases.push({ label: 'stalled-worker-after-cancel', code: 'RECOVERY_REQUIRED',
    terminated: stopRequested, exitWaitAborted: exitWait.aborted, operationCalls: stuck.operationCalls })

  const sym = await provision(ctx, 'linked-output', 'internal-mask')
  await sym.settle()
  const protectedDir = join(workspace, 'owned-existing')
  await mkdir(protectedDir)
  await writeFile(join(protectedDir, 'sentinel'), 'existing-data')
  await symlink(protectedDir, sym.out)
  await assert.rejects(collectImageExport(sym.host, sym.request), { code: 'OUTPUT_EXISTS' })
  assert.equal(await readFile(join(protectedDir, 'sentinel'), 'utf8'), 'existing-data')
  assert.equal(sym.storageCalls.length, 0)
  await record(sym, 'linked-output', 'OUTPUT_EXISTS')

  const parent = await provision(ctx, 'changed-parent', 'internal-mask', {
    async range(reply) {
      await rename(parent.runs, parent.runs + '-moved')
      await mkdir(parent.runs)
      return reply
    },
  })
  await parent.settle()
  await assert.rejects(collectImageExport(parent.host, parent.request), { code: 'PATH_DENIED' })
  assert.deepEqual(await readdir(parent.runs), [])
  assert.deepEqual(await readdir(parent.runs + '-moved'), [])
  await record(parent, 'changed-parent', 'PATH_DENIED')

  const joint = join(workspace, 'joint')
  let arrivals = 0, bothReady
  const barrier = new Promise(resolve => { bothReady = resolve })
  const config = { root: joint, output: 'exclusive', async range(reply) {
    if (++arrivals === 2) bothReady()
    await barrier
    return reply
  } }
  const competitors = await Promise.all(['race-first', 'race-second'].map(id => provision(ctx, id, 'internal-mask', config)))
  for (const row of competitors) await row.settle()
  const results = await Promise.allSettled(competitors.map(row => collectImageExport(row.host, row.request)))
  const winner = results.findIndex(outcome => outcome.status === 'fulfilled')
  assert.notEqual(winner, -1)
  assert.equal(results[1 - winner].status, 'rejected')
  assert.equal(results[1 - winner].reason.code, 'OUTPUT_EXISTS')
  assert.equal(basename(competitors[winner].out), 'exclusive')
  await published(competitors[winner], 'exclusive', results[winner].value)
  await record(competitors[1 - winner], 'exclusive-race-loser', 'OUTPUT_EXISTS')
  assert.deepEqual(await readdir(competitors[winner].runs), ['exclusive'])

  const oldDelivery = await import('./prior-delivery-package/lib/index.js')
  const legacyRow = await provision(ctx, 'existing-delivery', 'internal-mask')
  await legacyRow.settle()
  const oldReceipt = await oldDelivery.collectImageExport(legacyRow.host, legacyRow.request)
  await published(legacyRow, 'existing-delivery', oldReceipt)
  assert.deepEqual((await storedEvents(ctx, legacyRow.host.session)).slice(-2).map(event => event.data.kind),
    ['artifact-selected', 'artifact-published'])
  assert.equal(await reconcileImageExport(legacyRow.host, legacyRow.request), 'REMOTE_SUCCEEDED')
  await assert.rejects(collectImageExport(legacyRow.host, legacyRow.request), { code: 'OUTPUT_EXISTS' })
  await record(legacyRow, 'read-preexisting-publication-journal', 'OUTPUT_EXISTS')

  const lostReply = await provision(ctx, 'lost-publication-reply', 'internal-mask')
  await lostReply.settle()
  const withoutReply = { ...lostReply.host, subprocess: { spawn(spec) {
    const handle = lostReply.host.subprocess.spawn(spec)
    if (spec.argv.at(-1) !== 'publish') return handle
    return {
      collected: handle.collected,
      done: handle.done.then((outcome) => {
        assert.equal(outcome.exitCode, 0)
        return { exitCode: 1, signal: null }
      }),
      waitForExit: signal => handle.waitForExit(signal),
      terminate: () => handle.terminate(),
    }
  } } }
  await assert.rejects(collectImageExport(withoutReply, lostReply.request), { code: 'RECOVERY_REQUIRED' })
  const committedReceipt = await readFile(join(lostReply.out, 'receipt.json'))
  const beforeRestart = (await storedEvents(ctx, lostReply.host.session)).at(-1).data
  assert.equal(beforeRestart.kind, 'artifact-prepared')
  assert.equal(beforeRestart.receiptSha256, sha(committedReceipt))
  assert.equal(await oldDelivery.reconcileImageExport(lostReply.host, lostReply.request), 'RECOVERY_REQUIRED')
  await record(lostReply, 'publication-reply-lost-after-rename', 'RECOVERY_REQUIRED')

  await ctx.fiber.dispose()
  ctx = await bootProfile()
  const row = retryAfterRestart
  const { session } = await sessionFor(ctx, row.host.session.id, true)
  const resumed = { ...row.host, session, sessions: ctx.sessions, persistence: ctx.sessionPersistence,
    subprocess: ctx.get('subprocess'), limits: { ...row.host.limits, timeoutMs: 10000 } }
  assert.equal((await storedEvents(ctx, session)).at(-1).data.kind, 'artifact-selected')
  await assert.rejects(collectImageExport({ ...resumed, storage: {
    ...resumed.storage,
    list: async (scope, signal) => {
      const metadata = await resumed.storage.list(scope, signal)
      return { ...metadata, objects: [{ ...metadata.objects[0], generation: '9007199254740994' }] }
    },
    readRange: async () => { assert.fail('object with changed generation must not be read') },
  } }, row.request), { code: 'OUTPUT_INCOMPLETE' })
  await record(row, 'new-generation-after-restart', 'OUTPUT_INCOMPLETE')
  const retry = { ...resumed, storage: { ...resumed.storage, readRange: async range => {
    row.storageCalls.push({ range })
    return { bucket: range.bucket, key: range.key, generation, offset: range.offset,
      totalBytes: row.bytes.length, bytes: row.bytes.subarray(range.offset, range.offset + range.length) }
  } } }
  const result = await collectImageExport(retry, row.request)
  await published(row, 'resumed', result)
  assert.deepEqual(row.operationCalls, ['submit', 'get'])
  assert.equal((await storedEvents(ctx, session)).at(-1).data.kind, 'artifact-published')
  await record(row, 'retry-local-timeout-after-restart-without-resubmit', 'SUCCEEDED')

  const restoredPublication = await sessionFor(ctx, lostReply.host.session.id, true)
  const denyDispatch = async () => { assert.fail('local read-back must not dispatch remote work') }
  const recoveredHost = { ...lostReply.host, session: restoredPublication.session, sessions: ctx.sessions,
    persistence: ctx.sessionPersistence, storage: { list: denyDispatch, readRange: denyDispatch },
    transport: { submit: denyDispatch, get: denyDispatch, cancel: denyDispatch },
    subprocess: { spawn() { assert.fail('local recovery must not publish again') } },
  }
  const damaged = Buffer.from(lostReply.bytes)
  damaged[damaged.length - 1] ^= 1
  await writeFile(join(lostReply.out, 'export.tif'), damaged)
  await assert.rejects(collectImageExport(recoveredHost, lostReply.request), { code: 'RECOVERY_REQUIRED' })
  assert.equal((await storedEvents(ctx, restoredPublication.session)).at(-1).data.kind, 'artifact-prepared')
  await record(lostReply, 'refuse-damaged-published-artifact', 'RECOVERY_REQUIRED')
  await writeFile(join(lostReply.out, 'export.tif'), lostReply.bytes)
  const recoveredReceipt = await collectImageExport(recoveredHost, lostReply.request)
  assert.deepEqual(await readFile(join(lostReply.out, 'receipt.json')), committedReceipt)
  assert.equal((await storedEvents(ctx, restoredPublication.session)).at(-1).data.receiptSha256, sha(committedReceipt))
  await published(lostReply, 'recovered-publication', recoveredReceipt)
  await record(lostReply, 'recover-publication-after-native-restart', 'SUCCEEDED')
  report.result = 'PASS'
})

/** Replay exact packaged code against native DSH storage in a keyless network namespace. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { SessionId } from '@deepseek-ai/dsh-session'
import { cancelImageExport, reconcileImageExport, submitImageExport } from '@deepseek-ai/dsh-gis-ext-earth-engine'
import { bootRecovery, catalog, eventType, inputs, request, sessionFor, storedEvents } from './recovery-fixture.mjs'

test('durable recovery and cancellation in a real DSH session', async t => {
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo'])
  const root = mkdtempSync(resolve('recovery-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const child = spawnSync(process.execPath, [...process.execArgv, 'recovery-crash.mjs', root], {
    encoding: 'utf8', timeout: 45_000,
  })
  assert.equal(child.signal, 'SIGKILL', child.stderr)
  assert.ifError(child.error)
  const ctx = await bootRecovery(root)
  const report = { processRestart: true, cases: [] }
  try {
    for (const [id, kinds] of [
      ['lost', ['intent']], ['linked', ['intent', 'operation']],
      ['pending-cancel', ['intent', 'operation', 'cancel']],
    ]) {
      const { session } = await sessionFor(ctx, id, true)
      const events = await storedEvents(ctx, session)
      assert.deepEqual(events.map(event => event.data.kind), kinds)
      assert.deepEqual(session.surface.nodes, [])
      const encoded = JSON.stringify(events)
      for (const privateValue of [catalog.projectId, catalog.destinations[0].bucket, request.approval_ref,
        catalog.assets[0].remoteName, 'https://', 'bbox']) {
        assert.ok(!encoded.includes(privateValue))
      }
      const { host, calls, grant, grantFor } = inputs(ctx, session)
      const status = await submitImageExport(host, request, grant)
      if (id === 'lost') {
        assert.equal(status, 'SUBMISSION_UNKNOWN')
        assert.equal(await reconcileImageExport(host, request), 'RECOVERY_REQUIRED')
        const alternate = { ...host, caller: { ...host.caller, requestId: 'alternate-id' } }
        const fresh = { ...request, approval_ref: 'fresh-fixture-grant' }
        assert.equal(await submitImageExport(alternate, fresh, grantFor(fresh, alternate.caller)), 'RECOVERY_REQUIRED')
        assert.deepEqual(calls, [])
      } else {
        assert.equal(status, id === 'linked' ? 'REMOTE_PENDING' : 'CANCEL_REQUESTED_UNCONFIRMED')
        if (id === 'pending-cancel') {
          assert.equal(await cancelImageExport(host, request), 'CANCEL_REQUESTED_UNCONFIRMED')
        }
        assert.equal(await reconcileImageExport(host, request), 'REMOTE_CANCELLED')
        assert.equal(await reconcileImageExport(host, request), 'REMOTE_CANCELLED')
        assert.deepEqual(calls, ['get'])
      }
      report.cases.push({ id, kinds, status, calls })
    }

    const { session } = await sessionFor(ctx, 'in-progress')
    const controller = new AbortController()
    const dispatched = Promise.withResolvers()
    const response = Promise.withResolvers()
    const inProgress = inputs(ctx, session, { submit(plan, signal) {
      dispatched.resolve(plan.sdkArguments.requestId)
      signal.addEventListener('abort', () => response.reject(Error('response lost on abort')), { once: true })
      return response.promise
    } })
    inProgress.host.signal = controller.signal
    const first = submitImageExport(inProgress.host, request, inProgress.grant)
    const requestId = await Promise.race([dispatched.promise, first.then(status => assert.fail(status))])
    assert.equal(requestId, 'req-in-progress')
    assert.equal(await submitImageExport(inProgress.host, request, inProgress.grant), 'IN_PROGRESS')
    controller.abort()
    assert.equal(await first, 'SUBMISSION_UNKNOWN')
    assert.equal(await reconcileImageExport(inProgress.host, request), 'RECOVERY_REQUIRED')
    assert.deepEqual(inProgress.calls, ['submit'])
    report.cases.push({ id: 'cancel-during-submission-then-unknown', calls: inProgress.calls })

    const { session: changedSession } = await sessionFor(ctx, 'scope-check')
    const scope = inputs(ctx, changedSession, { get: name => ({ name, done: true, response: {} }) })
    assert.equal(await submitImageExport(scope.host, request, scope.grant), 'REMOTE_PENDING')
    await assert.rejects(reconcileImageExport({ ...scope.host, caller: { ...scope.host.caller, principal: 'other' } },
      request), { code: 'AUTHORIZATION_DENIED' })
    await assert.rejects(reconcileImageExport({ ...scope.host, catalog: { ...scope.host.catalog,
      credentialPolicyRevision: 'changed' } }, request), { code: 'AUTHORIZATION_DENIED' })
    const fork = ctx.sessions.fork(changedSession, undefined, SessionId('fork-child'))
    const forkWriter = await ctx.sessionPersistence.create(fork.header, { inheritedEventCount: fork.inheritedEventCount })
    await forkWriter.append(fork.snapshotEvents())
    const forkCase = inputs(ctx, fork)
    forkCase.host.caller.requestId = scope.host.caller.requestId
    await assert.rejects(reconcileImageExport(forkCase.host, request), { code: 'AUTHORIZATION_DENIED' })
    assert.deepEqual(forkCase.calls, [])
    assert.equal(await cancelImageExport(scope.host, request), 'CANCEL_REQUESTED_UNCONFIRMED')
    assert.equal(await reconcileImageExport(scope.host, request), 'REMOTE_SUCCEEDED_AFTER_CANCEL')
    assert.deepEqual(scope.calls, ['submit', 'cancel', 'get'])
    report.cases.push({ id: 'principal-policy-fork-and-cancel-race', calls: scope.calls })

    const { session: failure, writer: failureWriter } = await sessionFor(ctx, 'no-checkpoint')
    const failed = inputs(ctx, failure)
    await failureWriter.close()
    assert.equal(await submitImageExport(failed.host, request, failed.grant), 'RECOVERY_REQUIRED')
    assert.deepEqual(failed.calls, [])
    const { session: flushFailure } = await sessionFor(ctx, 'flush-failed')
    const requiredFlush = inputs(ctx, flushFailure)
    const stop = ctx.on('session/flush', current => {
      if (current === flushFailure) throw Error('injected native flush failure')
    })
    try {
      assert.equal(await submitImageExport(requiredFlush.host, request, requiredFlush.grant), 'RECOVERY_REQUIRED')
      assert.deepEqual(requiredFlush.calls, [])
    } finally { await stop() }
    report.cases.push({ id: 'storage-unavailable-and-flush-failed', calls: [] })

    const { session: uncertainSession } = await sessionFor(ctx, 'uncommitted-operation')
    const stopAfterLink = ctx.on('session/flush', current => {
      if (current === uncertainSession && current.eventAt(current.seq - 1)?.data.kind === 'operation') {
        throw Error('injected operation checkpoint failure')
      }
    })
    const uncertain = inputs(ctx, uncertainSession)
    try {
      assert.equal(await submitImageExport(uncertain.host, request, uncertain.grant), 'SUBMISSION_UNKNOWN')
      assert.equal(await reconcileImageExport(uncertain.host, request), 'RECOVERY_REQUIRED')
      assert.deepEqual(uncertain.calls, ['submit'])
    } finally { await stopAfterLink() }
    assert.equal(await reconcileImageExport(uncertain.host, request), 'REMOTE_CANCELLED')
    report.cases.push({ id: 'ambiguous-operation-checkpoint', calls: uncertain.calls })

    const { session: boundary } = await sessionFor(ctx, 'foreign-operation')
    const foreign = inputs(ctx, boundary, { submit: () => ({ name: 'projects/another/operations/wrong' }) })
    assert.equal(await submitImageExport(foreign.host, request, foreign.grant), 'SUBMISSION_UNKNOWN')
    assert.equal(await cancelImageExport(foreign.host, request), 'RECOVERY_REQUIRED')
    assert.deepEqual(foreign.calls, ['submit'])
    report.cases.push({ id: 'foreign-operation', calls: foreign.calls })

    const { session: malformed } = await sessionFor(ctx, 'malformed')
    const malformedCase = inputs(ctx, malformed)
    malformed.append(eventType, { version: 7, kind: 'intent' })
    assert.equal(await submitImageExport(malformedCase.host, request, malformedCase.grant), 'RECOVERY_REQUIRED')
    assert.deepEqual(malformedCase.calls, [])
    report.cases.push({ id: 'version-rejected', calls: [] })
  } finally {
    await ctx.fiber.dispose()
  }
  cpSync(root, resolve('recovery-native-jsonl'), { recursive: true, filter: path => !path.endsWith('/session.lock') })
  writeFileSync('recovery-result.json', JSON.stringify({ status: 'PASS', ...report }, null, 2) + '\n')
})

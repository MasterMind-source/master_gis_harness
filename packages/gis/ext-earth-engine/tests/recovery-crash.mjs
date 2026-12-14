/** Stop a dedicated test host without invoking its shutdown hooks. */
import assert from 'node:assert/strict'
import { cancelImageExport, submitImageExport } from '@deepseek-ai/dsh-gis-ext-earth-engine'
import { bootRecovery, inputs, request, sessionFor } from './recovery-fixture.mjs'

const ctx = await bootRecovery(process.argv[2])
const lost = await sessionFor(ctx, 'lost')
const linked = await sessionFor(ctx, 'linked')
const pendingCancel = await sessionFor(ctx, 'pending-cancel')
const linkedCase = inputs(ctx, linked.session)
const cancelCase = inputs(ctx, pendingCancel.session, { cancel() { throw Error('response dropped') } })
assert.equal(await submitImageExport(linkedCase.host, request, linkedCase.grant), 'REMOTE_PENDING')
assert.equal(await submitImageExport(cancelCase.host, request, cancelCase.grant), 'REMOTE_PENDING')
assert.equal(await cancelImageExport(cancelCase.host, request), 'CANCEL_REQUESTED_UNCONFIRMED')
const lostCase = inputs(ctx, lost.session, { submit() { process.kill(process.pid, 'SIGKILL') } })
await submitImageExport(lostCase.host, request, lostCase.grant)
assert.fail('expected to terminate during submit')

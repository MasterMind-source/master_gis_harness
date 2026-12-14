import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { planImageExport } from '@deepseek-ai/dsh-gis-ext-earth-engine'

export const { catalog, request, intent } = JSON.parse(readFileSync('fixture.json', 'utf8'))
export const eventType = 'gis-ext-earth-engine/operation'
const projection = { id: 'projection', name: '@deepseek-ai/dsh-session-projection' }
const persistence = { id: 'persistence', name: '@deepseek-ai/dsh-session-persistence-jsonl', required: true }

export async function bootRecovery(root) {
  const profile = resolve('cordis.recovery.yml')
  writeFileSync(profile, JSON.stringify([
    { id: 'session', name: '@deepseek-ai/dsh-session', required: true },
    { ...persistence, config: { root, compression: 'none' } },
    projection,
    { id: 'earthengine', name: '@deepseek-ai/dsh-gis-ext-earth-engine', disabled: true },
  ]))
  return boot('earth-engine-recovery', profile, undefined, undefined, pathToFileURL(process.cwd() + '/').href)
}

export async function sessionFor(ctx, id, restore = false) {
  const sessionId = SessionId(id)
  if (restore) {
    const writer = await ctx.sessionPersistence.open(sessionId, 'write')
    const seed = await writer.read()
    const session = ctx.sessions.prepare(sessionId, { seed: seed.events, meta: writer.header,
      inheritedEventCount: writer.inheritedEventCount, eventState: seed.eventState })
    // Persist the restore marker before entering the live store, as the DSH agent factory does.
    const marker = session.eventAt(SessionSeq(seed.events.length))
    if (marker) await writer.append([marker])
    ctx.effect(function* () {
      yield ctx.sessions.enter(session)
      ctx.sessions.announce(session)
    }, 'enter restored fixture Session')
    return { session, writer }
  }
  const session = ctx.sessions.create(sessionId)
  const writer = await ctx.sessionPersistence.create(session.header)
  return { session, writer }
}

export function inputs(ctx, session, handlers = {}) {
  const caller = { ...intent, sessionId: session.id, requestId: 'req-' + session.id }
  const grantFor = (overrides = request, actor = caller) => ({
    ref: overrides.approval_ref, principal: actor.principal, sessionId: actor.sessionId,
    expiresAt: '2026-12-14T00:01:00.000Z', parameterSha256: planImageExport(overrides, catalog).parameterSha256,
    costPolicyRevision: catalog.costPolicyRevision, credentialPolicyRevision: catalog.credentialPolicyRevision,
  })
  const calls = []
  const operationId = 'fixture-' + session.id
  const operationName = 'projects/' + catalog.projectId + '/operations/' + operationId
  const host = { caller, catalog, session, sessions: ctx.sessions, persistence: ctx.sessionPersistence,
    signal: new AbortController().signal,
    transport: {
      async submit(plan, signal) {
        calls.push('submit')
        assert.equal(plan.sdkArguments.requestId, caller.requestId)
        // Independent read from the real backend inside the transport callback.
        const events = await storedEvents(ctx, session)
        assert.equal(events.at(-1)?.data.kind, 'intent')
        if (handlers.submit) return handlers.submit(plan, signal)
        return { name: operationName }
      },
      async get(name, signal) {
        calls.push('get')
        assert.equal(name, operationName)
        if (handlers.get) return handlers.get(name, signal)
        return { name, done: true, error: { code: 1 } }
      },
      async cancel(name, signal) {
        calls.push('cancel')
        assert.equal(name, operationName)
        const events = await storedEvents(ctx, session)
        assert.equal(events.at(-1)?.data.kind, 'cancel')
        await handlers.cancel?.(name, signal)
      },
    },
  }
  return { host, calls, grant: grantFor(), grantFor }
}

export async function storedEvents(ctx, session) {
  const reader = await ctx.sessionPersistence.open(session.id, 'read')
  try {
    return (await reader.read()).events.filter(event => event.type === eventType)
  } finally {
    await reader.close()
  }
}

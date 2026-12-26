/** Run isolated GIS usability scenarios and retain independently checked result and review evidence. */
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { createReplayAdapter, runWeb, WEB_VIEWPORTS } from './g8-web.mjs'
import { isolateLiveHost, liveOptions } from './live-host.mjs'
import { reopenArtifact } from './readback-reopen.mjs'

/** IDs owned by the four on-disk persona modules. */
export const PERSONA_IDS = Object.freeze(['novice-student', 'research-scientist', 'e2e-pipeline', 'dag-author'])

const schemaVersion = 1
const viewportNames = Object.keys(WEB_VIEWPORTS)
const billingModes = { offline: 'offline-replay', live: 'live-api' }
const actionKinds = ['action', 'retry', 'continuation', 'busy-auto-retry']
const frictionKinds = ['ui-error', 'raw-json-wall', 'missing-hint', 'ambiguous-copy']
const severities = ['minor', 'major', 'blocking']
const approvalOutcomes = ['pending', 'allowed-once', 'rejected', 'cancelled', 'unavailable']
const personaId = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,63}$/u.test(value)
const label = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,95}$/iu.test(value)
const plain = value => value !== null && typeof value === 'object' &&
  [null, Object.prototype].includes(Object.getPrototypeOf(value))
const text = value => typeof value === 'string' && value.trim().length > 0
const count = value => Number.isSafeInteger(value) && value >= 0
const measure = value => Number.isFinite(value) && value >= 0
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)
const code = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{1,95}$/u.test(value)
const safePath = value => text(value) && value.split('/').every(part =>
  part.trim() && part !== '.' && part !== '..' && !/[\\:\u0000-\u001f\u007f]/u.test(part))
const oneOf = (value, options) => options.includes(value)

function check(condition, field) {
  if (!condition) throw new TypeError(field)
}

function fields(value, required, optional = []) {
  return plain(value) && required.every(key => Object.hasOwn(value, key)) &&
    Reflect.ownKeys(value).every(key => required.includes(key) || optional.includes(key))
}

function errorCode(error, fallback) {
  if (code(error?.code) && error.code !== 'ERR_ASSERTION') return error.code
  if (code(error?.message)) return error.message
  return error?.name === 'TimeoutError' ? 'TIMEOUT' : fallback
}

/**
 * Validate a default export or directly supplied persona. The ID, run function, and optional prepare
 * function are the only definition fields. See runPersonaHarness for the callback APIs.
 * @param {object} definition - Persona definition.
 * @param {string} [expectedId] - File stem for an on-disk persona.
 * @returns {object} Validated definition. Throws for an invalid or mismatched definition.
 */
export function validatePersona(definition, expectedId) {
  check(fields(definition, ['id', 'run'], ['prepare']) && personaId(definition.id) &&
    (expectedId === undefined || definition.id === expectedId) && typeof definition.run === 'function' &&
    (!Object.hasOwn(definition, 'prepare') || typeof definition.prepare === 'function'), 'PERSONA_DEFINITION')
  return definition
}

/** @param {string} id - One of PERSONA_IDS.
 * @returns {Promise<object>} Validated default export. Missing files and import failures reject.
 */
export async function loadPersona(id) {
  check(PERSONA_IDS.includes(id), 'PERSONA_ID')
  const { default: definition } = await import(new URL(`./personas/${id}.mjs`, import.meta.url))
  return validatePersona(definition, id)
}

function validateAction(action) {
  check(fields(action, ['id', 'kind', 'before', 'after', 'outcome'], ['code']) && label(action.id) &&
    oneOf(action.kind, actionKinds) && text(action.before) && text(action.after) &&
    (action.outcome === 'succeeded' ? !Object.hasOwn(action, 'code') :
      action.outcome === 'failed' && code(action.code)), 'PERSONA_ACTION')
}

function recordAttempt(last, action) {
  validateAction(action)
  const previous = last.get(action.id)
  if (action.kind === 'retry') {
    check(previous?.outcome === 'failed' && previous.code !== 'BUSY', 'RETRY_WITHOUT_FAILURE')
  }
  if (action.kind === 'busy-auto-retry') {
    check(previous?.code === 'BUSY', 'AUTO_RETRY_WITHOUT_BUSY')
  }
  last.set(action.id, action)
}

function actionMetrics(actions) {
  const last = new Map(), interactive = [], loops = []
  let failedActionRetries = 0, normalContinuations = 0, busyAutoRetries = 0
  let cycleStart = 0
  for (const action of actions) {
    recordAttempt(last, action)
    if (action.kind === 'retry') failedActionRetries++
    if (action.kind === 'continuation') normalContinuations++
    if (action.kind === 'busy-auto-retry') {
      busyAutoRetries++
      continue
    }

    if (interactive.at(-1)?.after !== action.before) cycleStart = interactive.length
    interactive.push(action)
    const end = interactive.length
    for (let length = 1; length * 2 <= end - cycleStart; length++) {
      const start = end - length
      if (interactive[start].before !== action.after) continue
      const cycle = interactive.slice(start)
      if (!cycle.every(({ id, before, after }, offset) => {
        const prior = interactive[start - length + offset]
        return prior.id === id && prior.before === before && prior.after === after
      })) continue
      loops.push({ actionIds: cycle.map(item => item.id), state: action.after, endingAction: end })
      cycleStart = start
      break
    }
  }
  return { failedActionRetries, normalContinuations, busyAutoRetries, noProgressLoops: loops.length, loops }
}

function validateFriction(entry) {
  check(fields(entry, ['key', 'kind', 'severity', 'step', 'message']) && label(entry.key) &&
    oneOf(entry.kind, frictionKinds) && oneOf(entry.severity, severities) &&
    text(entry.step) && text(entry.message), 'PERSONA_FRICTION')
}

function validateApproval(entry) {
  check(fields(entry, ['id', 'source', 'action', 'outcome']) && text(entry.id) && text(entry.action) &&
    oneOf(entry.source, ['host-turn', 'ui']) && oneOf(entry.outcome, approvalOutcomes), 'PERSONA_APPROVAL')
}

function approvalKey({ source, id }) {
  return JSON.stringify([source, id])
}

/** @param {object[]} runs - Valid persona run records.
 * @returns {object[]} Findings ranked by highest severity, affected personas, then observation count.
 */
export function rankFriction(runs) {
  const findings = new Map()
  for (const { id, viewport, errorAndConfusionLog } of runs) {
    for (const entry of errorAndConfusionLog) {
      validateFriction(entry)
      const { kind, key, severity, step, message } = entry
      const group = kind + '/' + key
      const finding = findings.get(group) ?? { kind, key, severity, occurrences: 0, personas: new Set(), examples: [] }
      if (severities.indexOf(severity) > severities.indexOf(finding.severity)) finding.severity = severity
      finding.occurrences++
      finding.personas.add(id)
      finding.examples.push({ id, viewport, step, message })
      findings.set(group, finding)
    }
  }
  return [...findings.values()].sort((a, b) =>
    severities.indexOf(b.severity) - severities.indexOf(a.severity) || b.personas.size - a.personas.size ||
    b.occurrences - a.occurrences || a.kind.localeCompare(b.kind, 'en') || a.key.localeCompare(b.key, 'en'))
    .map((finding, index) => ({ rank: index + 1, ...finding, personas: [...finding.personas].sort() }))
}

function readbackTime(readbacks) {
  return readbacks.length && readbacks.every(entry => entry.errorCode === null)
    ? Math.min(...readbacks.map(entry => entry.elapsedMs)) : null
}

async function ownedFile(root, path) {
  check(safePath(path), 'READBACK_PATH')
  const file = await realpath(join(root, path))
  const child = relative(root, file)
  check(child && child !== '..' && !child.startsWith('..' + sep) && !isAbsolute(child) &&
    (await lstat(file)).isFile(), 'READBACK_PATH')
  return file
}

function sqliteFields(value) {
  return plain(value) && Object.keys(value).length > 0 &&
    Object.entries(value).every(([key, item]) => /^[a-z_][a-z0-9_]*$/iu.test(key) &&
      (item === null || typeof item === 'string' || Number.isFinite(item)))
}

async function checkSqlite(root, { path, table, where, expected }) {
  const file = await ownedFile(root, path)
  const columns = Object.keys(expected).map(key => '"' + key + '"').join(', ')
  const filter = Object.keys(where).map(key => '"' + key + '" IS ?').join(' AND ')
  const db = new DatabaseSync(file, { readOnly: true, enableDoubleQuotedStringLiterals: false })
  try {
    const rows = db.prepare(`SELECT ${columns} FROM "${table}" WHERE ${filter} LIMIT 2`).all(...Object.values(where))
    check(rows.length === 1 && isDeepStrictEqual({ ...rows[0] }, expected), 'READBACK_SQLITE_RESULT')
  } finally {
    db.close()
  }
}

async function checkWorkspaceFile(workspace, { path, sha256, sizeBytes }, signal) {
  const hash = createHash('sha256')
  let bytes = 0
  for await (const chunk of createReadStream(await ownedFile(workspace, path), { signal })) {
    bytes += chunk.length
    check(bytes <= sizeBytes, 'READBACK_FILE_SIZE')
    hash.update(chunk)
  }
  check(bytes === sizeBytes && hash.digest('hex') === sha256, 'READBACK_FILE_DIGEST')
}

function validateReadbackCheck(spec) {
  check(plain(spec) && safePath(spec.path), 'READBACK_SPEC')
  if (spec.kind === 'sqlite') {
    check(fields(spec, ['kind', 'path', 'table', 'where', 'expected']) && typeof spec.table === 'string' &&
      /^[a-z_][a-z0-9_]*$/iu.test(spec.table) && sqliteFields(spec.where) && sqliteFields(spec.expected), 'READBACK_SQLITE_SPEC')
    return
  }
  check(oneOf(spec.kind, ['artifact', 'workspace-file']) &&
    fields(spec, ['kind', 'path', 'sha256', 'sizeBytes'], spec.kind === 'artifact' ? ['expected', 'siblings'] : []) &&
    digest(spec.sha256) && count(spec.sizeBytes) && spec.sizeBytes > 0, 'READBACK_ARTIFACT_SPEC')
  if (Object.hasOwn(spec, 'expected')) check(plain(spec.expected) && Object.keys(spec.expected).length, 'READBACK_EXPECTED')
  if (Object.hasOwn(spec, 'siblings')) {
    check(Array.isArray(spec.siblings) && spec.siblings.every(file => fields(file, ['path', 'sha256', 'sizeBytes']) &&
      safePath(file.path) && digest(file.sha256) && count(file.sizeBytes) && file.sizeBytes > 0), 'READBACK_SIBLINGS')
  }
}

async function checkResult(spec, root, workspace, signal) {
  signal.throwIfAborted()
  if (spec.kind === 'sqlite') {
    await checkSqlite(root, spec)
  } else if (spec.kind === 'workspace-file') {
    await checkWorkspaceFile(workspace, spec, signal)
  } else {
    const { expected, siblings, ...output } = spec
    const measurements = await reopenArtifact(workspace, output, signal, siblings)
    for (const [key, value] of Object.entries(expected ?? {})) {
      check(Object.hasOwn(measurements, key) && isDeepStrictEqual(measurements[key], value), 'READBACK_ARTIFACT_RESULT')
    }
  }
  signal.throwIfAborted()
}

async function preparePersona(persona, context) {
  const setup = persona.prepare ? await persona.prepare(context) : {}
  check(fields(setup, [], ['replay', 'stageWorkspace', 'liveArgs', 'web']) &&
    (setup.stageWorkspace === undefined || typeof setup.stageWorkspace === 'function') &&
    (setup.liveArgs === undefined || Array.isArray(setup.liveArgs) && setup.liveArgs.every(text)) &&
    (setup.replay === undefined || fields(setup.replay, [], ['turns', 'packPatch', 'session2']) &&
      (setup.replay.turns === undefined || Array.isArray(setup.replay.turns)) &&
      (setup.replay.packPatch === undefined || text(setup.replay.packPatch)) &&
      (setup.replay.session2 === undefined || typeof setup.replay.session2 === 'boolean')) &&
    (setup.web === undefined || fields(setup.web, [], ['chromiumPath', 'sandboxMode', 'maxTurns',
      'turnTimeoutMs', 'sessionTimeoutMs'])), 'PERSONA_PREPARE')
  return setup
}

function webDriver(openLive, packs, authorizeMemory) {
  return async (context, setup, interact, observeTurn) => {
    const { root, mode, viewport, signal } = context
    signal.throwIfAborted()
    let host
    if (mode === 'offline') {
      host = createReplayAdapter(root, { ...setup.replay, brokerPath: process.env.GIS_RESOURCE_BROKER_DB })
    } else {
      const args = [...(setup.liveArgs ?? [])]
      check(!liveOptions(args).authorizeMemory, 'PERSONA_MEMORY_GRANT')
      if (authorizeMemory) args.push('--authorize-memory')
      host = await openLive(root, packs, 'web', 'deepseek-flash', args)
    }
    const staging = new AbortController()
    const stageSignal = AbortSignal.any([signal, staging.signal])
    let opening
    await runWeb(root, {
      auth() {
        return opening ??= (async () => {
          const auth = typeof host.auth === 'function' ? await host.auth() : host.auth
          stageSignal.throwIfAborted()
          await setup.stageWorkspace?.({ ...context, signal: stageSignal, workspace: join(root, 'work') })
          return auth
        })()
      },
      async send(body) {
        const observation = await host.send(body)
        observeTurn(observation)
        return observation
      },
      async close(exit) {
        staging.abort()
        if (opening) await Promise.allSettled([opening])
        await host.close(exit)
      },
    }, true, { sandboxMode: process.env.GIS_SANDBOX_MODE, ...setup.web, viewport, signal, run: interact })
  }
}

async function liveBilling(root) {
  const { usage } = JSON.parse(await readFile(join(root, 'ledger.json'), 'utf8'))
  check(usage?.failed === false && usage.pending === 0 && usage.overruns === 0 &&
    count(usage.committed) && count(usage.requests), 'PERSONA_LIVE_LEDGER')
  return { mode: 'live-api', realCostUsd: usage.committed / 1e9, requests: usage.requests }
}

async function runPersona(persona, context, drive) {
  const { root, mode, viewport } = context
  const workspace = join(root, 'work')
  const actions = [], readbacks = [], screenshots = [], errorAndConfusionLog = []
  const approvalDetails = new Map(), requestIds = new Set(), lastActions = new Map()
  const interactionStop = new AbortController()
  let interaction
  let error = null
  function approval(entry) {
    validateApproval(entry)
    const key = approvalKey(entry), prior = approvalDetails.get(key)
    check(!prior || prior.action === entry.action &&
      (prior.outcome === 'pending' || prior.outcome === entry.outcome), 'PERSONA_APPROVAL_CONFLICT')
    approvalDetails.set(key, { ...entry })
  }

  function observeTurn(result) {
    if (interactionStop.signal.aborted) return
    for (const { requestId } of result.attempts ?? []) if (text(requestId)) requestIds.add(requestId)
    for (const request of result.native?.approvals ?? []) {
      const action = request.toolName ?? result.native.toolCalls.find(call => call.toolCallId === request.callId)?.name
        ?? request.callId
      const entry = { id: request.id, source: 'host-turn', action, outcome: request.outcome ?? 'pending' }
      if (entry.outcome !== 'pending' || !approvalDetails.has(approvalKey(entry))) approval(entry)
    }
  }

  async function interact(session) {
    const clockStart = performance.now()
    const lifecycle = new AbortController()
    const signals = [context.signal, interactionStop.signal, lifecycle.signal]
    if (session.signal) signals.push(session.signal)
    const signal = AbortSignal.any(signals)
    const pending = new Set()
    function track(task) {
      signal.throwIfAborted()
      const result = task()
      pending.add(result)
      void result.then(() => pending.delete(result), () => pending.delete(result))
      return result
    }

    const snap = name => track(async () => {
      check(label(name) && !screenshots.some(image => image.name === name), 'PERSONA_SCREENSHOT')
      await session.snap(name)
      signal.throwIfAborted()
      await ownedFile(root, name + '.png')
      screenshots.push({ name, path: `${persona.id}/${viewport}/${name}.png` })
    })

    const observe = entry => {
      signal.throwIfAborted()
      validateFriction(entry)
      errorAndConfusionLog.push({ ...entry })
    }

    try {
      await persona.run({
        ...session, ...context, signal, workspace, snap, observe,
        async turn(...args) {
          signal.throwIfAborted()
          const result = await session.turn(...args)
          signal.throwIfAborted()
          observeTurn(result)
          return result
        },
        recordAction(entry) {
          signal.throwIfAborted()
          const copy = { ...entry }
          recordAttempt(lastActions, copy)
          actions.push(copy)
        },
        recordApproval(entry) {
          signal.throwIfAborted()
          check(fields(entry, ['id', 'action', 'outcome']), 'PERSONA_APPROVAL')
          approval({ ...entry, source: 'ui' })
        },
        verifyResult(specs) {
          return track(async () => {
            const entry = { checks: [], elapsedMs: null, errorCode: 'READBACK_INCOMPLETE' }
            readbacks.push(entry)
            try {
              const checks = structuredClone(specs)
              check(Array.isArray(checks) && checks.length > 0, 'READBACK_SPEC')
              for (const spec of checks) validateReadbackCheck(spec)
              entry.checks = checks.map(({ kind, path }) => ({ kind, path }))
              for (const spec of checks) await checkResult(spec, root, workspace, signal)
              signal.throwIfAborted()
              entry.errorCode = null
              entry.elapsedMs = performance.now() - clockStart
            } catch (failure) {
              entry.errorCode = signal.aborted ? 'READBACK_INCOMPLETE' : errorCode(failure, 'READBACK_FAILED')
              throw new Error(entry.errorCode, { cause: failure })
            }
          })
        },
      })
      check(pending.size === 0, 'PERSONA_UNAWAITED_EVIDENCE')
      if (!screenshots.length && session.snap) await snap('final')
      signal.throwIfAborted()
    } finally {
      lifecycle.abort()
      await Promise.allSettled(pending)
    }
  }

  try {
    context.signal.throwIfAborted()
    const setup = await preparePersona(persona, context)
    await drive(context, setup, session => {
      check(!interaction, 'PERSONA_DUPLICATE_INTERACTION')
      interaction = interact(session)
      return interaction
    }, observeTurn)
    await interaction
    context.signal.throwIfAborted()
  } catch (failure) {
    error = errorCode(failure, 'PERSONA_RUN_FAILED')
  } finally {
    interactionStop.abort()
    if (interaction) await Promise.allSettled([interaction])
  }

  let billing = { mode: billingModes[mode], realCostUsd: mode === 'offline' ? 0 : null, requests: requestIds.size }
  if (mode === 'live') {
    try { billing = await liveBilling(root) }
    catch (failure) { error ??= errorCode(failure, 'PERSONA_LIVE_LEDGER') }
  }
  const timeToFirstValidResultMs = readbackTime(readbacks)
  if (timeToFirstValidResultMs === null) error ??= readbacks.find(entry => entry.errorCode)?.errorCode ?? 'READBACK_REQUIRED'
  const details = [...approvalDetails.values()]
  return {
    id: persona.id, viewport, dimensions: { ...WEB_VIEWPORTS[viewport] },
    status: error === null ? 'passed' : 'failed', error, timeToFirstValidResultMs,
    readbacks, actions, ...actionMetrics(actions), approvals: { count: details.length, details },
    billing, errorAndConfusionLog, screenshots,
  }
}

function validateRun(run, mode) {
  check(fields(run, ['id', 'viewport', 'dimensions', 'status', 'error', 'timeToFirstValidResultMs', 'readbacks', 'actions',
    'failedActionRetries', 'normalContinuations', 'busyAutoRetries', 'noProgressLoops', 'loops', 'approvals', 'billing',
    'errorAndConfusionLog', 'screenshots']) && personaId(run.id) && viewportNames.includes(run.viewport) &&
    isDeepStrictEqual(run.dimensions, WEB_VIEWPORTS[run.viewport]) &&
    (run.status === 'passed' ? run.error === null : run.status === 'failed' && code(run.error)), 'REPORT_RUN')
  check(Array.isArray(run.readbacks) && run.readbacks.every(entry =>
    fields(entry, ['checks', 'elapsedMs', 'errorCode']) && Array.isArray(entry.checks) &&
    entry.checks.every(item => fields(item, ['kind', 'path']) && safePath(item.path) &&
      oneOf(item.kind, ['artifact', 'sqlite', 'workspace-file'])) &&
    (entry.errorCode === null ? entry.checks.length > 0 && measure(entry.elapsedMs) :
      code(entry.errorCode) && entry.elapsedMs === null)), 'REPORT_READBACK')
  check(run.timeToFirstValidResultMs === readbackTime(run.readbacks) &&
    (run.status !== 'passed' || run.timeToFirstValidResultMs !== null), 'REPORT_VALID_RESULT')
  check(Array.isArray(run.actions), 'REPORT_ACTIONS')
  for (const [key, expected] of Object.entries(actionMetrics(run.actions))) {
    check(isDeepStrictEqual(run[key], expected), 'REPORT_ACTION_METRICS')
  }
  const { approvals, billing } = run
  check(fields(approvals, ['count', 'details']) && Array.isArray(approvals.details) &&
    approvals.count === approvals.details.length, 'REPORT_APPROVALS')
  for (const entry of approvals.details) validateApproval(entry)
  check(new Set(approvals.details.map(approvalKey)).size === approvals.count, 'REPORT_APPROVAL_DUPLICATE')
  check(fields(billing, ['mode', 'realCostUsd', 'requests']) && count(billing.requests) && billing.mode === billingModes[mode] &&
    (mode === 'offline' ? billing.realCostUsd === 0 :
      measure(billing.realCostUsd) || run.status === 'failed' && billing.realCostUsd === null), 'REPORT_BILLING')
  check(Array.isArray(run.errorAndConfusionLog), 'REPORT_FRICTION')
  for (const entry of run.errorAndConfusionLog) validateFriction(entry)
  check(Array.isArray(run.screenshots) && run.screenshots.every(image => fields(image, ['name', 'path']) &&
    label(image.name) && image.path === `${run.id}/${run.viewport}/${image.name}.png`) &&
    new Set(run.screenshots.map(image => image.name)).size === run.screenshots.length, 'REPORT_SCREENSHOTS')
}

const runKey = run => run.id + '/' + run.viewport

/** @param {object} report - Parsed summary.json.
 * @returns {object} The report. Throws when its schema or telemetry invariants are invalid.
 */
export function validatePersonaReport(report) {
  check(fields(report, ['schemaVersion', 'mode', 'runs', 'frictionRankings']) && report.schemaVersion === schemaVersion &&
    oneOf(report.mode, Object.keys(billingModes)) && Array.isArray(report.runs) && report.runs.length > 0, 'PERSONA_REPORT')
  for (const run of report.runs) validateRun(run, report.mode)
  check(new Set(report.runs.map(runKey)).size === report.runs.length, 'REPORT_DUPLICATE_RUN')
  check(isDeepStrictEqual(report.frictionRankings, rankFriction(report.runs)), 'REPORT_FRICTION_RANKING')
  return report
}

function markdown(value) {
  return value.replace(/\s+/gu, ' ').replace(/[&<>"'\[\]()*_`#!|~\\]/gu, char => `&#${char.codePointAt(0)};`)
}

/** @param {object} report - Persona report whose image paths are relative to the checklist.
 * @returns {string} Markdown with pending human decisions for every run and ranked finding.
 */
export function humanReviewChecklist(report) {
  validatePersonaReport(report)
  const lines = ['# Human visual and taste review', '', `Mode **${report.mode}**`, '']
  for (const run of report.runs) {
    const { width, height } = run.dimensions
    const timing = run.timeToFirstValidResultMs === null ? 'unverified' : `${run.timeToFirstValidResultMs.toFixed(1)} ms`
    lines.push(`## ${run.id} · ${run.viewport} (${width}×${height})`, '',
      `- Outcome **${run.status}**${run.error ? ` (${run.error})` : ''}. First verified result **${timing}**.`,
      `- Failed-action retries ${run.failedActionRetries}, continuations ${run.normalContinuations}, BUSY auto-retries ${run.busyAutoRetries}, no-progress loops ${run.noProgressLoops}, approvals ${run.approvals.count}.`,
      `- ${run.billing.mode} requests ${run.billing.requests}, real API cost ${run.billing.realCostUsd === null ? 'unverified' : `USD ${run.billing.realCostUsd}`}.`)
    if (!run.screenshots.length) lines.push('- Screenshots unavailable.')
    for (const { name, path } of run.screenshots) lines.push(`- [${name}](${path})`)
    for (const { kind, severity, step, message } of run.errorAndConfusionLog) {
      lines.push(`- ${severity} ${kind} at **${markdown(step)}**. ${markdown(message)}`)
    }
    lines.push('', '- [ ] Check that the next action, current selection, and verified result are easy to find.',
      '- [ ] Check text, map, dialogs, and controls for clipping, crowding, or unclear hierarchy at this width.',
      '- [ ] Check whether errors and approval copy explain the impact and the next action.',
      '- Decision (accept, revise, or retest) and screenshot reference', '')
  }
  lines.push('## Ranked friction decisions', '')
  if (!report.frictionRankings.length) lines.push('No friction observations recorded.', '')
  for (const finding of report.frictionRankings) {
    lines.push(`- [ ] Rank ${finding.rank}. **${finding.key}** · ${finding.severity} ${finding.kind} · ${finding.occurrences} observations across ${finding.personas.join(', ')}. Record the fix or deferral and the before/after evidence.`)
  }
  return lines.join('\n').trimEnd() + '\n'
}

/** @param {object} before - Baseline report.
 * @param {object} after - Candidate report from the same execution mode.
 * @returns {object} Matched persona/viewport changes, coverage changes, and matched-cohort friction deltas.
 */
export function comparePersonaReports(before, after) {
  validatePersonaReport(before)
  validatePersonaReport(after)
  check(before.mode === after.mode, 'REPORT_MODE_MISMATCH')
  const previous = new Map(before.runs.map(run => [runKey(run), run]))
  const next = new Map(after.runs.map(run => [runKey(run), run]))
  const keys = [...previous.keys()].filter(key => next.has(key))
  const delta = (a, b) => a === null || b === null ? null : b - a
  const metrics = ['timeToFirstValidResultMs', 'failedActionRetries', 'normalContinuations', 'busyAutoRetries', 'noProgressLoops']
  const runs = keys.map(key => {
    const a = previous.get(key), b = next.get(key)
    const values = Object.fromEntries(metrics.map(metric => [metric, delta(a[metric], b[metric])]))
    return { id: a.id, viewport: a.viewport, beforeStatus: a.status, afterStatus: b.status,
      beforeScreenshots: a.screenshots, afterScreenshots: b.screenshots,
      delta: { ...values, approvals: b.approvals.count - a.approvals.count,
        realCostUsd: delta(a.billing.realCostUsd, b.billing.realCostUsd),
        frictionObservations: b.errorAndConfusionLog.length - a.errorAndConfusionLog.length } }
  })
  const index = map => new Map(rankFriction(keys.map(key => map.get(key))).map(f => [f.kind + '/' + f.key, f]))
  const oldFriction = index(previous), newFriction = index(next)
  const friction = [...new Set([...oldFriction.keys(), ...newFriction.keys()])].map(key => {
    const a = oldFriction.get(key), b = newFriction.get(key)
    return { key: (b ?? a).key, kind: (b ?? a).kind, beforeRank: a?.rank ?? null, afterRank: b?.rank ?? null,
      beforeSeverity: a?.severity ?? null, afterSeverity: b?.severity ?? null,
      occurrencesDelta: (b?.occurrences ?? 0) - (a?.occurrences ?? 0) }
  })
  return { mode: before.mode, runs, added: [...next.keys()].filter(key => !previous.has(key)),
    removed: [...previous.keys()].filter(key => !next.has(key)), friction }
}

/**
 * A persona default-exports { id, run, prepare? }. prepare({ root, mode, viewport, signal }) may return
 * { replay?: { turns, session2, packPatch }, liveArgs?: string[], web?, stageWorkspace? }. stageWorkspace
 * receives the prepare context plus workspace after adapter auth. Stage inputs there and await completion.
 * run receives the stage context plus the G8 Web helpers page, attach, turn, newSession, snap and signal.
 * The timing starts as run is entered, with the workbench ready for interaction.
 * Await snap(name) and verifyResult(checks). Artifact checks are { kind: 'artifact', path, sha256,
 * sizeBytes, expected?, siblings? }. Workspace-file checks use { kind: 'workspace-file', path, sha256,
 * sizeBytes }. Both paths are relative to work/. SQLite checks use { kind: 'sqlite', path, table,
 * where, expected }, with a run-root-relative DB path and exactly one matching row of named columns.
 * Any failed check invalidates the run's result timing. Use one verifyResult call for a multi-output result.
 * recordAction({ id, kind, before, after, outcome, code? }) takes stable observed state fingerprints.
 * Kinds are action, retry, continuation and busy-auto-retry. Outcomes are succeeded and failed. Failed
 * actions carry a code. Retry kinds require the preceding attempt of the same ID to have failed. Record
 * BUSY for a transient response that triggers an automatic retry, and BUSY_EXHAUSTED for a terminal failure.
 * observe({ key, kind, severity, step, message }) records visible friction with a stable cross-persona key.
 * Kinds are ui-error, raw-json-wall, missing-hint and ambiguous-copy. Severities are minor, major and
 * blocking. Supply review-safe visible copy. recordApproval({ id, action, outcome }) adds UI approval
 * evidence outside turn(), which already collects Host approvals. All persona work must complete in run().
 * @param {object} [options] - Persona IDs or objects, offline/live mode, viewport, output dir and signal.
 * Only the caller can set authorizeMemory for explicit live packs. A failed live run ends the batch
 * after recording its billing evidence. Unsettled costs remain unverified.
 * An optional offline drive(context, setup, interact) supplies session helpers to interact for fixtures.
 * @returns {Promise<{out: string, report: object}>} Output directory and validated report.
 */
export async function runPersonaHarness({
  personas = PERSONA_IDS, out, mode = 'offline', viewport = 'both', signal = new AbortController().signal, drive,
  authorizeMemory = false,
} = {}) {
  check(oneOf(mode, Object.keys(billingModes)) && (viewport === 'both' || viewportNames.includes(viewport)) &&
    (authorizeMemory === false || mode === 'live' && authorizeMemory === true) &&
    Array.isArray(personas) && personas.length > 0 && (drive === undefined || mode === 'offline' && typeof drive === 'function'),
  'PERSONA_OPTIONS')
  const definitions = await Promise.all(personas.map(persona => typeof persona === 'string' ? loadPersona(persona) : validatePersona(persona)))
  check(new Set(definitions.map(({ id }) => id)).size === definitions.length, 'PERSONA_DUPLICATE_ID')

  const env = mode === 'live' ? { ...process.env } : {}
  let openLive
  if (mode === 'live') {
    const priced = env.GIS_E2E_BUDGET_CAP !== undefined &&
      [env.GIS_E2E_INPUT_RATE, env.GIS_E2E_OUTPUT_RATE].every(rate => typeof rate === 'string' && /^\d+$/u.test(rate))
    check(env.GIS_E2E_V14 === '1' || priced, 'LIVE_REQUIRES_USD_PRICING')
    openLive = isolateLiveHost(env)
  }

  if (out === undefined) {
    out = await mkdtemp(join(tmpdir(), 'v16-persona-'))
  } else {
    await mkdir(resolve(out), { recursive: true, mode: 0o700 })
    out = await realpath(out)
  }
  const lock = join(out, '.persona-run.lock')
  await writeFile(lock, '', { flag: 'wx', mode: 0o600 })
  try {
    check((await readdir(out)).length === 1, 'PERSONA_OUTPUT_NOT_EMPTY')
    const run = drive ?? webDriver(openLive, env.GIS_TEST_PACKS || '', authorizeMemory)
    const runs = []
    batch: for (const persona of definitions) {
      for (const name of viewport === 'both' ? viewportNames : [viewport]) {
        signal.throwIfAborted()
        const root = join(out, persona.id, name)
        await mkdir(root, { recursive: true, mode: 0o700 })
        const result = await runPersona(persona, { root, mode, viewport: name, signal }, run)
        runs.push(result)
        if (mode === 'live' && result.status === 'failed') break batch
      }
    }
    const report = validatePersonaReport({ schemaVersion, mode, runs, frictionRankings: rankFriction(runs) })
    await writeFile(join(out, 'human-review-checklist.md'), humanReviewChecklist(report), { flag: 'wx', mode: 0o600 })
    await writeFile(join(out, 'summary.json'), JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    return { out, report }
  } finally {
    await unlink(lock)
  }
}

async function main(args) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    out: { type: 'string' }, personas: { type: 'string' }, mode: { type: 'string' }, viewport: { type: 'string' },
    'authorize-memory': { type: 'boolean' },
    'validate-report': { type: 'string' }, compare: { type: 'string' },
  } })
  const readReport = async path => JSON.parse(await readFile(path, 'utf8'))
  if (values['validate-report'] !== undefined) {
    check(Object.keys(values).length === 1 && !positionals.length, 'PERSONA_VALIDATE_OPTIONS')
    const report = validatePersonaReport(await readReport(values['validate-report']))
    console.log(`Valid persona report (${report.runs.length} runs)`)
    return
  }
  if (values.compare !== undefined) {
    check(Object.keys(values).length === 1 && positionals.length === 1, 'PERSONA_COMPARE_OPTIONS')
    const [before, after] = await Promise.all([readReport(values.compare), readReport(positionals[0])])
    console.log(JSON.stringify(comparePersonaReports(before, after), null, 2))
    return
  }
  check(!positionals.length, 'PERSONA_RUN_OPTIONS')
  const interrupt = new AbortController()
  const stop = () => interrupt.abort(new Error('PERSONA_INTERRUPTED'))
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    const result = await runPersonaHarness({ ...values, signal: interrupt.signal, authorizeMemory: values['authorize-memory'],
      personas: values.personas?.split(',').map(id => id.trim()) })
    console.log(join(result.out, 'summary.json'))
    if (result.report.runs.some(run => run.status === 'failed')) process.exitCode = 1
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}

if (import.meta.main) {
  try { await main(process.argv.slice(2)) }
  catch (error) {
    console.error(errorCode(error, 'PERSONA_HARNESS_ERROR'))
    process.exitCode = 1
  }
}

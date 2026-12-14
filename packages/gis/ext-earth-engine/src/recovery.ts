import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { KNOWN_SESSION_EVENT_TYPES, type Session, type SessionEvent, type SessionStore } from '@deepseek-ai/dsh-session'
import type { SessionHandle, SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import { z } from 'zod'
import { authorizeImageExport, ExportContractError, intentSpec, observeOperation, planImageExport, requestId } from './contract.ts'

const eventType = 'gis-ext-earth-engine/operation'

/** A required log-only event. Version and scope are checked on every replay. */
export type ImageExportOperationEvent = { version: 1; requestId: string } & (
  | { kind: 'intent'; parameterSha256: string; scopeSha256: string; approvalSha256: string }
  | { kind: 'operation'; operationId: string }
  | { kind: 'cancel' }
  | { kind: 'settled'; status: ImageExportTerminalStatus }
  | { kind: 'artifact-selected'; objectSha256: string }
  | { kind: 'artifact-prepared'; receiptSha256: string }
  | { kind: 'artifact-published'; receiptSha256: string }
)

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Local evidence for one Earth Engine export intent and its reconciliation. Never projects into model history. */
    'gis-ext-earth-engine/operation': ImageExportOperationEvent
  }
}

const operationIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/u)
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/u)
const terminalSchema = z.enum(['CANCELLED_BEFORE_SUBMIT', 'REMOTE_CANCELLED', 'REMOTE_FAILED',
  'REMOTE_SUCCEEDED', 'REMOTE_SUCCEEDED_AFTER_CANCEL'])
type ImageExportTerminalStatus = z.infer<typeof terminalSchema>

const envelope = { version: z.literal(1), requestId }
const recordSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...envelope, kind: z.literal('intent'), parameterSha256: digestSchema,
    scopeSha256: digestSchema, approvalSha256: digestSchema }),
  z.strictObject({ ...envelope, kind: z.literal('operation'), operationId: operationIdSchema }),
  z.strictObject({ ...envelope, kind: z.literal('cancel') }),
  z.strictObject({ ...envelope, kind: z.literal('settled'), status: terminalSchema }),
  z.strictObject({ ...envelope, kind: z.literal('artifact-selected'), objectSha256: digestSchema }),
  z.strictObject({ ...envelope, kind: z.literal('artifact-prepared'), receiptSha256: digestSchema }),
  z.strictObject({ ...envelope, kind: z.literal('artifact-published'), receiptSha256: digestSchema }),
])
const operationResponse = z.object({ name: z.string().max(250) })

type ExportPlan = ReturnType<typeof authorizeImageExport>
type ExportIntent = Extract<ImageExportOperationEvent, { kind: 'intent' }>
type JournalEntry = {
  intent: ExportIntent
  operationId?: string
  cancelRequested: boolean
  objectSha256?: string
  preparedReceiptSha256?: string
  receiptSha256?: string
  status: ImageExportRecoveryStatus
}

/** Safe lifecycle status. Remote success still requires independent artifact collection and verification. */
export type ImageExportRecoveryStatus = ImageExportTerminalStatus
  | 'IN_PROGRESS' | 'RECOVERY_REQUIRED' | 'SUBMISSION_UNKNOWN' | 'REMOTE_STATE_UNKNOWN'
  | 'REMOTE_PENDING' | 'CANCEL_REQUESTED_UNCONFIRMED'

/**
 * Host-only capabilities. The host supplies a currently authorized catalog and caller, a live Session
 * with writable persistence, and a transport bound to the same policy. The transport is responsible
 * for current authorization, deadlines and AbortSignal handling at dispatch, with no implicit POST retries.
 */
export interface ImageExportRecoveryHost {
  readonly session: Session
  readonly sessions: Pick<SessionStore, 'get' | 'flush'>
  readonly persistence: Pick<SessionPersistence, 'open'>
  readonly catalog: unknown
  readonly caller: unknown
  readonly signal: AbortSignal
  readonly transport: {
    submit(plan: ExportPlan, signal: AbortSignal): Promise<unknown>
    get(operationName: string, signal: AbortSignal): Promise<unknown>
    cancel(operationName: string, signal: AbortSignal): Promise<void>
  }
}

const running = new WeakSet<Session>()

function isAborted(signal: AbortSignal): boolean {
  return signal.aborted
}

function sha256(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

function scopeSha256(plan: ReturnType<typeof planImageExport>, principal: string, sessionId: string) {
  return sha256(JSON.stringify([principal, sessionId, plan.request.provider_ref, plan.projectId,
    plan.credentialPolicyRevision]))
}

function foldJournal(events: readonly SessionEvent[]): Map<string, JournalEntry> | undefined {
  const entries = new Map<string, JournalEntry>()
  for (const event of events) {
    if (event.type !== eventType) continue
    const parsed = recordSchema.safeParse(event.data)
    if (!parsed.success || event.ignorable) return undefined
    const record = parsed.data
    const entry = entries.get(record.requestId)
    if (record.kind === 'intent') {
      if (entry) return undefined
      entries.set(record.requestId, { intent: record, cancelRequested: false, status: 'SUBMISSION_UNKNOWN' })
      continue
    }
    if (!entry) return undefined
    if (record.kind === 'artifact-selected') {
      if (entry.status !== 'REMOTE_SUCCEEDED' || entry.objectSha256) return undefined
      entry.objectSha256 = record.objectSha256
      continue
    }
    if (record.kind === 'artifact-prepared') {
      if (!entry.objectSha256 || entry.preparedReceiptSha256 || entry.receiptSha256) return undefined
      entry.preparedReceiptSha256 = record.receiptSha256
      continue
    }
    if (record.kind === 'artifact-published') {
      if (!entry.objectSha256 || entry.receiptSha256 ||
        (entry.preparedReceiptSha256 && entry.preparedReceiptSha256 !== record.receiptSha256)) return undefined
      entry.receiptSha256 = record.receiptSha256
      continue
    }
    if (terminalSchema.safeParse(entry.status).success) return undefined
    if (record.kind === 'operation') {
      if (entry.operationId) return undefined
      entry.operationId = record.operationId
      entry.status = 'REMOTE_PENDING'
    } else if (record.kind === 'cancel') {
      if (!entry.operationId || entry.cancelRequested) return undefined
      entry.cancelRequested = true
      entry.status = 'CANCEL_REQUESTED_UNCONFIRMED'
    } else {
      if (Boolean(entry.operationId) === (record.status === 'CANCELLED_BEFORE_SUBMIT') ||
        (record.status === 'REMOTE_SUCCEEDED_AFTER_CANCEL' && !entry.cancelRequested) ||
        (record.status === 'REMOTE_SUCCEEDED' && entry.cancelRequested)) return undefined
      entry.status = record.status
    }
  }
  return entries
}

async function readCheckpoint<T>(
  host: ImageExportRecoveryHost, read: (reader: SessionHandle) => Promise<T>,
): Promise<T | undefined> {
  const { session, sessions, persistence } = host
  try {
    if (!await sessions.flush(session)) return undefined
    const reader = await persistence.open(session.id, 'read')
    let result: T | undefined
    try {
      if (reader.header.createdAt !== session.header.createdAt ||
        reader.header.cwd !== session.header.cwd || reader.inheritedEventCount !== session.inheritedEventCount) return undefined
      result = await read(reader)
    } finally {
      await reader.close()
    }
    return sessions.get(session.id) === session ? result : undefined
  } catch {
    return undefined
  }
}

async function append(host: ImageExportRecoveryHost, record: ImageExportOperationEvent) {
  try {
    const expected = host.session.append(eventType, record)
    return await readCheckpoint(host, async (reader) => {
      const { events } = await reader.read(expected.seq, 1)
      return isDeepStrictEqual(events[0], expected)
    }) === true
  } catch {
    return false
  }
}

async function withJournal<T>(
  host: ImageExportRecoveryHost,
  use: (caller: z.infer<typeof intentSpec>, journal: Map<string, JournalEntry>) => Promise<T>,
): Promise<T | 'IN_PROGRESS' | 'RECOVERY_REQUIRED'> {
  const caller = intentSpec.safeParse(host.caller)
  if (!caller.success || caller.data.sessionId !== host.session.id || host.sessions.get(host.session.id) !== host.session) {
    throw new ExportContractError('AUTHORIZATION_DENIED')
  }
  if (!KNOWN_SESSION_EVENT_TYPES.has(eventType)) throw new ExportContractError('PROJECT_NOT_READY')
  if (running.has(host.session)) return 'IN_PROGRESS'
  running.add(host.session)
  try {
    const floor = host.session.inheritedEventCount
    const end = host.session.seq
    const journal = await readCheckpoint(host, async (reader) => {
      const { events } = await reader.read(floor)
      return floor + events.length >= end ? foldJournal(events) : undefined
    })
    return journal ? await use(caller.data, journal) : 'RECOVERY_REQUIRED'
  } finally {
    running.delete(host.session)
  }
}

/**
 * Write and verify the intent before dispatch. If the response is ambiguous, preserve the intent for recovery.
 * @param host - authorized caller, Session, persistence and transport capabilities.
 * @param input - original template request.
 * @param verifiedGrant - approval already verified by the host.
 * @returns a safe status or a rejection with a contract error code.
 */
export function submitImageExport(
  host: ImageExportRecoveryHost, input: unknown, verifiedGrant: unknown,
): Promise<ImageExportRecoveryStatus> {
  return withJournal(host, async (caller, journal) => {
    const plan = planImageExport(input, host.catalog)
    const wire = authorizeImageExport(plan, caller, verifiedGrant)
    const envelope = { version: 1, requestId: caller.requestId } as const
    const intent: ExportIntent = { ...envelope, kind: 'intent', parameterSha256: wire.parameterSha256,
      scopeSha256: scopeSha256(plan, caller.principal, caller.sessionId), approvalSha256: sha256(plan.request.approval_ref) }
    const existing = journal.get(caller.requestId)
    if (existing) {
      if (!isDeepStrictEqual(intent, existing.intent)) throw new ExportContractError('AUTHORIZATION_DENIED')
      return existing.status
    }
    for (const entry of journal.values()) {
      if (entry.intent.approvalSha256 === intent.approvalSha256 ||
        !terminalSchema.safeParse(entry.status).success) return 'RECOVERY_REQUIRED'
    }
    if (isAborted(host.signal)) return 'CANCELLED_BEFORE_SUBMIT'
    if (!await append(host, intent)) return 'RECOVERY_REQUIRED'
    if (isAborted(host.signal)) {
      return await append(host, { ...envelope, kind: 'settled', status: 'CANCELLED_BEFORE_SUBMIT' })
        ? 'CANCELLED_BEFORE_SUBMIT' : 'RECOVERY_REQUIRED'
    }
    let payload: unknown
    try {
      payload = await host.transport.submit(wire, host.signal)
    } catch {
      return 'SUBMISSION_UNKNOWN'
    }
    const parsed = operationResponse.safeParse(payload)
    const prefix = 'projects/' + plan.projectId + '/operations/'
    if (!parsed.success || !parsed.data.name.startsWith(prefix)) return 'SUBMISSION_UNKNOWN'
    const operation = operationIdSchema.safeParse(parsed.data.name.slice(prefix.length))
    if (!operation.success) return 'SUBMISSION_UNKNOWN'
    return await append(host, { ...envelope, kind: 'operation', operationId: operation.data })
      ? 'REMOTE_PENDING' : 'SUBMISSION_UNKNOWN'
  })
}

function requireEntry(
  plan: ReturnType<typeof planImageExport>, caller: z.infer<typeof intentSpec>, journal: Map<string, JournalEntry>,
) {
  const entry = journal.get(caller.requestId)
  if (!entry || entry.intent.parameterSha256 !== plan.parameterSha256 ||
    entry.intent.scopeSha256 !== scopeSha256(plan, caller.principal, caller.sessionId)) {
    throw new ExportContractError('AUTHORIZATION_DENIED')
  }
  return entry
}

export type ArtifactCheckpoint = {
  requestId: string
  operationId: string
  published: boolean
  preparedReceiptSha256: string | undefined
  selectObject(objectSha256: string): Promise<'MATCH' | 'MISMATCH' | 'RECOVERY_REQUIRED'>
  prepareReceipt(receiptSha256: string): Promise<boolean>
  publishReceipt(receiptSha256: string): Promise<boolean>
}

export function useSuccessfulExport<T>(
  host: ImageExportRecoveryHost, input: unknown,
  use: (plan: ReturnType<typeof planImageExport>, checkpoint: ArtifactCheckpoint) => Promise<T>,
) {
  return withJournal(host, async (caller, journal) => {
    const plan = planImageExport(input, host.catalog)
    const entry = requireEntry(plan, caller, journal)
    if (entry.status !== 'REMOTE_SUCCEEDED' || !entry.operationId) return 'REMOTE_NOT_COLLECTIBLE' as const
    const envelope = { version: 1, requestId: caller.requestId } as const
    return use(plan, {
      requestId: caller.requestId, operationId: entry.operationId, published: Boolean(entry.receiptSha256),
      preparedReceiptSha256: entry.preparedReceiptSha256,
      async selectObject(objectSha256) {
        if (entry.objectSha256) return entry.objectSha256 === objectSha256 ? 'MATCH' : 'MISMATCH'
        return await append(host, { ...envelope, kind: 'artifact-selected', objectSha256 }) ? 'MATCH' : 'RECOVERY_REQUIRED'
      },
      async prepareReceipt(receiptSha256) {
        if (entry.preparedReceiptSha256) return entry.preparedReceiptSha256 === receiptSha256
        return append(host, { ...envelope, kind: 'artifact-prepared', receiptSha256 })
      },
      publishReceipt: receiptSha256 => append(host, { ...envelope, kind: 'artifact-published', receiptSha256 }),
    })
  })
}

function observeExport(host: ImageExportRecoveryHost, input: unknown, cancel: boolean): Promise<ImageExportRecoveryStatus> {
  return withJournal(host, async (caller, journal) => {
    const plan = planImageExport(input, host.catalog)
    const entry = requireEntry(plan, caller, journal)
    if (terminalSchema.safeParse(entry.status).success) return entry.status
    if (!entry.operationId) return 'RECOVERY_REQUIRED'
    const unknown = entry.cancelRequested ? 'CANCEL_REQUESTED_UNCONFIRMED' : 'REMOTE_STATE_UNKNOWN'
    if (isAborted(host.signal)) return unknown
    const operationName = 'projects/' + plan.projectId + '/operations/' + entry.operationId
    const envelope = { version: 1, requestId: caller.requestId } as const
    if (cancel) {
      if (entry.cancelRequested) return 'CANCEL_REQUESTED_UNCONFIRMED'
      if (!await append(host, { ...envelope, kind: 'cancel' })) return 'RECOVERY_REQUIRED'
      if (!isAborted(host.signal)) {
        try {
          await host.transport.cancel(operationName, host.signal)
        } catch {
          // An ambiguous cancellation must be checked by a later explicit GET.
        }
      }
      return 'CANCEL_REQUESTED_UNCONFIRMED'
    }
    let payload: unknown
    try {
      payload = await host.transport.get(operationName, host.signal)
    } catch {
      return unknown
    }
    const status = observeOperation(payload, operationName, entry.cancelRequested)
    const terminal = terminalSchema.safeParse(status)
    if (!terminal.success) return status
    return await append(host, { ...envelope, kind: 'settled', status: terminal.data }) ? status : unknown
  })
}

/**
 * Read the recorded operation using GET and checkpoint a matched terminal status.
 * @param host - currently authorized capabilities for the original actor and Session.
 * @param input - original template request.
 * @returns a safe status. A missing operation identity requires recovery outside this API.
 */
export function reconcileImageExport(host: ImageExportRecoveryHost, input: unknown): Promise<ImageExportRecoveryStatus> {
  return observeExport(host, input, false)
}

/**
 * Checkpoint a cancellation intent before requesting cancellation once.
 * @param host - currently authorized capabilities for the original actor and Session.
 * @param input - original template request.
 * @returns a safe status. A new request remains unconfirmed pending a later GET.
 */
export function cancelImageExport(host: ImageExportRecoveryHost, input: unknown): Promise<ImageExportRecoveryStatus> {
  return observeExport(host, input, true)
}

/** Host-only selection receipts. Only the verified snapshot enters the durable inbox. */
import { randomUUID } from 'node:crypto'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { RemoteError, type Principal } from '@deepseek-ai/dsh-typert-protocol'
import type { SessionPromptValue, SessionRequestId } from './types.ts'

interface Receipt {
  owner: string
  expiresAt: number
  snapshot: string
  read: () => Promise<string>
  reservation?: { requestId: SessionRequestId; batch: string; result: Promise<SessionPromptValue>; consumed: boolean }
}

function invalid(): never {
  throw new RemoteError('session/attachment-invalid', 'Refresh the preview and attach the selection again.', {
    reason: 'SELECTION_INVALID',
  })
}

const owner = (sessionId: SessionId, principal?: Principal) => JSON.stringify([sessionId, principal ?? { kind: 'owner' }])

/** Bounded, process-local capabilities. A restart invalidates outstanding drafts. */
export class SelectionReceipts {
  private readonly receipts = new Map<string, Receipt>()

  /** Issue only from a trusted preview provider that reopens the authorized files on every read.
   * @param sessionId - Session that owns the draft.
   * @param principal - Authenticated caller, or the local owner when omitted.
   * @param read - Reopens the authorized selection and returns its serialized snapshot.
   * @returns The opaque receipt and its expiry in milliseconds since the epoch.
   */
  async issue(
    sessionId: SessionId, principal: Principal | undefined, read: () => Promise<string>,
  ): Promise<{ nonce: string; expiresAt: number }> {
    const snapshot = await read()
    const now = Date.now()
    for (const [id, item] of this.receipts) {
      if (item.expiresAt <= now) this.receipts.delete(id)
    }
    if (this.receipts.size >= 1024 || Buffer.byteLength(snapshot) > 8192) invalid()
    const nonce = randomUUID()
    const expiresAt = now + 300_000
    this.receipts.set(nonce, { owner: owner(sessionId, principal), expiresAt, snapshot, read })
    return { nonce, expiresAt }
  }

  /** Reserve the whole batch before yielding. Concurrent identical retries share the actual admission result.
   * @param sessionId - Session that owns the draft.
   * @param principal - Caller claiming the receipts.
   * @param requestId - Idempotency key for this submission.
   * @param nonces - Ordered selection receipts.
   * @param admit - Enqueues the prompt after verifying the reserved snapshots.
   * @returns The shared prompt admission result.
   */
  async submit(sessionId: SessionId, principal: Principal | undefined, requestId: SessionRequestId,
    nonces: string[], admit: (verify: () => Promise<string[]>) => Promise<SessionPromptValue>): Promise<SessionPromptValue> {
    if (!requestId || !nonces.length || nonces.length > 4 || new Set(nonces).size !== nonces.length) invalid()
    const batch = JSON.stringify(nonces)
    const entries = nonces.map((nonce) => {
      const entry = this.receipts.get(nonce)
      if (!entry || entry.owner !== owner(sessionId, principal) || entry.expiresAt <= Date.now()) invalid()
      return entry
    })
    const prior = entries[0]?.reservation
    if (prior) {
      if (prior.requestId !== requestId || prior.batch !== batch) invalid()
      return prior.consumed ? { accepted: true } : prior.result
    }
    if (entries.some(entry => entry.reservation)) invalid()
    const verify = async () => {
      for (const entry of entries) {
        try {
          if (await entry.read() !== entry.snapshot) invalid()
        } catch { invalid() }
      }
      if (entries.some(entry => entry.expiresAt <= Date.now())) invalid()
      return entries.map(entry => entry.snapshot)
    }
    const result = Promise.resolve().then(() => admit(verify))
    const reservation = { requestId, batch, result, consumed: false }
    for (const entry of entries) entry.reservation = reservation
    try {
      const accepted = await result
      reservation.consumed = true
      return accepted
    } catch (error) {
      for (const entry of entries) delete entry.reservation
      throw error
    }
  }
}

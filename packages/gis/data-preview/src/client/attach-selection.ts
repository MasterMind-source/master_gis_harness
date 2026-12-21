/** Add a Host-issued selection receipt to the draft after the user's confirmation. */
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { selectionFailure } from '../selection-errors.ts'
import type { SelectionAttachResult, SelectionIntent, SelectionResult } from '../types.ts'

/** An explicit attachment action for a preview in the current Session. */
export type AttachSelection = (
  sessionId: SessionId, intent: SelectionIntent, label: string, signal: AbortSignal,
) => Promise<SelectionAttachResult>

type MintSelection = (id: SessionId, intent: SelectionIntent, signal: AbortSignal) => Promise<RemoteResult<SelectionResult>>
type AddToDraft = (id: SessionId, label: string, nonce: string) => boolean

/**
 * Create an action that attaches a valid selection receipt to the draft.
 * @param mint - The existing authenticated receipt issuer.
 * @param addToDraft - Resolve the composer callback for the current Client.
 * @returns A callback that passes the original nonce to the same Session's draft.
 */
export function selectionAttacher(mint: MintSelection, addToDraft: () => AddToDraft | undefined): AttachSelection {
  return async (sessionId, intent, label, signal) => {
    const cancelled = () => signal.aborted
    if (cancelled()) return { ok: false, code: 'STALE' }
    const add = addToDraft()
    if (!add) return { ok: false, code: 'UNAVAILABLE' }
    try {
      const reply = await mint(sessionId, intent, signal)
      if (cancelled()) return { ok: false, code: 'STALE' }
      if (!reply.ok) return { ok: false, code: selectionFailure(reply.error.code) }
      const receipt = reply.value
      if (!receipt.ok) return { ok: false, code: selectionFailure(receipt.code) }
      if (receipt.expiresAt <= Date.now()) return { ok: false, code: 'EXPIRED' }
      return add(sessionId, label, receipt.nonce)
        ? { ok: true, expiresAt: receipt.expiresAt }
        : { ok: false, code: 'SESSION_DENIED' }
    } catch (_operationError) {
      return { ok: false, code: 'UNAVAILABLE' }
    }
  }
}

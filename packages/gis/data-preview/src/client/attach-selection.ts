/** Add a Host-issued selection receipt to the draft after the user's confirmation. */
import type { DraftAttachmentId, InputActions, InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { selectionFailure } from '../selection-errors.ts'
import type { SelectionAttachResult, SelectionIntent, SelectionResult } from '../types.ts'

type Attached = Extract<SelectionAttachResult, { ok: true }> & { attachmentId?: DraftAttachmentId }
type Outcome = Attached | Extract<SelectionAttachResult, { ok: false }> | { ok: false; code: 'DRAFT_CHANGED'; message: string }
type FollowUp = { text: string; previous?: Attached }

/** An explicit attachment or editable question for the current Session. */
export type AttachSelection = (
  sessionId: SessionId, intent: SelectionIntent, label: string, signal: AbortSignal, question?: FollowUp,
) => Promise<Outcome>

type MintSelection = (id: SessionId, intent: SelectionIntent, signal: AbortSignal) => Promise<RemoteResult<SelectionResult>>
type AddToDraft = (id: SessionId, label: string, nonce: string) => boolean
type Composer = {
  conflict: string
  actions: Pick<InputActions, 'captureInsertion' | 'insertText' | 'removeAttachment'>
  read: () => Pick<InputState, 'draft' | 'draftRev' | 'phase' | 'attachmentIds'>
}

/**
 * Bind receipt delivery to the Session owning the preview slot.
 * @param owner - Session whose composer supplied the actions.
 * @param mint - Authenticated receipt issuer.
 * @param addToDraft - Resolve the current attachment callback.
 * @param composer - Live draft and guarded text actions for editable suggestions.
 * @returns A callback that keeps the nonce between Host and composer.
 */
export function selectionAttacher(owner: SessionId, mint: MintSelection, addToDraft: () => AddToDraft | undefined,
  composer?: Composer): AttachSelection {
  return async (sessionId, intent, label, signal, question) => {
    if (sessionId !== owner) return { ok: false, code: 'SESSION_DENIED' }
    const cancelled = () => signal.aborted
    if (cancelled()) return { ok: false, code: 'STALE' }
    try {
      if (!addToDraft() || (question && !composer)) return { ok: false, code: 'UNAVAILABLE' }
      const span = question && composer?.actions.captureInsertion()
      const previous = question?.previous
      const canInsert = () => {
        const input = composer?.read()
        return input && span && input.draft === '' && input.phase === 'plain' && span.start === 0 && span.end === 0
          && input.draftRev === span.draftRev && input.attachmentIds.every(id => id === previous?.attachmentId)
      }
      const changed = { ok: false, code: 'DRAFT_CHANGED', message: composer?.conflict ?? '' } as const
      if (question && !canInsert()) return changed
      if (question && previous?.attachmentId && composer?.read().attachmentIds.includes(previous.attachmentId)) {
        if (previous.expiresAt <= Date.now()) return { ok: false, code: 'EXPIRED' }
        return span && composer.actions.insertText(question.text, span) ? previous : changed
      }

      const reply = await mint(sessionId, intent, signal)
      if (cancelled()) return { ok: false, code: 'STALE' }
      if (!reply.ok) return { ok: false, code: selectionFailure(reply.error.code) }
      const receipt = reply.value
      if (!receipt.ok) return { ok: false, code: selectionFailure(receipt.code) }
      if (receipt.expiresAt <= Date.now()) return { ok: false, code: 'EXPIRED' }
      const add = addToDraft()
      if (!add) return { ok: false, code: 'SESSION_DENIED' }
      if (question && !canInsert()) return changed
      const { nonce, ...result } = receipt
      if (!add(owner, label, nonce)) return { ok: false, code: 'SESSION_DENIED' }
      const attachmentId = composer?.read().attachmentIds.at(-1)
      if (question && span && composer && !composer.actions.insertText(question.text, span)) {
        if (attachmentId) composer.actions.removeAttachment(attachmentId)
        return changed
      }
      return attachmentId ? { ...result, attachmentId } : result
    } catch (_operationError) {
      return { ok: false, code: 'UNAVAILABLE' }
    }
  }
}

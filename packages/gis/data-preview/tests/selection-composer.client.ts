import { Context } from '@deepseek-ai/cordis'
import { expect } from 'vitest'
import { ConversationController } from '../../../client/ui-conversation/src/client/service.ts'
import type { SelectionComposer } from './selection-composer.d.ts'

/** Attach the receipt and send the draft through the real Client composer. */
export const compose: SelectionComposer = async (sessionId, file, nonce, prompt) => {
  const client = new Context()
  try {
    const ids: string[] = []
    const session = {
      sessionId, getSnapshot: () => ({ subagent: null }), beginSubmission: () => ({ requestId: 'send' }),
      prompt: async (content: never, mode: 'queue', _: AbortSignal, requestId: never) =>
        ({ ok: true, value: await prompt({ content, mode, requestId, sessionId }) }),
    }
    client.provide('sessions', { binding: () => ({ session, ctx: client }) } as never)
    const conversation = new ConversationController(client, {
      input: { for: () => ({ addAttachments: (items: string[]) => Boolean(ids.push(...items)) }) } as never,
      blocks: {} as never, maxConcurrentFileUploads: 1,
    })
    expect(conversation.attachSelection(sessionId, file, nonce)).toBe(true)
    await conversation.sendSession(session as never, 'inspect', ids as never, 'queue')
  } finally {
    await client.fiber.dispose()
  }
}

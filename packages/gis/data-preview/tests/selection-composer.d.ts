import type { SessionPromptRequest, SessionPromptValue } from '../../../api/session-controller/src/types.ts'

/** The test composer reaches the Host through the ordinary Session prompt request. */
export type SelectionComposer = (
  sessionId: SessionPromptRequest['sessionId'],
  file: string,
  nonce: string,
  prompt: (request: SessionPromptRequest) => Promise<SessionPromptValue>,
) => Promise<void>

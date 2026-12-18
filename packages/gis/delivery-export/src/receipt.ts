import { createHash } from 'node:crypto'
import { GisHarnessError, producerReceiptV1 } from '@deepseek-ai/dsh-gis-workbench-policy'
import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type {} from '@deepseek-ai/dsh-session-persistence'

/** Typed refusal with no filesystem paths in the tool response. */
export class ExportError extends GisHarnessError {
  /** @param code - stable delivery failure code. */
  constructor(code: string) {
    super(`GIS_DELIVERY_${code}: export refused, inspect Session receipts before retrying`, `GIS_DELIVERY_${code}`)
  }
}
/** @param code - refusal code. */
export function fail(code: string): never {
  throw new ExportError(code)
}
/** @param value - durable JSON. @returns Fields of a non-array object. */
export function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}
/** @param ctx - native host. @param scope - invoking Session. @param signal - operation deadline and cancellation.
 * @returns Bounded current Session receipt lookup, with a freshness check for publication.
 */
export async function receipts(ctx: Context, scope: WorkspaceFileScope, signal: AbortSignal) {
  const store = ctx.sessionPersistence
  const { sessionId, workspaceRoot } = scope
  const initial = await store.stat(sessionId, { signal })
  if (
    !initial ||
    initial.header.id !== sessionId ||
    initial.header.cwd !== workspaceRoot ||
    initial.sizeBytes === undefined ||
    initial.sizeBytes > 16 * 2 ** 20 ||
    (initial.eventCount ?? 0) > 20000
  )
    fail('SESSION')
  const handle = await store.open(sessionId, 'read', { signal })
  try {
    if (handle.header.id !== sessionId || handle.header.cwd !== workspaceRoot) fail('SESSION')
    const { events } = await handle.read(0, 20001, { signal })
    if (events.length > 20000 || Buffer.byteLength(JSON.stringify(events)) > 16 * 2 ** 20) fail('SESSION_LIMIT')
    const current = async () => {
      const stat = await store.stat(sessionId, { signal })
      if (!stat || stat.revision !== initial.revision || stat.header.cwd !== workspaceRoot || stat.header.id !== sessionId) {
        fail('SESSION_CHANGED')
      }
    }
    await current()
    return {
      get: (id: string) => producerReceiptV1(events, id, sessionId, fail),
      revision: createHash('sha256').update(initial.revision).digest('hex'),
      current,
    }
  } finally {
    await handle.close()
  }
}

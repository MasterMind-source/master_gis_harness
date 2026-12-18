/** Hash-matched source identity from native persisted Tool call/result pairs. */
import { auditedProducer, producerReceipt } from '@deepseek-ai/dsh-gis-workbench-policy'
import { isAbsolute, relative } from 'node:path'
import { z } from 'zod'
import type { PreviewSource, RecordedArtifact } from './types.ts'

const outputRecord = z.object({
  tool: z.string(), output: z.object({ path: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/) }),
  qc: z.unknown().optional(),
})

class InvalidReceipt extends Error {}

/**
 * Collect previewable files from the current Session.
 * @param events - Bounded persisted events.
 * @param sessionId - Native Session identity.
 * @returns Hash-bearing preview candidates from unique, audited call/result pairs.
 */
export function recordedArtifacts(events: readonly unknown[], sessionId: string): RecordedArtifact[] {
  const pairs = new Map<string, unknown[]>()
  for (const raw of events) {
    if (!raw || typeof raw !== 'object') continue
    const event = raw as { type?: string; data?: { callId?: string; message?: { toolCallId?: string } } }
    const id = event.type === 'tool/call' ? event.data?.callId :
      event.type === 'tool/result' ? event.data?.message?.toolCallId : undefined
    if (typeof id !== 'string') continue
    const pair = pairs.get(id) ?? []
    pair.push(raw)
    pairs.set(id, pair)
  }
  const artifacts: RecordedArtifact[] = []
  for (const [callId, pair] of pairs) {
    try {
      const receipt = producerReceipt(pair, callId, sessionId, (code) => { throw new InvalidReceipt(code) })
      const producer = auditedProducer(receipt.tool)
      if (!producer?.permissions.includes('preview')) continue
      const parsed = outputRecord.safeParse(receipt)
      if (!parsed.success) continue
      const { tool, output, qc } = parsed.data
      if (receipt.composite && !/\.(gpkg|tif)$/i.test(output.path)) continue
      const summary = qc ? JSON.stringify(qc) : null
      artifacts.push({ sessionId, callId, tool, path: output.path, recordedHash: output.sha256, trusted: true,
        qc: summary && summary.length <= 8192 ? summary : null })
      if (artifacts.length >= 64) break
    } catch (error) {
      if (!(error instanceof InvalidReceipt)) throw error
    }
  }
  return artifacts
}
/** Source identity is derived only from hash-matched persisted native pairs.
 * @param events - bounded native event records.
 * @param sessionId - source identity.
 * @param path - actual absolute snapshot path.
 * @param sha256 - actual current bytes.
 * @param cwd - Original Session directory for relative producer paths.
 * @returns verified call identity, or explicit null fields.
 */
export function recordedSource(
  events: readonly unknown[], sessionId: string, path: string, sha256: string, cwd?: string,
): PreviewSource {
  const local = cwd && isAbsolute(cwd) && isAbsolute(path) ? relative(cwd, path) : undefined
  const contained = local && !isAbsolute(local) && !local.split(/[\\/]/).includes('..') ? local : undefined
  const item = recordedArtifacts(events, sessionId).findLast(item => item.trusted &&
    (item.path === path || item.path === contained) && item.recordedHash === sha256)
  return { sessionId, callId: item?.callId ?? null, qc: item?.qc ?? null, recordedHash: item?.recordedHash ?? null, verified: !!item }
}

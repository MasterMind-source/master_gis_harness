/** Hash-matched source identity from native persisted Tool call/result pairs. */
import { z } from 'zod'
import type { PreviewSource, RecordedArtifact } from './types.ts'

const textPart = z.object({ type: z.literal('text'), text: z.string() })
const outputRecord = z.object({
  success: z.literal(true), tool: z.string(), sessionId: z.string().optional(), callId: z.string().optional(),
  output: z.object({ path: z.string(), sha256: z.string().optional() }), qc: z.unknown().optional(),
})

/** Extract bounded spatial Tool results, preserving mismatched source identity as explicitly untrusted.
 * @param events - bounded persisted events, not a transcript summary.
 * @param sessionId - native Session identity owning these events.
 * @returns candidates from successful structured Tool results, never ordinary files.
 */
export function recordedArtifacts(events: readonly unknown[], sessionId: string): RecordedArtifact[] {
  const calls = new Map<string, string>()
  const tools = ['vector.buffer', 'vector.reproject', 'vector.clip', 'spatial.count_intersections', 'map.export_layout', 'map.create_style', 'map.produce', 'gis.artifact.ingest']
  const artifacts: RecordedArtifact[] = []
  const seen = new Set<string>()
  for (const raw of events) {
    if (!raw || typeof raw !== 'object') continue
    const event = raw as {
      type?: string
      data?: { callId?: string; name?: string; message?: { toolCallId?: string; content?: unknown; isError?: boolean } }
    }
    const data = event.data
    if (event.type === 'tool/call' && typeof data?.name === 'string' && tools.includes(data.name) && typeof data.callId === 'string') {
      calls.set(data.callId, data.name)
    }
    const message = data?.message
    if (event.type !== 'tool/result' || !message || !Array.isArray(message.content)) continue
    for (const part of message.content) {
      const text = textPart.safeParse(part)
      if (!text.success) continue
      try {
        const raw: unknown = JSON.parse(text.data.text)
        const parsed = outputRecord.safeParse(raw)
        if (!parsed.success || !tools.includes(parsed.data.tool) || typeof message.toolCallId !== 'string') continue
        const value = parsed.data
        const hash = typeof value.output.sha256 === 'string' && /^[a-f0-9]{64}$/.test(value.output.sha256) ? value.output.sha256 : null
        const identity = JSON.stringify([sessionId, message.toolCallId, value.output.path, hash])
        if (seen.has(identity)) continue
        seen.add(identity)
        const qc = value.qc ? JSON.stringify(value.qc) : null
        artifacts.push({ sessionId, callId: message.toolCallId, tool: value.tool, path: value.output.path, recordedHash: hash,
          trusted: !message.isError && value.sessionId === sessionId && value.callId === message.toolCallId
            && calls.get(message.toolCallId) === value.tool && hash !== null,
          qc: qc && qc.length <= 8192 ? qc : null })
        if (artifacts.length >= 64) return artifacts
      } catch (_invalidResult) { /* Non-JSON Tool output is not an artifact source. */ }
    }
  }
  return artifacts
}
/** Source identity is derived only from hash-matched persisted native pairs.
 * @param events - bounded native event records.
 * @param sessionId - source identity.
 * @param path - actual absolute snapshot path.
 * @param sha256 - actual current bytes.
 * @returns verified call identity, or explicit null fields.
 */
export function recordedSource(
  events: readonly unknown[], sessionId: string, path: string, sha256: string,
): PreviewSource {
  const item = recordedArtifacts(events, sessionId).findLast(item => item.trusted && item.path === path && item.recordedHash === sha256)
  return { sessionId, callId: item?.callId ?? null, qc: item?.qc ?? null, recordedHash: item?.recordedHash ?? null, verified: !!item }
}

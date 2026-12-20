/** Session receipt lookup and delivery checks for completed Host workflow runs. */
import {
  verifyDagReceiptBundle, type DagReceiptArtifact, type DagReceiptBundle, type DagReceiptStep, type DagStepVerifier,
} from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { GisHarnessError, producerReceipt } from '@deepseek-ai/dsh-gis-workbench-policy'
import type { Context } from '@deepseek-ai/cordis'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type {} from '@deepseek-ai/dsh-session-persistence'

/** Typed refusal with no filesystem paths in the tool response. */
export class ExportError extends GisHarnessError {
  /** @param code - Stable delivery failure code. @param action - Safe next step shown to the caller. */
  constructor(code: string, action = 'inspect Session receipts before retrying') {
    super(`GIS_DELIVERY_${code}: export refused, ${action}`, `GIS_DELIVERY_${code}`)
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
      get: (id: string) => producerReceipt(events, id, sessionId, fail),
      revision: createHash('sha256').update(initial.revision).digest('hex'),
      current,
    }
  } finally {
    await handle.close()
  }
}

/** Stream the actual bytes of an authorized, pinned delivery source.
 * @param artifact - Recorded file locator and digest.
 * @param step - Producer identity for selecting the source.
 * @param signal - Caller lifetime.
 * @returns Chunks from the same file snapshot that delivery will use. The reader owns descriptor cleanup.
 */
export type ReadDagArtifact<S extends DagReceiptStep> = (
  artifact: DagReceiptArtifact, step: Readonly<S>, signal: AbortSignal,
) => AsyncIterable<Uint8Array>

/** Recheck every recorded artifact against measured delivery bytes.
 * @param bundle - Authorized Host export for a completed run.
 * @param verifyStep - Scheduler verifyStepReceipt implementation.
 * @param readArtifact - Authorized reader for delivery sources pinned by the caller.
 * @param signal - Caller lifetime.
 * @returns The checked receipts and measured sizes. Invalid receipts or file mismatches reject the entire result.
 */
export async function verifyDagDelivery<S extends DagReceiptStep>(
  bundle: DagReceiptBundle<S>, verifyStep: DagStepVerifier<S>, readArtifact: ReadDagArtifact<S>, signal: AbortSignal,
): ReturnType<typeof measureDagDelivery<S>> {
  return measureDagDelivery(verifyDagReceiptBundle(bundle, verifyStep, signal), readArtifact, signal)
}

async function measureDagDelivery<S extends DagReceiptStep>(
  checked: DagReceiptBundle<S> & { state: 'completed' }, readArtifact: ReadDagArtifact<S>, signal: AbortSignal,
  includes?: (artifact: DagReceiptArtifact, step: S) => boolean,
) {
  const artifacts: { receiptDigest: string; path: string; sha256: string; sizeBytes: number }[] = []
  for (const step of checked.receipts) {
    for (const artifact of step.outputArtifacts) {
      signal.throwIfAborted()
      if (includes && !includes(artifact, step)) continue
      const hash = createHash('sha256')
      let sizeBytes = 0
      const mismatch = () => new ExportError('DAG_ARTIFACT_MISMATCH', 'compare the delivery bytes with the workflow receipt')
      for await (const bytes of readArtifact({ ...artifact }, step, signal)) {
        signal.throwIfAborted()
        sizeBytes += bytes.byteLength
        if (!Number.isSafeInteger(sizeBytes) || (artifact.sizeBytes !== null && sizeBytes > artifact.sizeBytes)) throw mismatch()
        hash.update(bytes)
      }
      signal.throwIfAborted()
      if (hash.digest('hex') !== artifact.sha256 || (artifact.sizeBytes !== null && sizeBytes !== artifact.sizeBytes)) throw mismatch()
      artifacts.push({ receiptDigest: step.receiptDigest, path: artifact.path, sha256: artifact.sha256, sizeBytes })
    }
  }
  return { bundle: checked, artifacts }
}

/** Verify a Host run for delivery and provide a freshness check before publication.
 * @param host - Host workflow service. Its export method authorizes Session ownership against the run.
 * @param sessionId - Invoking Session identity from the workspace grant.
 * @param runId - Selected workflow run.
 * @param verifyStep - Scheduler verifyStepReceipt implementation.
 * @param readArtifact - Authorized reader for delivery sources pinned by the caller.
 * @param signal - Caller lifetime.
 * @returns Checked evidence and a current() guard for the same pinned inputs. Caller owns publication and file freshness.
 */
export async function verifyDagRunDelivery<S extends DagReceiptStep, SessionId extends string>(
  host: { exportRunReceipts(sessionId: SessionId, runId: string): DagReceiptBundle<S> },
  sessionId: SessionId, runId: string, verifyStep: DagStepVerifier<S>, readArtifact: ReadDagArtifact<S>, signal: AbortSignal,
): Promise<Awaited<ReturnType<typeof measureDagDelivery<S>>> & { current: () => void }> {
  const prepared = prepareDagRunDelivery(host, sessionId, runId, verifyStep, signal)
  const verified = await prepared.measure(readArtifact, signal)
  prepared.current()
  return { ...verified, current: prepared.current }
}

/** Check the Host ledger before staging workspace inputs and retain its publication guard.
 * @param host - Workflow service authorizing the run for the Session.
 * @param sessionId - Owning Session identity.
 * @param runId - Selected workflow run.
 * @param verifyStep - Scheduler verifier.
 * @param signal - Caller lifetime.
 * @returns Completed receipts, a streaming byte check and a freshness guard.
 */
export function prepareDagRunDelivery<S extends DagReceiptStep, SessionId extends string>(
  host: { exportRunReceipts(sessionId: SessionId, runId: string): DagReceiptBundle<S> },
  sessionId: SessionId, runId: string, verifyStep: DagStepVerifier<S>, signal: AbortSignal,
) {
  const load = () => {
    signal.throwIfAborted()
    const bundle = host.exportRunReceipts(sessionId, runId)
    if (bundle.runId !== runId) throw new ExportError('DAG_RUN_CHANGED', 'reload the workflow receipts')
    return verifyDagReceiptBundle(bundle, verifyStep, signal)
  }
  const bundle = load()
  const { workflowId, revision, dagDigest, receipts } = bundle
  const expectedDigests = receipts.map(step => step.receiptDigest)
  const current = () => {
    const latest = load()
    if (latest.workflowId !== workflowId || latest.revision !== revision || latest.dagDigest !== dagDigest
      || !isDeepStrictEqual(latest.dagDefinition, bundle.dagDefinition) || latest.receipts.length !== expectedDigests.length
      || latest.receipts.some((step, index) => step.receiptDigest !== expectedDigests[index])) {
      throw new ExportError('DAG_RUN_CHANGED', 'reload the workflow receipts')
    }
  }
  return {
    bundle, current,
    measure: (readArtifact: ReadDagArtifact<S>, active: AbortSignal, includes?: (artifact: DagReceiptArtifact, step: S) => boolean) =>
      measureDagDelivery(bundle, readArtifact, active, includes),
  }
}

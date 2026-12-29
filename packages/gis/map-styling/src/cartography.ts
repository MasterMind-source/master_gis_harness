/** Sandboxed cartography jobs and verified artifact receipts shared with print layouts. */
import { prepareCartographyOutput } from '@deepseek-ai/dsh-gis-map-statistics'
import { SandboxError, withSandbox, type Sandbox, type SandboxSpec } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { fileURLToPath } from 'node:url'
import type { ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'

export { prepareCartographyOutput }

export const text = { type: 'string', required: true } as const
export const number = { type: 'number', required: true } as const
export const integer = { type: 'integer', required: true } as const
export const runDirectory = /^runs\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u
export const digestPattern = /^[a-f0-9]{64}$/u
export const workspaceFile = /^(?:[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,79}\/){0,6}[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,119}$/u

/** @param properties - Declared fields.
 * @returns Closed object schema for tool inputs and results.
 */
export function object<const P extends ParameterSchemaSpec>(properties: P) {
  return { type: 'object', additionalProperties: false, properties } as const
}

/** Cartography request or backend failure with a stable diagnostic code. */
export class CartographyError extends Error {
  constructor(readonly code: string, message: string, options?: ErrorOptions) {
    super(code + ': ' + message, options)
  }
}

/** Identify uncertain cartography publication or cleanup.
 * @param error - Failure escaping a cartography job.
 * @returns Whether an operator must inspect the previous job before reuse.
 */
export function cartographyRequiresInspection(error: unknown): boolean {
  return SandboxError.requiresInspection(error)
}

/** QGIS XML policy module passed as an immutable resource to layout workers. */
export const cartographyXmlPolicy = fileURLToPath(new URL('./safe_xml.py', import.meta.url))

/** Pinned backend and per-call resource limits. */
export interface CartographyRuntime {
  /** Absolute system Python path for the PyQGIS worker. */
  python?: string
  /** Absolute installation prefix for the QGIS runtime. */
  qgisPrefix: string
  /** Required version reported by the QGIS runtime. */
  qgisVersion: string
  /** Maximum job duration in milliseconds. */
  timeoutMs: number
  /** Worker memory limit in bytes. */
  memoryBytes: number
  /** Combined byte limit for published artifacts. */
  maxOutputBytes: number
}

/** Reject unsupported PyQGIS paths and resource limits at load time.
 * @param runtime - Deployment runtime and limits.
 * @returns The validated deployment configuration.
 */
export function validateCartographyRuntime<T extends CartographyRuntime>(runtime: T): T {
  if (!/^\/(?:[A-Za-z0-9_-][\w.-]*(?:\/[A-Za-z0-9_-][\w.-]*)*)$/u.test(runtime.qgisPrefix)
    || !/^[\w.-]{1,80}$/u.test(runtime.qgisVersion)
    || (runtime.python !== undefined && !/^\/usr\/bin\/python3(?:\.\d+)?$/u.test(runtime.python))
    || !Number.isSafeInteger(runtime.timeoutMs) || runtime.timeoutMs < 1 || runtime.timeoutMs > 180000
    || !Number.isSafeInteger(runtime.memoryBytes) || runtime.memoryBytes < 2 ** 30 || runtime.memoryBytes > 4 * 2 ** 30
    || !Number.isSafeInteger(runtime.maxOutputBytes) || runtime.maxOutputBytes < 4096 || runtime.maxOutputBytes > 64 * 2 ** 20) {
    throw new CartographyError('CONFIG', 'Configure the pinned system PyQGIS runtime and bounded worker limits.')
  }
  return runtime
}

type Artifact = { path: string; sha256: string; sizeBytes: number; mediaType: string }
type Call = { sessionId: string; callId: string; plugin: string; tool: string }
type Fact = readonly [name: string, value: string | number | boolean, unit: string, definition: string, sha256?: string]

/** Bind each measurement to its readback digest and issuing call.
 * @param call - Authenticated call and producer IDs.
 * @param output - Artifact path, bytes, and SHA-256 confirmed by sandbox readback.
 * @param facts - Measurements parsed from the checked artifact.
 * @returns GIS v2 result metadata and delivery card.
 */
export function cartographyReceipt(call: Call, output: Artifact, facts: readonly Fact[]): Call & {
  output: Artifact
  success: true
  pluginVersion: string
  receiptVersion: 'gis.receipt.v2'
  execution: { state: 'completed'; exitCode: number }
  qc: { status: 'PASSED'; readbackPassed: true }
  verifiedFacts: {
    name: string
    value: Fact[1]
    unit: string
    definition: string
    formulaVersion: string
    sourceField: string
    readbackHash: string
  }[]
  deliveryCard: string
} {
  const verifiedFacts = facts.map(([name, value, unit, definition, sha256]) => ({
    name, value, unit, definition, formulaVersion: '1', sourceField: name, readbackHash: sha256 ?? output.sha256,
  }))
  return {
    ...call, output, success: true as const, pluginVersion: '1.0.0', receiptVersion: 'gis.receipt.v2' as const,
    execution: { state: 'completed' as const, exitCode: 0 },
    qc: { status: 'PASSED' as const, readbackPassed: true as const },
    verifiedFacts, deliveryCard: verifiedFacts.map(fact => `${fact.name}=${fact.value} ${fact.unit} (${fact.definition})`).join('\n'),
  }
}

const fact = object({
  name: text, value: { oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }], required: true },
  unit: text, definition: text, formulaVersion: text, sourceField: text, readbackHash: text,
})

/** Common typed result fields for the public cartography tools. */
export const cartographyReceiptFields = {
  success: { type: 'boolean', const: true, required: true },
  tool: text, plugin: text, pluginVersion: text, sessionId: text, callId: text,
  receiptVersion: { ...text, const: 'gis.receipt.v2' },
  output: { ...object({ path: text, sha256: text, sizeBytes: integer, mediaType: text }), required: true },
  execution: { ...object({ state: { ...text, const: 'completed' }, exitCode: integer }), required: true },
  qc: {
    ...object({ status: { ...text, const: 'PASSED' }, readbackPassed: { type: 'boolean', const: true, required: true } }),
    required: true,
  },
  verifiedFacts: { type: 'array', items: fact, required: true },
  deliveryCard: text,
} as const

/**
 * Decode worker stdout. Failures expose only the closed diagnostic rendered by the Host.
 * @param stdout - Bounded stdout from a worker that exited successfully.
 * @returns The decoded non-failure reply for operation-specific validation.
 */
export function parseCartographyReply(stdout: string): unknown {
  let reply: unknown
  try {
    reply = JSON.parse(stdout)
  } catch (_invalidJson) {
    // JSON parser errors may include stdout.
    throw new CartographyError('OUTPUT_QC_FAILED', 'The cartography worker returned invalid JSON.')
  }
  if (reply && typeof reply === 'object' && ('error' in reply || ('success' in reply && reply.success === false))) {
    throw SandboxError.fromDiagnostic('error' in reply ? reply.error : undefined)
  }
  return reply
}

/** Run a bounded job with readback before publication.
 * @param spec - Approved worker, pinned input list, and optional new output destination.
 * @param request - Validated worker payload.
 * @param signal - Cancellation and deadline.
 * @param verify - Recheck Session authority and interpret the readback before publication.
 * @returns The verified result. Refused jobs discard staged outputs. Created parent directories can remain.
 */
export async function runCartographyJob<T>(
  spec: Omit<SandboxSpec, 'stdoutBytes'>,
  request: object,
  signal: AbortSignal,
  verify: (value: unknown, outputs: Awaited<ReturnType<Sandbox['run']>>['outputs'], inputs: Sandbox['inputs']) => T,
): Promise<T> {
  signal.throwIfAborted()
  using parent = spec.destination && prepareCartographyOutput(spec.root, spec.destination.path)
  return await withSandbox({
    ...spec, stdoutBytes: 64 * 1024,
    beforePublish() {
      spec.beforePublish?.()
      parent?.verify()
    },
  }, signal, async (job) => {
    await job.prepare('request.json', JSON.stringify(request))
    const { stdout, outputs } = await job.run({})
    const reply = parseCartographyReply(stdout)
    await job.readback()
    return verify(reply, outputs, job.inputs)
  })
}

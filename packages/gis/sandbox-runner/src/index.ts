/** Host transactions own admission, sandbox exit, readback and one exclusive commit. */
import { AsyncLocalStorage } from 'node:async_hooks'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { lstat, realpath, statfs, writeFile, type FileHandle } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import {
  ResourceBroker, SHARED_RAM_LIMIT_MIB, allowsScientificMemory, resolveSandboxBudget,
  type SandboxBudget, type ResourceBusy, type ResourceDenial, type ResourceEstimate, type WorkloadClass,
} from './resource-broker.ts'
import { resourceBrokerPath } from '@deepseek-ai/dsh-gis-sandbox-runner/hardware'
import { extensionPython } from './extension-files.ts'
import { nvidiaDeviceUuids } from './gpu-telemetry.ts'

export * from './resource-broker.ts'
export * as extensionIntegrity from './extension-integrity.ts'
export { assertExtensionKeyDomain, ReleaseError, trustDomain, type TrustDomain } from './extension-integrity.ts'
export * from './extension-manifest.ts'
export * as extensionFiles from './extension-files.ts'
export type { ExtensionPayloadFile } from './extension-files.ts'
export * from './extension-snapshot.ts'
export { extensionInvocation, extensionSchemas, parseContract as parseExtensionContract,
  type ExtensionInvocation } from './extension-invocation.ts'
export * from './extension-revocation.ts'
export {
  resourceBrokerPath, adviseHardware, hardwareGuidance, probeHardwareProfile, probeHardwareProfileAsync,
} from '@deepseek-ai/dsh-gis-sandbox-runner/hardware'
export type * from '@deepseek-ai/dsh-gis-sandbox-runner/hardware'

/** Validated files in one exclusive file or directory rename. */
export interface SandboxPublication {
  artifactPath: string
  stagedPath: string
  targetPath: string
  sha256: string
}

interface InputDigest {
  readonly sha256: string
  readonly sizeBytes: number
}

/** Approved workspace input bytes. A Zarr pin includes file digests keyed by relative member path. */
export interface WorkflowSandboxInput extends InputDigest {
  readonly kind: 'file' | 'zarr'
  readonly members?: Readonly<Record<string, InputDigest>>
}

/** Host approval and lifetime shared by all adapter calls for one workflow node. */
export interface WorkflowSandboxContext {
  readonly budget: {
    maxCpuThreads: number
    maxRamMiB: number
    maxWallClockSec: number
    allowGpu: boolean
  }
  readonly runId: string
  readonly signal: AbortSignal
  /** Workspace-relative inputs with approved bytes. Unlisted inputs use ordinary snapshot admission. */
  readonly expectedInputs?: Readonly<Record<string, WorkflowSandboxInput>>
  /** Persist the entire rename before returning the synchronous confirmation callback. */
  readonly beforeCommit?: (files: readonly SandboxPublication[]) => () => void
  /** Report the original workspace bytes before any worker consumes the frozen copy. */
  readonly onInputSnapshot?: (root: string, path: string, sha256: string, sizeBytes: number) => void
  /** Receive the pinned scientific image ID after a successful worker run. */
  readonly onImageDigest?: (digest: string) => void
}

const execution = new AsyncLocalStorage<WorkflowSandboxContext>()

/** Look up the approved digest for a path in the active workflow's workspace.
 * @param path - Workspace-relative source path.
 * @returns The approved input, or undefined outside approval for this path.
 */
export function workflowExpectedInput(path: string): WorkflowSandboxInput | undefined {
  const inputs = execution.getStore()?.expectedInputs
  return inputs && Object.hasOwn(inputs, path) ? inputs[path] : undefined
}

/** Limit nested GIS invocations to one approved node lifetime.
 * @param context - Trusted scheduler hooks and approved limits.
 * @param invoke - Tool pipeline to run under these limits.
 * @returns The pipeline result after all awaited work settles.
 */
export async function withWorkflowSandbox<T>(context: WorkflowSandboxContext, invoke: () => Promise<T>): Promise<T> {
  const lifetime = new AbortController()
  const timeout = Math.min(2_147_483_647, Math.floor(context.budget.maxWallClockSec * 1000))
  const signals = [context.signal, lifetime.signal, AbortSignal.timeout(timeout)]
  try {
    return await execution.run({ ...context, signal: AbortSignal.any(signals) }, invoke)
  } finally {
    lifetime.abort()
  }
}

/** Adapter sizing within the active workflow and host limits. */
export interface SandboxGovernance {
  broker?: ResourceBroker
  workload?: WorkloadClass
  runId?: string
  cpuThreads?: number
  gdalCacheMiB?: number
}

/** One approved snapshot frozen for every worker and readback in this transaction. */
export interface ExtensionSnapshotMount {
  /** Absolute Host path returned by the snapshot store for this ID. */
  readonly snapshotDirectory: string
  /** Lowercase SHA-256 from the approved descriptor. */
  readonly snapshot_id: string
  /** Ed25519 SPKI PEM pinned independently by the Host. */
  readonly publicKeyPem: string
  /** Optional additional pin on the exact signed manifest bytes. */
  readonly manifest_sha256?: string
}

/** All paths and program choices originate in the trusted adapter. */
export interface SandboxSpec extends SandboxBudget {
  governance?: SandboxGovernance
  root: string
  sourceRoot?: string
  /** Synchronous Host guard after output validation and immediately before the commit decision. */
  beforePublish?: () => void
  worker: string
  resources?: string[]
  deployment?: {
    kind: 'runtime' | 'approved' | 'deps' | 'wheels' | 'otb' | 'saga' | 'whitebox' | 'code'
    root: string
    files?: readonly string[]
    venv?: 'time-cube' | 'stat-pattern' | 'stat-regression'
  }
  checks?: Record<string, string>
  postgis?: { socket: string; port: number }
  workspace?: { paths: Record<string, string>; target?: string; invocation: 'job' | 'positional' | 'raster' }
  cwd?: 'input' | 'scratch'
  grassCrs?: string
  python?: string
  inputs: {
    path: string
    name: string
    maxBytes: number
    /** Expected SHA-256 for copied bytes or the directory inventory. A lone Shapefile pin cannot cover companions. */
    sha256?: string
    /** Optional expected total bytes, distinct from the admission limit. */
    sizeBytes?: number
    /** Stage an exact directory inventory. Requires the root sha256 and sizeBytes. */
    members?: Readonly<Record<string, InputDigest>>
    executable?: boolean
    exactBytes?: boolean
    sameMount?: boolean
  }[]
  inputBytes: number
  outputBytes: number
  stdoutBytes: number
  /** The sci profile requires the pinned local v9 image and selects OCI by default. */
  image?: 'gis-oci-cpu' | 'gis-oci-saga' | 'gis-oci-gpu' | 'sci'
  /** Stages the signed snapshot privately and mounts the verified payload read-only at /extension. */
  extensionSnapshot?: ExtensionSnapshotMount
  destination?: { path: string; directory: boolean; files: string[] }
}

interface Frozen {
  bytes: number
  sha256: string
  sourceSha256: string
  identity: { device: number; inode: number; byteSize: number; modifiedMs: number; changedMs: number }
}

interface Reply {
  imageDigest?: string
  stdout: string
  outputs: Record<string, { bytes: number; sha256: string; device: number; inode: number }>
}

/** A subsequent run reopens the first run's outputs read-only for independent QC. */
export interface Sandbox {
  /** Includes the workflow deadline and lease cancellation during adapter I/O. */
  readonly signal: AbortSignal
  input: string
  output: string
  inputs: Record<string, Frozen>
  /**
   * Add a derived input before the first worker starts.
   * @param name - Unused input filename.
   * @param content - Bytes or UTF-8 text included in the input budget.
   * @returns Resolves after the write and hash calculation.
   */
  prepare(name: string, content: string | Buffer): Promise<void>
  /**
   * @param request - JSON input sent to the worker.
   * @param args - Adapter-owned worker switches, empty by default.
   * @returns Captured stdout and verified output identities after worker exit.
   */
  run(request: object, args?: string[]): Promise<Reply>
  /** @returns Resolves after a separate read-only consumer verifies every staged byte. */
  readback(): Promise<void>
  /** @returns Recomputed SHA-256 values for the pinned originals, keyed by sandbox name. */
  sourceHashes(): Promise<Record<string, string>>
  /**
   * @param name - Unused filename from the declared output set.
   * @param content - Adapter-generated report or receipt after computation.
   * @returns Resolves when staged. Publication requires a successful callback.
   */
  artifact(name: string, content: string | Buffer): Promise<void>
}

const correctableCodes = [
  'INVALID_INPUT', 'INVALID_LAYER', 'HETEROGENEOUS_GEOMETRY', 'INVALID_GEOMETRY', 'UNSUPPORTED_GEOMETRY',
  'CRS_MISSING', 'CRS_MISMATCH', 'UNSUPPORTED_CRS', 'CRS_GEOGRAPHIC_UNSUPPORTED',
  'FIELD_CONFLICT', 'FIELD_MISSING', 'SCHEMA_INVALID', 'SCHEMA_MISMATCH', 'TOPOLOGY_INVALID',
  'INVALID_LAYOUT', 'LAYOUT_OVERFLOW', 'INVALID_STYLE', 'INVALID_LABELING', 'INVALID_ATLAS', 'INVALID_QPT',
] as const

const diagnosticValues = Object.freeze([
  'Geometry', 'Point', 'MultiPoint', 'LineString', 'MultiLineString', 'Polygon', 'MultiPolygon',
  'GeometryCollection', 'Unknown', 'None', 'Integer', 'Integer64', 'Real', 'String', 'Date', 'DateTime',
  'Projected', 'Geographic', 'Success', 'Canceled', 'MemoryError', 'FileError', 'PrintError', 'SvgLayerError',
  'IteratorError',
] as const)

/** Worker JSON fields. Arrays list legal strings and numbers give inclusive maxima with a lower bound of zero. */
export const sandboxDiagnosticSchema = Object.freeze({
  code: Object.freeze([
    ...correctableCodes, 'TOPOLOGY_FAILED', 'QC_FAILED', 'OUTPUT_QC_FAILED', 'LAYOUT_FAILED', 'EXPORT_FAILED',
    'CARTOGRAPHY_FAILED', 'ATLAS_FAILED', 'RENDER_FAILED', 'STYLE_FAILED', 'LABELING_FAILED', 'COMPLIANCE_FAILED',
    'FONT_UNAVAILABLE', 'GEOPDF_UNAVAILABLE', 'BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'RUNTIME_FAILED',
    'PROCESS_FAILED', 'RESOURCE_LIMIT', 'TIMEOUT',
  ] as const),
  phase: Object.freeze(['preflight', 'input', 'execute', 'layout', 'export'] as const),
  reason: Object.freeze([
    'MISSING', 'EMPTY', 'INVALID', 'UNSUPPORTED', 'MISMATCH', 'CONFLICT', 'DUPLICATE', 'RESERVED',
    'MIXED_TYPES', 'MIXED_FAMILIES', 'GEOMETRY_COLLECTION', 'INVALID_TYPE', 'NULL_GEOMETRY', 'EMPTY_GEOMETRY',
    'SELF_INTERSECTION', 'REPAIR_FAILED', 'MISSING_GRID', 'TYPE_MISMATCH', 'RULE_VIOLATION',
    'OVERLAP', 'GAP', 'LEGEND_OVERFLOW', 'SCALE_BAR_OVERFLOW', 'EXPORT_RESULT', 'READ_FAILED',
    'WRITE_FAILED', 'UNAVAILABLE', 'LIMIT_EXCEEDED', 'NONZERO_EXIT', 'FAILED',
  ] as const),
  fieldRole: Object.freeze(['geometry', 'crs', 'attribute', 'lineage', 'output', 'layer'] as const),
  expected: diagnosticValues,
  actual: diagnosticValues,
  featureOrdinal: 2_147_483_647,
  actualMm: 1_000_000,
  availableMm: 1_000_000,
  exitCode: 255,
})

type DiagnosticFields = {
  readonly [K in keyof typeof sandboxDiagnosticSchema]: typeof sandboxDiagnosticSchema[K] extends readonly (infer V)[] ? V : number
}

/** A worker refusal always identifies its code, operation phase and reason. */
export type SandboxDiagnostic = Pick<DiagnosticFields, 'code' | 'phase' | 'reason'> & Partial<DiagnosticFields>

/**
 * Validate a decoded worker error without accepting extra keys, coercions or inherited fields.
 * @param value - Untrusted JSON value inside the worker's error envelope.
 * @returns An immutable copy, or undefined for an invalid diagnostic.
 */
export function parseSandboxDiagnostic(value: unknown): SandboxDiagnostic | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const prototype: unknown = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return
  const fields: Partial<Record<keyof DiagnosticFields, string | number>> = {}
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !Object.hasOwn(sandboxDiagnosticSchema, key)) return
    const name = key as keyof DiagnosticFields
    const rule: number | readonly string[] = sandboxDiagnosticSchema[name]
    const field: unknown = Object.getOwnPropertyDescriptor(value, key)?.value
    if (typeof rule === 'number') {
      if (typeof field !== 'number' || !Number.isInteger(field) || field < 0 || field > rule) return
    } else if (typeof field !== 'string' || !rule.includes(field)) return
    fields[name] = field
  }
  if (!Object.hasOwn(fields, 'code') || !Object.hasOwn(fields, 'phase') || !Object.hasOwn(fields, 'reason')) return
  return Object.freeze(fields) as SandboxDiagnostic
}

/**
 * Check whether a decoded value conforms to the closed worker diagnostic schema.
 * @param value - Decoded worker diagnostic.
 * @returns Whether all required fields and every supplied detail are valid.
 */
export function isSandboxDiagnostic(value: unknown): value is SandboxDiagnostic {
  return parseSandboxDiagnostic(value) !== undefined
}

function retryPolicy(code: string) {
  return correctableCodes.some(candidate => candidate === code) ? 'correct-input' : 'no-auto-retry'
}

function diagnosticMessage(diagnostic: SandboxDiagnostic) {
  const details = Object.keys(sandboxDiagnosticSchema)
    .filter(key => key !== 'code' && Object.hasOwn(diagnostic, key))
    .map(key => key + '=' + String(diagnostic[key as keyof DiagnosticFields]))
  const action = retryPolicy(diagnostic.code) === 'correct-input'
    ? 'Correct the input before retrying.' : 'Inspect the failure before retrying. Do not retry automatically.'
  return diagnostic.code + ' — ' + details.join(' ') + '. ' + action
}

/**
 * Render a worker diagnostic with retry guidance supplied by the Host.
 * @param value - Decoded worker diagnostic.
 * @returns Session-safe details and Host guidance, or a generic process failure for invalid data.
 */
export function formatSandboxDiagnostic(value: unknown): string {
  return SandboxError.fromDiagnostic(value).message
}

function admissionMessage({ available, requested, activeLeases, reason }: ResourceBusy): string {
  const diagnosis = reason === 'RAM_EXCLUSIVE' || reason === 'RAM_HEADROOM' || reason === 'RAM_UNVERIFIED'
    ? reason : requested.ramMiB > available.ramMiB ? 'INSUFFICIENT_RAM' : 'INSUFFICIENT_CPU'
  return 'RESOURCE_BUSY — Execution did not start. Do not retry automatically. '
    + `reason=${diagnosis}, availableRamMiB=${available.ramMiB}, requestedRamMiB=${requested.ramMiB}, `
    + `quarantined=${activeLeases.quarantined}. Check active leases or reduce the request.`
}

/** Host refusal. Unknown publication or failed cleanup requires operator inspection. */
export class SandboxError extends HarnessError {
  /** Only a broker refusal before execution carries this phase. */
  readonly phase?: 'admission'
  /** A broker admission refusal requires an explicit retry decision. */
  readonly retryable?: false
  /** Host guidance. Workers cannot authorize another attempt. */
  readonly retryPolicy: 'correct-input' | 'no-auto-retry'
  /** Validated worker details, absent for Host refusals and malformed replies. */
  readonly diagnostic: SandboxDiagnostic | undefined

  /** A retained GPU requires operator inspection and explicit broker reconciliation. */
  quarantine?: { deviceUuid: string; reason: string }

  /**
   * @param refusal - Trusted Host code or a structured worker refusal.
   * @param denial - Requested and remaining resources on admission failure.
   * @param cause - Underlying host failure, if available.
   */
  constructor(refusal: string | SandboxDiagnostic, readonly denial?: ResourceDenial, cause?: unknown) {
    const diagnostic = typeof refusal === 'string' ? undefined : parseSandboxDiagnostic(refusal)
    const code = typeof refusal === 'string' ? refusal : diagnostic?.code ?? 'PROCESS_FAILED'
    super(diagnostic ? diagnosticMessage(diagnostic)
      : code === 'OCI_NON_ROOT_REQUIRED' ? code + ' — Run the GIS host with a non-root user and primary group.'
        : code === 'APPROVAL_DIGEST_MISMATCH'
          ? code + ' — Input bytes or directory members differ from the approved digest. Check the dataset and approve it again.'
          : denial?.code === 'RESOURCE_BUSY' ? admissionMessage(denial)
            : denial ? code + ' — Check the device lease and host telemetry before retrying.'
              : code + ' — GIS sandbox transaction failed. Check the dataset, destination and runtime before retrying.', code, { cause })
    this.diagnostic = diagnostic
    this.retryPolicy = retryPolicy(code)
    if (code === 'RESOURCE_BUSY' && denial?.code === code) {
      this.phase = 'admission'
      this.retryable = false
    }
  }

  /**
   * Convert an untrusted worker diagnostic into a Host refusal.
   * @param value - Untrusted decoded error from a worker, including exit-zero failure replies.
   * @returns A trusted refusal, falling back to PROCESS_FAILED without retaining invalid data.
   */
  static fromDiagnostic(value: unknown): SandboxError {
    return new SandboxError(parseSandboxDiagnostic(value) ?? 'PROCESS_FAILED')
  }

  /**
   * Identify a capacity refusal before sandbox execution.
   * @param error - Failure from the sandbox runner.
   * @returns Whether admission failed before execution with a broker capacity report.
   */
  static isResourceBusy(error: unknown): error is SandboxError & {
    code: 'RESOURCE_BUSY'
    denial: ResourceBusy
    phase: 'admission'
    retryable: false
  } {
    return error instanceof SandboxError && error.code === 'RESOURCE_BUSY' && error.denial?.code === error.code
      && error.phase === 'admission' && error.retryable === false
  }

  /**
   * Identify uncertain cleanup or publication outcomes.
   * @param error - Failure escaping an adapter operation.
   * @returns Whether an operator must inspect publication or cleanup before reuse.
   */
  static requiresInspection(error: unknown): boolean {
    return error instanceof SandboxError && ['PUBLICATION_UNKNOWN', 'OUTCOME_UNKNOWN', 'CLEANUP_FAILED'].includes(error.code)
  }
}

const phaseTiming = channel('dsh.gis.coldstart')
const workerPhases = ['sandbox_spawn', 'python_boot_import', 'worker_execute'] as const
type WorkerPhase = typeof workerPhases[number]
type Timing = { id: string; mode?: string; settleSince?: number; outputScanMs: number }

function phase(timing: Timing, name: WorkerPhase | 'prepare_lease' | 'input_snapshot' | 'output_readback_settle', durationMs: number) {
  phaseTiming.publish({ phase: name, durationMs, transactionId: timing.id, mode: timing.mode })
}

const helper = join(import.meta.dirname, '../host/runner.py')

// Only trusted helpers can send scalar refusals. Worker diagnostics have their own closed code list.
const hostRefusals = new Set([
  'APPROVAL_DIGEST_MISMATCH', 'BACKEND_UNAVAILABLE', 'BUDGET_EXCEEDED', 'CANCELLED', 'CLEANUP_FAILED', 'CONFIG',
  'DISK_FULL', 'EXTENSION_NOT_ACTIVE', 'EXTENSION_REVOCATION_INVALID', 'EXTENSION_REVOKED', 'IMAGE_MISMATCH',
  'IMAGE_UNAVAILABLE', 'INPUT_BUSY', 'INPUT_CHANGED', 'INPUT_SIZE', 'INVALID_ACTIVE', 'INVALID_DATABASE',
  'INVALID_MANIFEST', 'INVALID_PAYLOAD', 'INVALID_PHASE', 'MISSING_SIDECAR', 'OCI_BINDING', 'OCI_DAEMON_UNAVAILABLE',
  'OCI_ENDPOINT_NOT_LOCAL', 'OCI_ENDPOINT_UNAVAILABLE', 'OCI_ENGINE_MISSING', 'OCI_GDAL_PROJ_FAILED',
  'OCI_IMAGE_MISMATCH', 'OCI_IMAGE_UNAVAILABLE', 'OCI_NON_ROOT_REQUIRED', 'OCI_PROBE_CLEANUP_FAILED', 'OCI_PROBE_TIMEOUT',
  'OUTCOME_UNKNOWN', 'OUTPUT_CHANGED', 'OUTPUT_EXISTS', 'OUTPUT_LIMIT', 'OUTPUT_QC_FAILED', 'PATH_CHANGED', 'PATH_DENIED',
  'PROCESS_FAILED', 'PUBLICATION_UNKNOWN', 'SECRET_DENIED', 'SIGNATURE_INVALID', 'STAGING_LIMIT',
  'UNSUPPORTED_ARCH_IMAGE', 'UNSUPPORTED_SIDECAR', 'VERIFIER_UNAVAILABLE',
])

const gpuRefusals = new Set([
  ...hostRefusals, 'BLOCKED_NO_HW_VRAM_ISOLATION', 'CGROUP_UNAVAILABLE', 'CONTAINER_REMAINS', 'CONTEXT_REMAINS',
  'DRIVER_FAILED', 'GPU_BUSY', 'GPU_LEASE_REQUIRED', 'HOLDOUT_UNAVAILABLE', 'INVALID_ARTIFACT', 'INVALID_INPUT',
  'INVALID_SPLIT', 'MONITOR_LOST', 'NONFINITE', 'NO_VALID_SAMPLES', 'ONNX_READBACK_FAILED', 'OOM', 'QUARANTINED',
  'SPLIT_MISMATCH', 'TIMEOUT', 'UNAPPROVED_WEIGHTS', 'UNSAFE_LEASE', 'UNSUPPORTED_ARTIFACT', 'UNSUPPORTED_DTYPE',
  'UNSUPPORTED_ONNX', 'VISION_GRAPH_REQUIRED', 'VRAM', 'WATCHDOG_LOST',
])

function helperReply(line: string): unknown {
  try {
    return JSON.parse(line)
  } catch (_invalidJson) {
    // SyntaxError messages can include the rejected bytes.
    throw new SandboxError('OUTCOME_UNKNOWN')
  }
}

function hostPython() {
  try { return extensionPython() }
  catch (error) { throw new SandboxError('CHECK_GIS_HOST_PYTHON', undefined, error) }
}

type WorkerClaim = {
  folder: string
  device: string
  inode: string
  scratch?: { device: string; inode: string }
  ociEngine: { name: OciProbeResult['engine']; path: string; endpoint: string | null; identity: string | null } | null
}

function runnerEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'TEMP', 'TMP', 'XDG_RUNTIME_DIR', 'LOCALAPPDATA', 'APPDATA']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  return env
}

function instanceOciWorkspace() {
  const { GIS_WORKSPACE_ROOT: workspace, GIS_DOCTOR_SNAPSHOT: snapshot } = process.env
  if (snapshot === undefined) return
  if (!workspace || !isAbsolute(workspace) || dirname(snapshot) !== dirname(workspace)) throw new SandboxError('OCI_BINDING')
  return workspace
}

/** Observed local OCI readiness. Null fields represent checks that could not run. */
export interface OciProbeResult {
  engine: 'docker' | 'podman'
  enginePath: string | null
  daemonReady: boolean
  image: string
  imagePresent: boolean | null
  gdalProjReady: boolean | null
  reason: string | null
}

/** Check the selected local OCI engine and a staged GIS image using the worker's host helper.
 * @param image - Sandbox image profile to inspect and smoke-test.
 * @returns Readiness and a fixed failure code, with no CLI output or connection details.
 * @throws SandboxError when the helper fails or returns an invalid report.
 */
export function probeOci(image: NonNullable<SandboxSpec['image']> = 'gis-oci-cpu'): OciProbeResult {
  const engine = process.env.GIS_OCI_ENGINE ?? 'docker'
  if (engine !== 'docker' && engine !== 'podman') throw new SandboxError('CONFIG')
  const workspace = instanceOciWorkspace()
  const result = spawnSync(hostPython(), ['-I', '-B', helper, '--oci-check', engine, image, ...(workspace ? [workspace] : [])], {
    env: runnerEnv(), windowsHide: true, timeout: 45_000, killSignal: 'SIGKILL', maxBuffer: 16_384,
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  })
  if (result.status !== 0) throw new SandboxError('OCI_PROBE_FAILED')
  let probe: unknown
  try {
    probe = JSON.parse(result.stdout)
  } catch (_error) {
    throw new SandboxError('OCI_PROBE_FAILED')
  }
  if (!probe || typeof probe !== 'object' || Array.isArray(probe)) throw new SandboxError('OCI_PROBE_FAILED')
  const { engine: observedEngine, enginePath, daemonReady, image: tag, imagePresent, gdalProjReady, reason } =
    probe as Record<string, unknown>
  if (observedEngine !== engine || (enginePath !== null && typeof enginePath !== 'string') || typeof daemonReady !== 'boolean'
    || typeof tag !== 'string' || (imagePresent !== null && typeof imagePresent !== 'boolean')
    || (gdalProjReady !== null && typeof gdalProjReady !== 'boolean') || (reason !== null && typeof reason !== 'string')) {
    throw new SandboxError('OCI_PROBE_FAILED')
  }
  return { engine, enginePath, daemonReady, image: tag, imagePresent, gdalProjReady, reason }
}

/**
 * Reject paths replaced since authorization.
 * @param handle - Open source or parent held by the authorizing adapter.
 * @param path - Canonical path expected to name the held object.
 * @returns The path only while the named and held file identities agree.
 */
export async function pinnedPath(handle: FileHandle, path: string): Promise<string | undefined> {
  const held = await handle.stat({ bigint: true })
  const named = await lstat(path, { bigint: true })
  if (named.isSymbolicLink() || named.dev !== held.dev || named.ino !== held.ino) return undefined
  return realpath(path)
}

function sandboxMode(image: SandboxSpec['image']) {
  return process.env.GIS_SANDBOX_MODE ?? (image === 'sci' || process.platform !== 'linux' ? 'L1_OCI' : 'L1_BWRAP')
}

function resolveWorkerExecution(image: SandboxSpec['image'] = 'gis-oci-cpu') {
  return { image, mode: sandboxMode(image) }
}

/**
 * Report whether the resolved sandbox mode runs inside an OCI image.
 * @param image - Requested profile. Omitting it uses the standard platform default.
 * @returns Whether the selected mode uses the image's runtime files.
 */
export function usesOci(image?: SandboxSpec['image']): boolean {
  return sandboxMode(image) === 'L1_OCI'
}

/** A trusted header reader mounts the authorized dataset directly and has no publication target. */
interface ScientificInspection {
  kind: 'scientific-inspection'
  engine: string
  socket: string
  image: string
  selinuxLevel?: string
  dataset: string
  codecDirectory: string
  rasterRuntime: string
  worker: string
  memoryBytes: number
  stdoutBytes: number
  request: object
}

async function inspectHeaders(spec: ScientificInspection, signal: AbortSignal, memoryBytes: number, name: string): Promise<string> {
  if (process.platform !== 'linux' || !process.getuid || !process.getgid || !process.getuid() || !process.getgid()) {
    throw new SandboxError('OCI_NON_ROOT_REQUIRED')
  }
  const mounts = [[spec.dataset, '/dataset'], [spec.codecDirectory, '/codec'],
    [spec.rasterRuntime, '/runtime/runtime.py'], [spec.worker, '/inspect.py']] as const
  if (mounts.some(([source]) => /[,"\r\n]/u.test(source))) throw new SandboxError('PATH')
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR }
  const maxOutput = Math.min(spec.stdoutBytes, 2 ** 20)
  const run = (args: string[], active: AbortSignal | undefined, input?: string) => new Promise<string>((resolve, reject) => {
    const child = execFile(spec.engine, [`--host=unix://${spec.socket}`, ...args], {
      env,
      ...(active ? { signal: active } : { timeout: 5000 }), killSignal: 'SIGKILL', maxBuffer: Math.max(1024, maxOutput + 1),
    }, (error, stdout) => {
      if (error) reject(new SandboxError('WORKER_FAILED', undefined, error))
      else resolve(stdout)
    })
    child.stdin?.on('error', (_closedInput) => { /* The command exit owns the diagnostic. */ })
    child.stdin?.end(input)
  })
  signal.throwIfAborted()
  try {
    await run(['create', '--name', name, '--pull=never', '-i', '--network=none', '--read-only', '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      ...(spec.selinuxLevel ? [`--security-opt=label=level:${spec.selinuxLevel}`] : []),
      '--pids-limit=32', '--cpus=1', `--memory=${memoryBytes}`,
      `--memory-swap=${memoryBytes}`, `--user=${process.getuid()}:${process.getgid()}`,
      '--env=PROJ_NETWORK=OFF', '--env=HDF5_PLUGIN_PATH=/nonexistent', '--entrypoint=python3',
      ...mounts.map(([source, target]) => `--mount=type=bind,src=${source},dst=${target},readonly`),
      spec.image, '-IB', '/inspect.py'], signal)
    const stdout = await run(['start', '--attach', '--interactive', name], signal, JSON.stringify(spec.request))
    if (Buffer.byteLength(stdout) > maxOutput + 1) throw new SandboxError('LIMIT_EXCEEDED')
    return stdout
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof SandboxError) throw error
    throw new SandboxError('WORKER_FAILED', undefined, error)
  } finally {
    try { await run(['rm', '--force', name], undefined) }
    catch (removeFailure) {
      const remaining = await run(['ps', '--all', '--filter', `name=^/${name}$`, '--format', '{{.Names}}'], undefined)
        .catch((cause: unknown) => { throw new SandboxError('CLEANUP_FAILED', undefined, cause) })
      if (remaining.trim()) throw new SandboxError('CLEANUP_FAILED', undefined, removeFailure)
    }
  }
}

/**
 * Inspect scientific headers in a network-isolated, read-only OCI container without staging the dataset.
 * @param spec - Trusted offline deployment, authorized source, bounded request and resource ceilings.
 * @param signal - Combined deadline, disposal and caller cancellation.
 * @returns Bounded worker stdout after container cleanup. The caller validates the response and rechecks the source.
 */
export function withSandbox(spec: ScientificInspection, signal: AbortSignal): Promise<string>
/**
 * Keep pinned handles until the adapter has verified the complete result. A rejected
 * callback never commits. Cancellation stops at the exclusive commit decision.
 * @param spec - Approved worker, inputs, output set and budgets. The 6 GiB tier requires a sci OCI worker and a full grant.
 * @param signal - Combined deadline, disposal and caller cancellation.
 * @param inspect - Adapter that prepares derived inputs, invokes the worker and verifies its receipt.
 * @returns The verified result after publication and cleanup.
 */
export function withSandbox<T>(spec: SandboxSpec, signal: AbortSignal, inspect: (job: Sandbox) => Promise<T>): Promise<T>
export async function withSandbox<T>(spec: SandboxSpec | ScientificInspection, signal: AbortSignal,
  inspect?: (job: Sandbox) => Promise<T>): Promise<T | string> {
  if ('kind' in spec) {
    const name = 'gis-header-' + randomUUID()
    return governed({ cpuThreads: 1 }, spec, signal, (active, grant) => inspectHeaders(spec, active, grant.memoryBytes, name),
      { mode: 'L1_OCI', ociContainerId: name })
  }
  if (!inspect) throw new SandboxError('CONFIG')
  const { governance, ...worker } = spec
  if (worker.image === 'gis-oci-gpu') {
    if (execution.getStore()?.budget.allowGpu === false) throw new SandboxError('BUDGET_GPU_DISALLOWED')
    throw new SandboxError('BLOCKED_NO_HW_VRAM_ISOLATION')
  }
  const workerExecution = resolveWorkerExecution(worker.image)
  const timing: Timing | undefined = phaseTiming.hasSubscribers ? { id: randomUUID(), outputScanMs: 0 } : undefined
  const started = timing && performance.now()
  try {
    return await governed(governance, worker, signal,
      (active, grant) => transaction(worker, active, inspect, false, grant, workerExecution, timing, started),
      { mode: workerExecution.mode, workerExecution })
  } finally {
    if (timing?.settleSince !== undefined) {
      phase(timing, 'output_readback_settle', timing.outputScanMs + performance.now() - timing.settleSince)
    }
  }
}

type WorkerGrant = Pick<ResourceEstimate, 'cpuThreads' | 'gdalCacheMiB' | 'gpu'> & ReturnType<typeof resolveSandboxBudget> & {
  heartbeat: (observed?: Record<string, number>) => void
  bindOciContainer: (name: string) => void
}
type Trainer = { uuids: string[]; limitMiB: number; pending: boolean }

async function governed<T>(policy: SandboxGovernance | undefined, request: SandboxBudget, signal: AbortSignal,
  execute: (active: AbortSignal, grant: WorkerGrant) => Promise<T>,
  { mode, trainer, workerExecution, ociContainerId }: {
    mode: string
    trainer?: Trainer
    workerExecution?: ReturnType<typeof resolveWorkerExecution>
    ociContainerId?: string
  },
): Promise<T> {
  signal.throwIfAborted()
  const workflow = execution.getStore()
  if (workflow) {
    signal = AbortSignal.any([signal, workflow.signal])
    signal.throwIfAborted()
  }
  let limits
  try {
    limits = resolveSandboxBudget(request, workflow && workflow.budget.maxRamMiB * 2 ** 20, workerExecution)
  } catch (error) {
    throw new SandboxError('CONFIG', undefined, error)
  }
  if (workerExecution && limits.memoryBytes > SHARED_RAM_LIMIT_MIB * 2 ** 20 && !allowsScientificMemory(workerExecution)) {
    throw new SandboxError('CONFIG', undefined, new RangeError('Worker grants above 4 GiB require the sci image and L1_OCI.'))
  }
  if (mode !== 'L1_BWRAP' && mode !== 'L1_OCI' && mode !== 'host') throw new SandboxError('CONFIG')
  const broker = policy?.broker ?? new ResourceBroker(resourceBrokerPath())
  try {
    const ramMiB = Math.ceil(limits.memoryBytes / 2 ** 20)
    const { workload = 'standard', cpuThreads, gdalCacheMiB } = policy ?? {}
    const hints = { ramMiB, ...(cpuThreads !== undefined && { cpuThreads }), ...(gdalCacheMiB !== undefined && { gdalCacheMiB }) }
    // The configured memory ceiling must fit in full, even if the estimate was clipped.
    const grant: ResourceEstimate = { ...broker.estimate(workload, hints), ramMiB }
    if (workflow) grant.cpuThreads = Math.min(grant.cpuThreads, workflow.budget.maxCpuThreads)
    let reservation
    if (trainer) {
      for (const deviceUuid of trainer.uuids) {
        grant.gpu = { backend: 'cuda', deviceUuid, reservedVramMiB: trainer.limitMiB }
        reservation = broker.reserve(grant)
        if (reservation.ok || reservation.code === 'RESOURCE_BUSY') break
      }
      if (!reservation) throw new SandboxError('GPU_TELEMETRY_FAILED')
    } else reservation = broker.reserve(grant)
    if (!reservation.ok) throw new SandboxError(reservation.code, reservation)
    if (grant.gpu && reservation.gpuBaselineVramMiB !== undefined) {
      grant.gpu.baselineVramMiB = reservation.gpuBaselineVramMiB
    }
    const { leaseId, leaseGeneration } = reservation
    broker.start(leaseId, leaseGeneration, workflow?.runId ?? policy?.runId ?? randomUUID(),
      process.pid, { mode, cgroup: mode === 'L1_OCI', ...ociContainerId !== undefined && { ociContainerId } })
    const bindOciContainer = (name: string) => {
      try {
        broker.bindOciContainer(leaseId, leaseGeneration, name)
      } catch (error) {
        throw new SandboxError('OUTCOME_UNKNOWN', undefined, error)
      }
    }
    const lost = new AbortController()
    const heartbeat = (observed?: Record<string, number>) => {
      try {
        broker.heartbeat(leaseId, leaseGeneration, observed)
      } catch (error) {
        clearInterval(timer)
        lost.abort(new SandboxError('OUTCOME_UNKNOWN', undefined, error))
      }
    }
    const timer = setInterval(heartbeat, 10_000)
    let outcome = 'failed'
    let quarantine: string | undefined
    let details: object | undefined
    let failure: unknown
    try {
      const value = await execute(AbortSignal.any([signal, lost.signal]), { ...grant, heartbeat, bindOciContainer, ...limits })
      lost.signal.throwIfAborted()
      if (trainer?.pending) throw new SandboxError('OUTCOME_UNKNOWN')
      outcome = 'completed'
      return value
    } catch (error) {
      failure = error
      if (trainer && error instanceof SandboxError
        && ['MONITOR_LOST', 'WATCHDOG_LOST', 'CONTEXT_REMAINS', 'QUARANTINED'].includes(error.code)) {
        quarantine = error.code
        if (error.cause && typeof error.cause === 'object') details = { supervisor: error.cause }
      } else if (trainer?.pending) quarantine = 'GPU_EXIT_UNVERIFIED'
      else if (error instanceof SandboxError && SandboxError.requiresInspection(error)) quarantine = error.code
      if (signal.aborted) outcome = 'cancelled'
      lost.signal.throwIfAborted()
      throw error
    } finally {
      clearInterval(timer)
      // The transaction has awaited helper exit and recovery before capacity can be returned.
      try {
        if (quarantine || lost.signal.aborted) {
          broker.quarantine(leaseId, leaseGeneration, quarantine ?? 'HEARTBEAT_FAILED', details)
        } else if (broker.settle(leaseId, leaseGeneration, outcome) === 'quarantined') {
          quarantine = 'GPU_QUARANTINED'
        }
      } catch (error) {
        throw new SandboxError('OUTCOME_UNKNOWN', undefined, error)
      }
      if (grant.gpu && (quarantine || lost.signal.aborted)) {
        const reason = quarantine ?? 'HEARTBEAT_FAILED'
        const error = failure instanceof SandboxError && reason !== 'GPU_QUARANTINED'
          ? failure : new SandboxError('GPU_QUARANTINED', undefined, failure)
        error.quarantine = { deviceUuid: grant.gpu.deviceUuid, reason }
        error.message = error.code + ' — GPU ' + grant.gpu.deviceUuid + ' quarantined. Inspect the lease and reconcile before reuse.'
        throw error
      }
    }
  } finally {
    if (!policy?.broker) broker.close()
  }
}

async function transaction<T>(
  spec: SandboxSpec, signal: AbortSignal, inspect: (job: Sandbox) => Promise<T>, artifactsOnly: boolean, grant: WorkerGrant,
  { image, mode }: ReturnType<typeof resolveWorkerExecution>,
  timing?: Timing, leaseStart?: number,
): Promise<T> {
  signal.throwIfAborted()
  const snapshotStart = timing && performance.now()
  if (timing && snapshotStart !== undefined && leaseStart !== undefined) {
    timing.mode = mode
    phase(timing, 'prepare_lease', snapshotStart - leaseStart)
  }
  const engine = process.env.GIS_OCI_ENGINE ?? 'docker'
  const python = spec.python ?? '/usr/bin/python3'
  if (!['L1_BWRAP', 'L1_OCI'].includes(mode) || !['docker', 'podman'].includes(engine)
    || !['gis-oci-cpu', 'gis-oci-saga', 'sci'].includes(image)
    || (image === 'sci' && mode !== 'L1_OCI')
    || !/^\/usr\/bin\/python3(?:\.\d+)?$/.test(python)
    || ![spec.inputBytes, spec.outputBytes, spec.stdoutBytes, spec.memoryBytes ?? 1].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new SandboxError('CONFIG')
  }
  const inputSpecs = spec.inputs.map((input) => {
    const pin = spec.sourceRoot === undefined || spec.sourceRoot === spec.root ? workflowExpectedInput(input.path) : undefined
    if (!pin) return input
    if ((input.sha256 !== undefined && input.sha256 !== pin.sha256)
      || (input.sizeBytes !== undefined && input.sizeBytes !== pin.sizeBytes)
      || (pin.kind === 'zarr' ? !input.members || !pin.members : input.members !== undefined)) {
      throw new SandboxError('APPROVAL_DIGEST_MISMATCH')
    }
    return { ...input, sha256: pin.sha256, sizeBytes: pin.sizeBytes,
      ...(pin.kind === 'zarr' && { members: pin.members }) }
  })
  const env = { ...runnerEnv(), GIS_OCI_WORKSPACE: instanceOciWorkspace() }
  const host = hostPython()
  const child = spawn(host, ['-I', '-B', '-u', helper], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const closed = new Promise<number | null>(resolve => child.once('close', resolve))
  let failed = false
  child.on('error', () => { failed = true })
  child.stdin.on('error', () => { failed = true })
  const stop = () => {
    if (!child.stdin.writableEnded) child.stdin.end()
  }
  signal.addEventListener('abort', stop, { once: true })
  let claim: WorkerClaim | undefined
  async function receive<R>(): Promise<R> {
    const response = await lines.next()
    if (failed || response.done) throw new SandboxError('OUTCOME_UNKNOWN')
    const data = helperReply(response.value)
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new SandboxError('OUTCOME_UNKNOWN')
    if ('error' in data) {
      if (Object.keys(data).length !== 1) throw new SandboxError('OUTCOME_UNKNOWN')
      if (typeof data.error !== 'string') throw SandboxError.fromDiagnostic(data.error)
      throw new SandboxError(hostRefusals.has(data.error) ? data.error : 'OUTCOME_UNKNOWN')
    }
    return data as R
  }
  function send<R>(message: object): Promise<R> {
    if ('op' in message && message.op === 'run') grant.heartbeat()
    signal.throwIfAborted()
    child.stdin.write(JSON.stringify(message) + '\n')
    return receive<R>()
  }
  try {
    const { beforePublish, ...request } = spec
    const admitted = await send<{ claim?: WorkerClaim }>({
      ...request, inputs: inputSpecs, memoryBytes: grant.memoryBytes, stagingBytes: grant.stagingBytes,
      nativeAddressSpaceBytes: grant.nativeAddressSpaceBytes,
      image, mode, engine, python, artifactsOnly,
      cpuThreads: grant.cpuThreads, gdalCacheMiB: grant.gdalCacheMiB,
      profile: !!timing, pycache: process.env.GIS_SANDBOX_PYCACHE,
    })
    if (!admitted.claim) throw new SandboxError('OUTCOME_UNKNOWN')
    claim = admitted.claim
    if (!artifactsOnly && mode === 'L1_OCI') {
      const folder = typeof claim.folder === 'string' ? basename(claim.folder) : ''
      if (!/^\.gis-task-[0-9a-f]{32}$/u.test(folder)) throw new SandboxError('OUTCOME_UNKNOWN')
      grant.bindOciContainer(folder.slice(1))
    }
    const { folder, inputs, groups } = await receive<{ folder: string; groups: Record<string, string>; inputs: Sandbox['inputs'] }>()
    const recordInput = execution.getStore()?.onInputSnapshot
    if (recordInput) {
      const root = spec.sourceRoot ?? spec.root
      const record = (path: string, name: string) => {
        const frozen = inputs[name]
        if (!Object.hasOwn(inputs, name) || !frozen) throw new SandboxError('INPUT_CHANGED')
        recordInput(root, path, frozen.sourceSha256, frozen.identity.byteSize)
      }
      for (const { path, name, members } of inputSpecs) {
        if (members) {
          for (const member of Object.keys(members)) record(path + '/' + member, name + '/' + member)
        } else {
          record(path, name)
        }
      }
    }
    const input = join(folder, 'input')
    const output = join(folder, 'output')
    const generated = Object.create(null) as Record<string, string>
    const expected = Object.create(null) as Record<string, string>
    let inputBytes = Object.values(inputs).reduce((sum, file) => sum + file.bytes, 0)
    let outputBytes = 0
    let started = artifactsOnly
    async function add(dir: string, name: string, content: string | Buffer, hashes: Record<string, string>) {
      const components = name.split('/')
      const filename = components.at(-1)
      if (!filename || !components.every(part => /^[\w-][\w.-]*$/.test(part))) throw new SandboxError('PATH_DENIED')
      let target = dir
      if (components.length > 1) {
        const group = components[0]
        if (!artifactsOnly || components.length !== 2 || !group || !Object.hasOwn(groups, group) || !groups[group]) {
          throw new SandboxError('PATH_DENIED')
        }
        target = groups[group]
      }
      if (started === (dir === input)) throw new SandboxError('INVALID_PHASE')
      const size = Buffer.byteLength(content)
      if (dir === input) inputBytes += size
      else outputBytes += size
      if (inputBytes > spec.inputBytes || outputBytes > spec.outputBytes) throw new SandboxError('BUDGET_EXCEEDED')
      const disk = await statfs(dir)
      if (disk.bavail * disk.bsize < size + (dir === input ? spec.outputBytes : 0)) throw new SandboxError('DISK_FULL')
      await writeFile(join(target, filename), content, {
        flag: 'wx', mode: dir === input && process.platform !== 'win32' ? 0o400 : 0o600, signal,
      })
      hashes[name] = createHash('sha256').update(content).digest('hex')
    }
    const value = await inspect({
      input, output, inputs, signal,
      prepare: (name, data) => add(input, name, data, generated),
      artifact: (name, data) => add(output, name, data, expected),
      async readback() {
        await send({ op: 'run', request: {}, args: [], generated, readback: true })
      },
      async sourceHashes() {
        return send<Record<string, string>>({ op: 'sourceHashes' })
      },
      async run(request, args = []) {
        const profile = !started && timing !== undefined && snapshotStart !== undefined
        if (profile) phase(timing, 'input_snapshot', performance.now() - snapshotStart)
        started = true
        const { timings, ...result } = await send<Reply & { timings?: Partial<Record<WorkerPhase | 'output_scan', number>> }>({
          op: 'run', request, args, generated, profile,
        })
        if (profile) {
          timing.settleSince = performance.now()
          for (const name of workerPhases) {
            const ms = timings?.[name]
            if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) phase(timing, name, ms)
          }
          timing.outputScanMs = timings?.output_scan ?? 0
        }
        if (image === 'sci') {
          if (!result.imageDigest || !/^sha256:[a-f0-9]{64}$/u.test(result.imageDigest)) throw new SandboxError('OUTCOME_UNKNOWN')
          execution.getStore()?.onImageDigest?.(result.imageDigest)
        }
        outputBytes = Object.values(result.outputs).reduce((sum, file) => sum + file.bytes, 0)
        for (const [name, entry] of Object.entries(result.outputs)) expected[name] = entry.sha256
        return result
      },
    })
    if (spec.destination) await send({ op: 'validate', expected, files: spec.destination.files })
    grant.heartbeat()
    signal.throwIfAborted()
    let confirm: (() => void) | undefined
    if (spec.destination) beforePublish?.()
    const beforeCommit = execution.getStore()?.beforeCommit
    if (spec.destination && beforeCommit) {
      const { path, directory } = spec.destination
      const staged = join(claim.folder, 'output')
      const target = resolve(spec.root, path)
      confirm = beforeCommit(Object.entries(expected).map(([name, sha256]) => ({
        artifactPath: directory ? path + '/' + name : path,
        stagedPath: join(staged, name), targetPath: directory ? join(target, name) : target, sha256,
      })))
    }
    signal.removeEventListener('abort', stop)
    const final = await send<{ done: unknown }>({ op: spec.destination ? 'commit' : 'close' })
    if (final.done !== true) throw new SandboxError('OUTCOME_UNKNOWN')
    try {
      confirm?.()
    } catch (error) {
      throw new SandboxError('PUBLICATION_UNKNOWN', undefined, error)
    }
    return value
  } finally {
    signal.removeEventListener('abort', stop)
    stop()
    if (await closed !== 0) {
      if (claim) {
        const recovery = spawn(host, ['-I', '-B', helper, '--recover'], { env, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] })
        const recovered = new Promise<boolean>((resolve) => {
          recovery.on('error', () => { resolve(false) })
          recovery.stdin.on('error', () => { resolve(false) })
          recovery.once('close', (code) => { resolve(code === 0) })
        })
        recovery.stdin.end(JSON.stringify({ ...claim, mode, engine }))
        if (!await recovered) throw new SandboxError('CLEANUP_FAILED')
      }
      throw new SandboxError('OUTCOME_UNKNOWN')
    }
    const remaining = await lines.next()
    if (!remaining.done) {
      const message = helperReply(remaining.value)
      if (message && typeof message === 'object' && 'error' in message && message.error === 'CLEANUP_FAILED') {
        throw new SandboxError('CLEANUP_FAILED')
      }
    }
  }
}

/**
 * Publish verified adapter-generated artifacts with the same exclusive commit as worker output.
 * @param root - Authorized parent.
 * @param path - Relative destination.
 * @param products - Complete directory contents with at most one subdirectory level, or a single file.
 * @param signal - Deadline and cancellation.
 * @param verify - Recheck access and input identities immediately before validation.
 * @param parent - Parent identity observed during authorization.
 * @returns Resolves after exclusive publication and cleanup.
 */
export async function publishArtifacts(root: string, path: string, products: Record<string, Buffer | string> | Buffer,
  signal: AbortSignal, verify: () => void | Promise<void>, parent?: { dev: bigint; ino: bigint }): Promise<void> {
  const files = Buffer.isBuffer(products) ? { result: products } : products
  await governed(undefined, {}, signal, (active, grant) => transaction({
    root, worker: helper, inputs: [], inputBytes: 1, stdoutBytes: 1,
    outputBytes: Object.values(files).reduce((sum, value) => sum + Buffer.byteLength(value), 0),
    destination: { path, directory: !Buffer.isBuffer(products), files: Object.keys(files) },
  }, active, async (job) => {
    for (const [name, value] of Object.entries(files)) await job.artifact(name, value)
    if (parent) {
      const info = await lstat(root, { bigint: true })
      if (info.dev !== parent.dev || info.ino !== parent.ino) throw new SandboxError('PATH_CHANGED')
    }
    await verify()
  }, true, grant, resolveWorkerExecution()), { mode: 'host' })
}

export { runStaged, withWorkspace } from './adapters.ts'

/** A path relative to a trusted publication root and its independently retained digest. */
export interface StaticArtifactRef {
  path: string
  sha256: string
}

/**
 * Stage digest-bound copies for read-only verification in the local pinned CPU image.
 * @param request - Trusted absolute root and model, plus optional spatial metrics JSON.
 * @param signal - Cancellation. Waits for the helper to settle and clean up the container.
 * @returns Untrusted worker JSON for the calling adapter to validate.
 */
export function evaluateStatic(request: { root: string; model: StaticArtifactRef; metrics?: StaticArtifactRef },
  signal: AbortSignal): Promise<unknown> {
  return governed({ workload: 'geoai_eval', cpuThreads: 1 }, {}, signal, async (active, grant) => {
    active.throwIfAborted()
    const child = spawn('/usr/bin/python3', ['-IBu', join(import.meta.dirname, '../host/gpu.py'), '--static-eval'], {
      env: gpuEnv(),
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    const exit = new Promise<number | null>(resolve => child.once('close', resolve))
    let failure: unknown
    child.on('error', (error) => { failure = error })
    child.stdin.on('error', (error) => { failure = error })
    const cancel = () => { child.kill('SIGTERM') }
    active.addEventListener('abort', cancel, { once: true })
    child.stdin.end(JSON.stringify({ ...request, ram: grant.memoryBytes }) + '\n')
    try {
      const parts: Buffer[] = []
      let size = 0
      for await (const part of child.stdout as AsyncIterable<Buffer>) {
        const bytes = Buffer.from(part)
        size += bytes.length
        if (size <= 16384) parts.push(bytes)
      }
      const code = await exit
      let result: unknown
      try { result = JSON.parse(Buffer.concat(parts).toString('utf8')) } catch (_error) { /* Invalid helper output. */ }
      if (size <= 16384 && result && typeof result === 'object' && 'error' in result) {
        // A successful helper returns worker data. Only its own failure exit can report cleanup.
        if (code === 0) throw new SandboxError('OUTPUT_QC_FAILED')
        if (code !== 1 || typeof result.error !== 'string' || !gpuRefusals.has(result.error)) {
          throw new SandboxError('OUTCOME_UNKNOWN')
        }
        if (result.error === 'CLEANUP_FAILED') throw new SandboxError(result.error)
        active.throwIfAborted()
        throw new SandboxError(result.error)
      }
      if (failure || size > 16384 || code !== 0 || !result) {
        if (active.aborted && size === 0 && code === null) active.throwIfAborted()
        throw new SandboxError('OUTCOME_UNKNOWN', undefined, failure)
      }
      active.throwIfAborted()
      return result
    } finally {
      active.removeEventListener('abort', cancel)
      await exit
    }
  }, { mode: 'L1_OCI' })
}

/**
 * Run the local fixed-image supervisor. Closing the control pipe without cancellation quarantines the GPU.
 * @param request - Operator-selected image, limits, private experiment directory and optional exact gpuDeviceUuid.
 * @param signal - Cancellation requests immediate container termination.
 * @param observe - Synchronous lease, telemetry and settlement handler. Failure prevents publication.
 * @returns Resolves after the supervisor confirms publication and releases the lease.
 */
export async function superviseGpu(request: object, signal: AbortSignal, observe: (event: unknown) => void): Promise<void> {
  signal.throwIfAborted()
  const workflow = execution.getStore()
  if (workflow?.budget.allowGpu === false) throw new SandboxError('BUDGET_GPU_DISALLOWED')
  const mode = 'mode' in request ? request.mode : undefined
  const allowed = new Set(['status', 'image', 'trainerSha256', 'directory', 'mode', 'allocatorFraction',
    'nvmlLimitBytes', 'nvmlPollMs', 'cgroupRamBytes', 'timeoutMs', 'gpuDeviceUuid', 'metricsMiB'])
  if (mode === 'vision') allowed.add('driver')
  if (mode === 'yolo_detect') allowed.add('detection')
  if (Object.keys(request).some(key => !allowed.has(key)) ||
    (mode !== undefined && mode !== 'train' && mode !== 'oom' && mode !== 'vision' && mode !== 'yolo_detect')) {
    throw new SandboxError('BLOCKED_NO_HW_VRAM_ISOLATION')
  }
  const uuid = 'gpuDeviceUuid' in request ? request.gpuDeviceUuid : undefined
  if (uuid !== undefined && (typeof uuid !== 'string' || !uuid)) throw new SandboxError('CONFIG')
  if (mode === 'vision' && (!uuid || !('driver' in request) || !request.driver || typeof request.driver !== 'object'
    || !('uuid' in request.driver) || request.driver.uuid !== uuid)) throw new SandboxError('CONFIG')
  const metricsMiB = 'metricsMiB' in request ? request.metricsMiB : 4
  if (typeof metricsMiB !== 'number' || !Number.isInteger(metricsMiB) || metricsMiB < 1 || metricsMiB > 64) {
    throw new SandboxError('CONFIG')
  }
  const job = { ...request, metricsMiB }
  if ('gpuDeviceUuid' in job) delete job.gpuDeviceUuid
  const ram = 'cgroupRamBytes' in request ? request.cgroupRamBytes : undefined
  const limit = 'nvmlLimitBytes' in request ? request.nvmlLimitBytes : undefined
  if (typeof ram !== 'number') throw new SandboxError('CONFIG')
  const policy = { workload: 'geoai_train', cpuThreads: 1 } as const
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit <= 0) {
    // Retain the host admission record for malformed trainer jobs without granting a device.
    return governed(policy, { memoryBytes: ram }, signal, () => { throw new SandboxError('BLOCKED_NO_HW_VRAM_ISOLATION') },
      { mode: 'host' })
  }
  let uuids: string[]
  try {
    uuids = uuid ? [uuid] : nvidiaDeviceUuids()
  } catch (error) {
    throw new SandboxError('GPU_TELEMETRY_FAILED', undefined, error)
  }
  const trainer = { uuids, limitMiB: Math.ceil(limit / 2 ** 20), pending: false }
  return governed(policy, { memoryBytes: ram }, signal,
    (active, grant) => {
      if (grant.gpu?.baselineVramMiB === undefined) throw new SandboxError('GPU_TELEMETRY_FAILED')
      const timeout = 'timeoutMs' in job ? job.timeoutMs : undefined
      const limits = workflow && typeof timeout === 'number'
        ? { timeoutMs: Math.min(timeout, Math.floor(workflow.budget.maxWallClockSec * 1000)) } : {}
      return runSupervisor({ ...job, ...limits, cgroupRamBytes: grant.memoryBytes }, active, (event) => {
        const kind = event && typeof event === 'object' && 'event' in event ? event.event : undefined
        if (kind === 'lease') {
          trainer.pending = true
          if (!event || typeof event !== 'object' || !('container' in event)
            || typeof event.container !== 'string' || !/^gis-approved-[0-9a-f]{32}$/u.test(event.container)) {
            throw new SandboxError('OUTCOME_UNKNOWN')
          }
          grant.bindOciContainer(event.container)
          grant.heartbeat()
        }
        observe(event)
        if (kind === 'settled') {
          trainer.pending = false
          if (event && typeof event === 'object' && 'peak' in event && typeof event.peak === 'number') {
            grant.heartbeat({ peakVramBytes: event.peak })
          }
        }
      }, grant.gpu.deviceUuid, grant.gpu.baselineVramMiB)
    }, { mode: 'L1_OCI', trainer })
}

function gpuEnv() {
  return { PATH: '/usr/bin:/bin', HOME: process.env.HOME, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
    GIS_OCI_ENGINE: process.env.GIS_OCI_ENGINE, GIS_OCI_WORKSPACE: instanceOciWorkspace() }
}

async function runSupervisor(request: object, signal: AbortSignal, observe: (event: unknown) => void,
  uuid: string, baselineMiB: number): Promise<void> {
  const child = spawn('/usr/bin/python3', ['-IBu', join(import.meta.dirname, '../host/gpu.py')], {
    env: { ...gpuEnv(), CUDA_VISIBLE_DEVICES: uuid,
      GIS_GPU_BASELINE_MIB: baselineMiB.toString() }, stdio: ['pipe', 'pipe', 'ignore'],
  })
  const exit = new Promise<number | null>(resolve => child.once('close', resolve))
  let failure: SandboxError | undefined
  const lost = () => { failure ??= new SandboxError('OUTCOME_UNKNOWN') }
  child.on('error', lost)
  child.stdin.on('error', lost)
  const lines = createInterface({ input: child.stdout })
  const cancel = () => { child.stdin.end(signal.reason === 'MONITOR_LOST' ? 'lost\n' : 'cancel\n') }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    child.stdin.write(JSON.stringify(request) + '\n')
    for await (const line of lines) {
      const event = helperReply(line)
      if (event && typeof event === 'object' && 'error' in event) {
        const code = typeof event.error === 'string' && gpuRefusals.has(event.error) ? event.error : 'OUTCOME_UNKNOWN'
        const evidence = code === 'CONTEXT_REMAINS' && 'evidence' in event ? event.evidence : undefined
        failure = new SandboxError(code, undefined, evidence)
      } else {
        observe(event)
        if (!child.stdin.writableEnded && event && typeof event === 'object' && 'event' in event &&
          (event.event === 'lease' || event.event === 'settled')) child.stdin.write('ack\n')
      }
    }
    const code = await exit
    if (failure) throw failure
    if (code !== 0) throw new SandboxError('OUTCOME_UNKNOWN')
  } finally {
    signal.removeEventListener('abort', cancel)
    child.stdin.end()
    await exit
  }
}

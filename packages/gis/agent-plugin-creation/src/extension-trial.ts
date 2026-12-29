/** Ephemeral trial authority. No access to the signing keystore or active snapshot store. */
import { generateKeyPairSync } from 'node:crypto'
import { extname, join } from 'node:path'
import { z } from 'zod'
import type { prepareCustomTrial } from '@deepseek-ai/dsh-gis-ext-qgis-processing'
import { SandboxError, usesOci, withSandbox, type SandboxDiagnostic } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { validateExtensionCandidate, withCandidate, type StaticAuditResult } from './extension-audit.ts'
import { filterSchemaDiagnostic, type SchemaDiagnostic } from './extension-diagnostics.ts'
import { signExtensionManifest, type ExtensionCandidate } from './extension-manifest.ts'
import { extensionInvocation, extensionWorker, readExtensionResult, verifyExtensionValue,
  type ExtensionInvocation, type ExtensionReadback } from './extension-worker.ts'
import { canonical, digest, ReleaseError, seal, sha } from './integrity.ts'
import { RevocationStore } from './revocation.ts'
import { writeNew } from './snapshot-fs.ts'

const trialBytes = 16 * 2 ** 20
const textDecode = z.strictObject({
  format: z.string().regex(/^[a-z][a-z0-9_.+-]{0,127}$/u).refine(tag => !['netcdf', 'hdf5', 'zarr'].includes(tag)),
  crs: z.string().regex(/^[A-Z][A-Z0-9_-]{0,31}:[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u).optional(),
  max_decompressed_bytes: z.int().positive().max(trialBytes).default(trialBytes),
  max_chunks: z.int().positive().max(65_536).default(4096),
})
const processing = z.strictObject({
  layer: z.string(), executable: z.string(), executableSha256: z.string(), backendVersion: z.string(),
})

/** Only Host-supplied sample bytes enter /input. No candidate paths are resolved on the Host. */
export interface ExtensionTrialRequest {
  source: string
  descriptor: ExtensionCandidate
  params: ExtensionInvocation['request']['params']
  inputs?: Readonly<Record<string, string | Buffer>>
  /** One text sample. The Host supplies the staged input_path and inputs.source. */
  decode?: z.input<typeof textDecode>
  /** Required for Processing operators with one source.gpkg sample in offline OCI. */
  qgis?: z.input<typeof processing>
  signal?: AbortSignal
}

interface TrialSandbox {
  backend: 'L1_BWRAP' | 'L1_OCI'
  image: 'cpu' | 'gis-oci-cpu:v7' | 'gis-oci-sci:v9'
  network: 'none'
  /** The runner confirms zero on success and withholds failed process exit codes. */
  exitCode: 0 | null
  durationMs: number
}

interface TrialEvidence {
  protocol: ExtensionInvocation['request']['protocol']
  descriptor_sha256: string
  payload_sha256: string
  manifest_sha256: string
  request_sha256: string
  audit: StaticAuditResult
  sandbox: TrialSandbox
}

type Passing = TrialEvidence & { executed: true; passed: true; readback: ExtensionReadback }
type Failure = Partial<TrialEvidence> & {
  executed: boolean
  passed: false
  error: {
    phase: 'contract' | 'audit' | 'staging' | 'sandbox' | 'readback' | 'cleanup'
    code: string
    schemaDiagnostic?: SchemaDiagnostic
    sandboxDiagnostic?: SandboxDiagnostic
  }
}

/** Host-only evidence. A refusal may precede execution. Only a live successful receipt can authorize review. */
export type TrialReceipt = (Passing | Failure) & { trial_digest: string }

// A caller can recompute a public SHA-256. Only the issuing process can attest that execution occurred.
const issue = Symbol('trial')
class TrialProof {
  readonly #issued: string
  #consumed = false

  constructor(token: symbol, hash: string) {
    if (token !== issue) throw new ReleaseError('AUDIT_REQUIRED')
    this.#issued = hash
  }

  static consume(value: TrialReceipt) {
    if (!(#issued in value) || value.#consumed) throw new ReleaseError('AUDIT_REQUIRED')
    value.#consumed = true
  }

  static matches(value: TrialReceipt, hash: string) {
    return #issued in value && value.#issued === hash
  }
}

/** Reserve a verified proof for a single publication, including failed attempts.
 * @param trial - Live evidence that remains verifiable during publication.
 */
export function consumeTrialReceipt(trial: TrialReceipt): void {
  TrialProof.consume(trial)
}

function receipt(evidence: Passing | Failure): TrialReceipt {
  const trial_digest = digest(evidence)
  return Object.freeze(Object.assign(new TrialProof(issue, trial_digest), evidence, { trial_digest }))
}

/** Check issuance and all evidence before human confirmation. Serialized copies require a new trial.
 * @param trial - Original receipt retained by the trusted Host.
 * @param descriptor - Current pre-approval metadata.
 * @param payloadSha256 - Fresh digest from inspectExtensionPayload.
 * @returns Whether the exact candidate passed and the evidence remains intact.
 */
export function verifyTrialReceipt(trial: TrialReceipt, descriptor: ExtensionCandidate, payloadSha256: string): boolean {
  if (!TrialProof.matches(trial, trial.trial_digest)) return false
  const { trial_digest, ...evidence } = trial
  if (!trial.executed || !trial.passed || !trial.audit.passed) return false
  return Object.is(trial.readback.verified, true)
    && trial.payload_sha256 === payloadSha256 && trial.descriptor_sha256 === digest(descriptor)
    && digest(evidence) === trial_digest
}

/** Run a single bounded offline sample. The Host signs a separate grant for this private stage and
 * its temporary revocation checkpoint after audit. Any failure blocks approval, including uncertain cleanup.
 * @param request - Host-selected payload, descriptor and sample inputs.
 * @returns An in-process receipt binding candidate, invocation, audit, sandbox outcome and readback.
 * Unsupported schema keywords retain only the declared schema field and recognized keyword names.
 */
export async function runExtensionTrial(request: ExtensionTrialRequest): Promise<TrialReceipt> {
  let phase: Failure['error']['phase'] = 'contract'
  const evidence: Partial<TrialEvidence> = {}
  let executed = false
  let started = 0
  let qgis: (z.output<typeof processing> & { algorithmId: string; sha256: string }) | undefined
  try {
    const descriptor = validateExtensionCandidate(request.descriptor)
    const samples = Object.entries(request.inputs ?? {})
    if (samples.length > 128 || samples.reduce((n, [, data]) => n + Buffer.byteLength(data), 0) > trialBytes)
      throw new ReleaseError('INVALID_PAYLOAD')
    const inputs = samples.map(([name, data]) => ({ name, data: Buffer.from(data) }))
    const invocation = extensionInvocation(descriptor, request.params, inputs.map(file => file.name))
    const hashes = inputs.map(({ name, data }) => ({ name, sha256: sha(data) }))
    const [sample] = inputs
    let message = invocation
    let outputBytes = trialBytes
    if (request.decode !== undefined) {
      const decode = textDecode.safeParse(request.decode)
      if (!decode.success || descriptor.kind !== 'codec' || !descriptor.capability_tags.includes(decode.data.format)
        || !sample || inputs.length !== 1) throw new ReleaseError('INVALID_MANIFEST')
      const suffix = extname(sample.name)
      sample.name = 'source' + (/^\.[A-Za-z0-9]{1,16}$/u.test(suffix) ? suffix : '')
      const input_path = '/input/' + sample.name
      const body = { ...invocation.request, inputs: { source: input_path }, decode: { ...decode.data, input_path } }
      message = { ...invocation, request: body }
      outputBytes = decode.data.max_decompressed_bytes
    }
    const kind = descriptor.contract.kind
    const isProcessing = kind === 'qgis_script' || kind === 'qgis_model'
    if (isProcessing || request.qgis !== undefined) {
      const options = processing.safeParse(request.qgis)
      const [source] = hashes
      if (!isProcessing || !options.success || descriptor.kind !== 'operator' || descriptor.image_profile !== 'cpu'
        || inputs.length !== 1 || source?.name !== 'source.gpkg') throw new ReleaseError('INVALID_MANIFEST')
      qgis = { ...options.data, algorithmId: kind, sha256: source.sha256 }
    }
    if (Buffer.byteLength(canonical(qgis ? { invocation, qgis } : message)) > 2 ** 20)
      throw new ReleaseError('INVALID_MANIFEST')
    evidence.protocol = invocation.request.protocol
    evidence.descriptor_sha256 = digest(descriptor)
    evidence.request_sha256 = digest({ invocation: message, qgis, inputs: hashes })
    const timeout = AbortSignal.timeout(60_000)
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout
    signal.throwIfAborted()
    const result = await withCandidate(request.source, descriptor, async (stage) => {
      const { audit, root, manifest, bytes, snapshotDirectory } = stage
      const payload_sha256 = manifest.payload_sha256
      const manifest_sha256 = sha(bytes)
      Object.assign(evidence, { audit, payload_sha256, manifest_sha256 })
      if (!audit.passed) {
        phase = 'audit'
        throw new ReleaseError('AUDIT_REQUIRED')
      }
      phase = 'staging'
      signal.throwIfAborted()
      const { privateKey, publicKey } = generateKeyPairSync('ed25519')
      const signature = signExtensionManifest(bytes, privateKey)
      await writeNew(join(snapshotDirectory, 'signature.json'), canonical(signature))
      const { publicKey: authority } = generateKeyPairSync('ed25519')
      const checkpoint = RevocationStore.initialize(snapshotDirectory + '.revocations.jsonl', authority)
      const extensionSnapshot = {
        snapshotDirectory, snapshot_id: manifest.descriptor.snapshot_id, manifest_sha256,
        publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        trust: {
          trustDomain: 'local-authoring' as const, keyFingerprint: signature.key_fingerprint,
          revocationPublicKeyPem: authority.export({ type: 'spki', format: 'pem' }).toString(),
          revocationCheckpoint: checkpoint,
        },
        trialAuthorization: seal({ schema: 'gis.extension.trial.v1', root, manifest_sha256, checkpoint }, privateKey),
      }
      let custom: Awaited<ReturnType<typeof prepareCustomTrial>> | undefined
      if (qgis) {
        const { prepareCustomTrial } = await import('@deepseek-ai/dsh-gis-ext-qgis-processing')
        custom = await prepareCustomTrial(extensionSnapshot, {
          ...qgis, extension_id: descriptor.extension_id, parameters: invocation.request.params,
        }, signal)
      }
      const image = descriptor.image_profile === 'sci' ? 'sci' : 'gis-oci-cpu'
      const oci = usesOci(image)
      if (custom && !oci) throw new SandboxError('BACKEND_UNAVAILABLE')
      const sandbox: TrialSandbox = {
        backend: oci ? 'L1_OCI' : 'L1_BWRAP',
        image: image === 'sci' ? 'gis-oci-sci:v9' : oci ? 'gis-oci-cpu:v7' : 'cpu',
        network: 'none', exitCode: null, durationMs: 0,
      }
      evidence.sandbox = sandbox
      phase = 'sandbox'
      started = performance.now()
      const readback = await withSandbox({
        root, image, inputs: [], inputBytes: trialBytes, outputBytes, extensionSnapshot,
        worker: custom?.worker ?? extensionWorker, ...(custom && { resources: custom.resources }),
        stdoutBytes: custom ? 65536 : 8192, governance: { cpuThreads: 1, gdalCacheMiB: 16 },
      }, signal, async (job) => {
        for (const { name, data } of inputs) await job.prepare(name, data)
        function computed() {
          executed = true
          sandbox.exitCode = 0
          phase = 'readback'
        }
        let checked: ExtensionReadback
        if (custom) {
          const { receipt: value, outputs } = await custom.run(job, computed)
          verifyExtensionValue(descriptor, value)
          const file = outputs['result.gpkg']
          if (!file?.bytes) throw new SandboxError('OUTPUT_QC_FAILED')
          checked = { verified: true, result: { value, files: ['result.gpkg'] },
            outputs: [{ path: 'result.gpkg', size_bytes: file.bytes, sha256: file.sha256 }] }
        } else {
          const { outputs } = await job.run(message)
          computed()
          checked = await readExtensionResult(job, outputs, descriptor)
        }
        phase = 'cleanup'
        return checked
      })
      sandbox.durationMs = Math.round(performance.now() - started)
      return { sandbox, readback, audit, payload_sha256, manifest_sha256 }
    }, signal)
    return receipt({
      ...result, protocol: evidence.protocol, descriptor_sha256: evidence.descriptor_sha256,
      request_sha256: evidence.request_sha256, executed: true, passed: true,
    })
  } catch (error) {
    if (evidence.sandbox) evidence.sandbox.durationMs = Math.round(performance.now() - started)
    const code = error instanceof SandboxError || error instanceof ReleaseError ? error.code
      : error instanceof DOMException ? error.name
        : qgis && error instanceof Error && 'code' in error && typeof error.code === 'string' && /^[A-Z_]{1,40}$/u.test(error.code)
          ? error.code : 'TRIAL_FAILED'
    if (code === 'AUDIT_UNAVAILABLE' || code === 'EXTENSION_AUDIT_FAILED') phase = 'audit'
    if (code === 'CLEANUP_FAILED' || code === 'OUTCOME_UNKNOWN' || code === 'PUBLICATION_UNKNOWN') phase = 'cleanup'
    if (code === 'PROCESS_FAILED') executed = true
    const schemaDiagnostic = phase === 'contract' && code === 'INVALID_MANIFEST' && error instanceof ReleaseError
      ? filterSchemaDiagnostic(error.cause) : undefined
    const sandboxDiagnostic = error instanceof SandboxError ? error.diagnostic : undefined
    return receipt({ ...evidence, executed, passed: false,
      error: { phase, code, ...(schemaDiagnostic && { schemaDiagnostic }), ...(sandboxDiagnostic && { sandboxDiagnostic }) } })
  }
}

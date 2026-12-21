/** Ephemeral trial authority. No access to the signing keystore or active snapshot store. */
import { generateKeyPairSync } from 'node:crypto'
import { join } from 'node:path'
import { SandboxError, usesOci, withSandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { validateExtensionCandidate, withCandidate, type StaticAuditResult } from './extension-audit.ts'
import { signExtensionManifest, type ExtensionCandidate } from './extension-manifest.ts'
import { extensionInvocation, extensionWorker, readExtensionResult, type ExtensionInvocation, type ExtensionReadback } from './extension-worker.ts'
import { canonical, digest, ReleaseError, seal, sha } from './integrity.ts'
import { RevocationStore } from './revocation.ts'
import { writeNew } from './snapshot-fs.ts'

/** Only Host-supplied sample bytes enter /input. No candidate paths are resolved on the Host. */
export interface ExtensionTrialRequest {
  source: string
  descriptor: ExtensionCandidate
  params: ExtensionInvocation['request']['params']
  inputs?: Readonly<Record<string, string | Buffer>>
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
  error: { phase: 'contract' | 'audit' | 'staging' | 'sandbox' | 'readback' | 'cleanup'; code: string }
}

/** A refusal may precede execution. Only a live successful receipt can authorize subsequent review. */
export type TrialReceipt = (Passing | Failure) & { trial_digest: string }

// A caller can recompute a public SHA-256. Only the issuing process can attest that execution occurred.
const issue = Symbol('trial')
class TrialProof {
  readonly #issued: string

  constructor(token: symbol, hash: string) {
    if (token !== issue) throw new ReleaseError('AUDIT_REQUIRED')
    this.#issued = hash
  }

  static matches(value: TrialReceipt, hash: string) {
    return #issued in value && value.#issued === hash
  }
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
 */
export async function runExtensionTrial(request: ExtensionTrialRequest): Promise<TrialReceipt> {
  let phase: Failure['error']['phase'] = 'contract'
  const evidence: Partial<TrialEvidence> = {}
  let executed = false
  let started = 0
  try {
    const descriptor = validateExtensionCandidate(request.descriptor)
    const inputBytes = 16 * 2 ** 20
    const samples = Object.entries(request.inputs ?? {})
    if (samples.length > 128 || samples.reduce((n, [, data]) => n + Buffer.byteLength(data), 0) > inputBytes)
      throw new ReleaseError('INVALID_PAYLOAD')
    const inputs = samples.map(([name, data]) => ({ name, data: Buffer.from(data) }))
    const invocation = extensionInvocation(descriptor, request.params, inputs.map(file => file.name))
    if (Buffer.byteLength(canonical(invocation)) > 2 ** 20) throw new ReleaseError('INVALID_MANIFEST')
    evidence.protocol = invocation.request.protocol
    evidence.descriptor_sha256 = digest(descriptor)
    evidence.request_sha256 = digest({ invocation, inputs: inputs.map(({ name, data }) => ({ name, sha256: sha(data) })) })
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
          trustDomain: 'local-authoring', keyFingerprint: signature.key_fingerprint,
          revocationPublicKeyPem: authority.export({ type: 'spki', format: 'pem' }).toString(),
          revocationCheckpoint: checkpoint,
        },
        trialAuthorization: seal({ schema: 'gis.extension.trial.v1', root, manifest_sha256, checkpoint }, privateKey),
      }
      const image = descriptor.image_profile === 'sci' ? 'sci' : 'gis-oci-cpu'
      const oci = usesOci(image)
      const sandbox: TrialSandbox = {
        backend: oci ? 'L1_OCI' : 'L1_BWRAP',
        image: image === 'sci' ? 'gis-oci-sci:v9' : oci ? 'gis-oci-cpu:v7' : 'cpu',
        network: 'none', exitCode: null, durationMs: 0,
      }
      evidence.sandbox = sandbox
      phase = 'sandbox'
      started = performance.now()
      const readback = await withSandbox({
        root, worker: extensionWorker, image, inputs: [], inputBytes,
        outputBytes: 16 * 2 ** 20, stdoutBytes: 8192, governance: { cpuThreads: 1, gdalCacheMiB: 16 },
        extensionSnapshot,
      }, signal, async (job) => {
        for (const { name, data } of inputs) await job.prepare(name, data)
        const { outputs } = await job.run(invocation)
        executed = true
        sandbox.exitCode = 0
        phase = 'readback'
        const checked = await readExtensionResult(job, outputs, descriptor)
        phase = 'cleanup'
        return checked
      })
      sandbox.durationMs = Math.round(performance.now() - started)
      return { sandbox, readback, audit, payload_sha256, manifest_sha256 }
    })
    return receipt({
      ...result, protocol: evidence.protocol, descriptor_sha256: evidence.descriptor_sha256,
      request_sha256: evidence.request_sha256, executed: true, passed: true,
    })
  } catch (error) {
    if (evidence.sandbox) evidence.sandbox.durationMs = Math.round(performance.now() - started)
    const code = error instanceof SandboxError || error instanceof ReleaseError ? error.code
      : error instanceof DOMException ? error.name : 'TRIAL_FAILED'
    if (code === 'AUDIT_UNAVAILABLE') phase = 'audit'
    if (code === 'CLEANUP_FAILED' || code === 'OUTCOME_UNKNOWN') phase = 'cleanup'
    if (code === 'PROCESS_FAILED') executed = true
    return receipt({ ...evidence, executed, passed: false, error: { phase, code } })
  }
}

/** Model-safe trial and audit diagnostics. The Host owns the single repair attempt. */
import type { StaticAuditResult } from './extension-audit.ts'
import type { TrialReceipt } from './extension-trial.ts'
import { isPayloadPath } from './snapshot-fs.ts'

type AuditFinding = StaticAuditResult['findings'][number]
type AuditDiagnostics = Pick<StaticAuditResult, 'findings' | 'security' | 'truncated'>
type TrialPhase = Extract<TrialReceipt, { passed: false }>['error']['phase']
type SelfRepair = 'once' | 'stop'

const auditDetails: Record<AuditFinding['rule'], string> = {
  NETWORK: 'Network access is forbidden.',
  PROCESS: 'Process creation is forbidden.',
  DYNAMIC_CODE: 'Dynamic evaluation and reflection are forbidden.',
  DESERIALIZATION: 'Unsafe deserialization is forbidden.',
  NATIVE: 'Native imports and executable payload files are forbidden.',
  SECRET: 'Environment access and sensitive paths are forbidden.',
  SYNTAX: 'Use valid UTF-8 Python source.',
  ENTRYPOINT: 'Define one undecorated synchronous function taking exactly one request argument.',
}

function safeFile(path: string): string {
  // Omit credential-like path segments and long encoded values before exposing a source location.
  if (Buffer.byteLength(path) <= 192 && isPayloadPath(path)
    && /^[\p{L}\p{N}_.\/-]+$/u.test(path)
    && !/(?:^|\/)(?:\.ssh|\.gnupg|(?:private|signing)[_-]?keys?)(?:\/|$)|[A-Z0-9_-]{32,}/iu.test(path)) return path
  return '[redacted]'
}

/** Project at most 16 findings. Security findings and scanner truncation require an immediate stop.
 * @param audit - Audit result for the exact staged payload.
 * @returns Candidate locations, fixed policy details, and eligibility for one repair on failure.
 */
export function projectAuditDiagnostics(audit: StaticAuditResult):
  | { passed: true; findings: [] }
  | ({ passed: false; selfRepair: SelfRepair } & AuditDiagnostics) {
  if (audit.passed) return { passed: true, findings: [] }
  const { findings, security, truncated } = audit
  const canRepair = !security && !truncated && findings.length > 0
    && findings.every(({ rule }) => rule === 'SYNTAX' || rule === 'ENTRYPOINT')
  return {
    passed: false, selfRepair: canRepair ? 'once' : 'stop',
    ...(security && { security }), ...(truncated && { truncated }),
    findings: findings.slice(0, 16).map(({ rule, severity, file, line }) => ({
      rule, severity, file: safeFile(file), line, detail: auditDetails[rule],
    })),
  }
}

const trialDetails: Partial<Record<string, { detail: string; repairPhase?: TrialPhase }>> = {
  INVALID_MANIFEST: { detail: 'Check the descriptor, entrypoint, sample arguments and kind-specific fields.', repairPhase: 'contract' },
  INVALID_PAYLOAD: { detail: 'The payload did not meet file safety or size requirements.' },
  INVALID_PARAMETERS: { detail: 'Check the declared Processing trial parameters.', repairPhase: 'staging' },
  AUDIT_REQUIRED: { detail: 'The candidate requires a passing audit.' },
  AUDIT_UNAVAILABLE: { detail: 'The offline source audit could not finish.' },
  EXTENSION_AUDIT_FAILED: { detail: 'The Processing artifact did not pass the offline policy audit.' },
  PROCESS_FAILED: { detail: 'Check that the handler can process the sample and return the declared result.', repairPhase: 'sandbox' },
  OUTPUT_QC_FAILED: { detail: 'Check the returned value schema and the exact list of output files.', repairPhase: 'readback' },
  OUTPUT_CHANGED: { detail: 'An output changed during independent readback.' },
  CLEANUP_FAILED: { detail: 'Cleanup requires Host inspection.' },
  OUTCOME_UNKNOWN: { detail: 'The Host must reconcile the trial outcome before continuing.' },
  PUBLICATION_UNKNOWN: { detail: 'The Host must verify the published state before continuing.' },
  KEY_INVALID: { detail: 'The Host must verify the pinned signing key.' },
  SIGNATURE_INVALID: { detail: 'The Host must verify the snapshot signature.' },
  REVOKED: { detail: 'The extension or its signer was revoked.' },
  EXTENSION_REVOKED: { detail: 'The extension or its signer was revoked.' },
  REVOCATION_INVALID: { detail: 'The Host must verify the revocation log and pinned checkpoint.' },
  REVOCATION_IO: { detail: 'The Host must inspect the revocation log and pinned checkpoint.' },
  EXTENSION_REVOCATION_INVALID: { detail: 'The Host must verify the revocation log and pinned checkpoint.' },
  EXTENSION_SNAPSHOT_INVALID: { detail: 'The Host must verify the pinned snapshot and payload.' },
  EXTENSION_NOT_ACTIVE: { detail: 'The Host must verify the active snapshot selection.' },
  INVALID_ACTIVE: { detail: 'The Host must verify the active snapshot selection.' },
  RELEASE_INVALID: { detail: 'The Host must verify the release evidence.' },
  VERIFIER_UNAVAILABLE: { detail: 'The Host must check the offline snapshot verifier.' },
  CAPABILITY_NOT_APPROVED: { detail: 'The Host refused the Processing artifact or its authorization.' },
  APPROVAL_REQUIRED: { detail: 'The Host must obtain authenticated approval.' },
  APPROVAL_DIGEST_MISMATCH: { detail: 'The Host must verify the approved input digest.' },
  PATH_DENIED: { detail: 'The Host refused access to a path.' },
  PATH_CHANGED: { detail: 'A checked path changed during the trial.' },
  INPUT_CHANGED: { detail: 'A staged input changed during the trial.' },
  SECRET_DENIED: { detail: 'Sensitive material was refused.' },
  IMAGE_MISMATCH: { detail: 'The Host must verify the pinned offline image.' },
  BACKEND_UNAVAILABLE: { detail: 'The Host must check the configured offline runtime.' },
  AbortError: { detail: 'The trial was cancelled.' },
  TimeoutError: { detail: 'The trial exceeded its time limit.' },
  CANCELLED: { detail: 'The trial was cancelled.' },
  TIMEOUT: { detail: 'The trial exceeded its time limit.' },
}

/** Project trial diagnostics for a model that may revise a candidate once.
 * @param trial - Original evidence held by the Host.
 * @returns Pass or bounded failure details. Only recognized candidate failures allow repair. The Host checks its remaining repair budget.
 */
export function projectTrialDiagnostics(trial: TrialReceipt):
  | { passed: true }
  | {
    passed: false
    selfRepair: SelfRepair
    error: { phase: TrialPhase; code: string; detail: string }
    audit?: AuditDiagnostics
  } {
  if (trial.passed) return { passed: true }
  const { phase, code } = trial.error
  const advice = Object.hasOwn(trialDetails, code) ? trialDetails[code] : undefined
  const audit = trial.audit?.passed === false ? projectAuditDiagnostics(trial.audit) : undefined
  const failedAudit = audit?.passed === false ? audit : undefined
  const auditedRepair = phase === 'audit' && code === 'AUDIT_REQUIRED' && failedAudit?.selfRepair === 'once'
  const canRepair = (advice?.repairPhase === phase || auditedRepair) && failedAudit?.selfRepair !== 'stop'
  return {
    passed: false, selfRepair: canRepair ? 'once' : 'stop',
    error: {
      phase, code: advice ? code : 'TRIAL_FAILED',
      detail: phase === 'cleanup' ? 'Stop and ask the Host to verify cleanup.'
        : advice?.detail ?? 'The trial failed. Ask the Host to inspect the failure.',
    },
    ...(failedAudit && { audit: { findings: failedAudit.findings,
      ...(failedAudit.security && { security: failedAudit.security }),
      ...(failedAudit.truncated && { truncated: failedAudit.truncated }) } }),
  }
}

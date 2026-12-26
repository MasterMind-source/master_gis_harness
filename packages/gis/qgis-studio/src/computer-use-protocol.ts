/** Owner-only desktop commands. The Host keeps approval claims and the original target private. */
import { z } from 'zod'

const digest = z.string().regex(/^[0-9a-f]{64}$/u)
const generation = z.int().positive()
const controller = z.strictObject({ controllerInstanceId: z.uuidv4() })
const desktop = z.strictObject({ projectId: digest, desktopGeneration: generation })
const held = controller.extend({ leaseGeneration: generation })
const nonce = z.string().regex(/^[0-9a-f]{64}$/u)
const decision = held.extend({ nonce })
const coordinate = z.int().min(0).max(65535)

/** One left click, literal single-line text or one navigation key. No scripts or key sequences. */
export const computerUseTarget = z.discriminatedUnion('actionCategory', [
  z.strictObject({ actionCategory: z.literal('click'), x: coordinate, y: coordinate }),
  z.strictObject({ actionCategory: z.literal('type'), text: z.string().min(1).max(512)
    .refine(value => value.isWellFormed() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) }),
  z.strictObject({ actionCategory: z.literal('hotkey'), key: z.enum(['Escape', 'Tab', 'Enter', 'Left', 'Right', 'Up', 'Down']) }),
])

/** Parsed target with coordinates in the complete desktop PNG. */
export type ComputerUseTarget = z.output<typeof computerUseTarget>

/** Control generations increase independently of the Mode A project generation. */
export const computerUseLease = held.extend({
  ownerId: z.string().min(1).max(256), sessionId: z.string().min(1).max(256), ...desktop.shape,
})

/** Host registry entry authenticated by its random opaque nonce. Expiry is in Unix milliseconds. */
export const computerUseApproval = computerUseLease.extend({
  frameDigest: digest, targetSpecDigest: digest, actionCategory: z.enum(['click', 'type', 'hotkey']),
  nonce, expiresAt: z.int().positive(),
})

/** Private identity of one controller on one desktop. */
export type ComputerUseLease = z.output<typeof computerUseLease>
/** Complete single-use claims kept by the Studio instance. */
export type ComputerUseApproval = z.output<typeof computerUseApproval>

/** Strict request bodies keyed by the Gateway method. Identity and authority never come from the body. */
export const computerUseCommand = z.discriminatedUnion('method', [
  z.strictObject({ method: z.literal('getLeaseStatus'), request: controller }),
  z.strictObject({ method: z.literal('acquireLease'), request: controller.extend(desktop.shape) }),
  z.strictObject({ method: z.literal('releaseLease'), request: held }),
  z.strictObject({ method: z.literal('proposeAction'), request: held.extend({ frameDigest: digest, target: computerUseTarget }) }),
  z.strictObject({ method: z.literal('approveAction'), request: decision }),
  z.strictObject({ method: z.literal('rejectAction'), request: decision }),
  z.strictObject({ method: z.literal('emergencyStop'), request: desktop }),
  z.strictObject({ method: z.literal('getAuditLog'), request: controller }),
])

/** Validated RPC method and its request. */
export type ComputerUseCommand = z.output<typeof computerUseCommand>

/** Pending approval shown only to the controller. Text content stays on the Host. */
export type ComputerUsePending = Pick<ComputerUseApproval, 'nonce' | 'expiresAt' | 'frameDigest' | 'targetSpecDigest'> & {
  preview: Exclude<ComputerUseTarget, { actionCategory: 'type' }> | { actionCategory: 'type'; length: number }
}

/** Public desktop identity and controller-relative lease state. */
export interface ComputerUseStatus {
  desktop: z.output<typeof desktop> | null
  held: boolean
  leaseGeneration: number | null
  revokedGeneration: number
  emergencyStopped: boolean
  executing: boolean
  pending: ComputerUsePending | null
}

/** Redacted Session history. No tokens, identifiers for peers, input values, digests or screenshots. */
export interface ComputerUseAudit {
  timestamp: number
  leaseGeneration: number | null
  event: 'acquired' | 'released' | 'revoked' | 'proposed' | 'rejected' | 'expired' | 'stale' | 'executing'
    | 'executed' | 'unavailable' | 'unknown' | 'stopped'
  actionCategory: ComputerUseTarget['actionCategory'] | null
}

/** Successful calls return current status. Only getAuditLog includes history. */
export type ComputerUseResult =
  | { ok: true; status: ComputerUseStatus; entries?: ComputerUseAudit[] }
  | {
    ok: false
    code: 'DENIED' | 'INVALID_INPUT' | 'BUSY' | 'STALE_LEASE' | 'STALE_FRAME' | 'INVALID_APPROVAL'
      | 'EMERGENCY_STOPPED' | 'EXECUTOR_UNAVAILABLE' | 'OUTCOME_UNKNOWN' | 'UNAVAILABLE'
  }

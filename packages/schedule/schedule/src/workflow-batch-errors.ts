/** Classifications accepted from the guarded tool executor and recorded in batch summaries. */
import { WorkflowExecutionError, type WorkflowContentOptions } from '@deepseek-ai/dsh-gis-agent-planning'
import { z } from 'zod'

/** Business outcomes that a Host may explicitly allow a table-driven workflow to skip. */
export const workflowBusinessErrorCodes = [
  'BUSINESS_DATA_EMPTY', 'BUSINESS_VALIDATION_FAILED', 'BUSINESS_NO_VALID_PIXELS', 'BUSINESS_RULE_REJECTED',
] as const

/** A classified business outcome with no committed or uncertain publication. */
export type WorkflowBusinessErrorCode = typeof workflowBusinessErrorCodes[number]

/** Deployment allowlist for sample-level business skips. An omitted or empty list stops on any failure. */
export interface WorkflowBatchPolicy {
  readonly content?: Omit<WorkflowContentOptions, 'workspaceRoot' | 'signal' | 'discovery'>
  readonly skipBusinessErrors?: readonly WorkflowBusinessErrorCode[]
}

const businessCode = z.enum(workflowBusinessErrorCodes)
const toolFailure = z.object({ message: z.string(), info: z.object({
  name: z.string(), code: z.string(), metrics: z.record(z.string(), z.number()).optional(),
  publicationOutcome: z.literal('unknown').optional(),
}) })

/** Identify a tool failure eligible for the Host's business-skip policy.
 * @param error - Tool executor failure.
 * @returns A business code only for a classified tool failure with known publication and no resource-limit evidence.
 */
export function classifiedWorkflowBusinessError(error: unknown): WorkflowBusinessErrorCode | undefined {
  const info = workflowToolFailure(error)
  if (info && info.publicationOutcome === undefined && info.metrics === undefined &&
    info.name !== 'ToolLimitError' && isWorkflowBusinessError(info.code)) return info.code
}

/** Validate the recorded details of a tool failure before classifying it.
 * @param error - Failure returned by the workflow executor.
 * @returns Trusted structured failure details, when the tool bridge provided them.
 */
export function workflowToolFailure(error: unknown): z.output<typeof toolFailure>['info'] | undefined {
  if (!(error instanceof WorkflowExecutionError) || error.code !== 'TOOL_FAILED') return
  return toolFailure.safeParse(error.cause).data?.info
}

/** Match the code against the supported business outcomes.
 * @param code - Persisted or executor-reported error code.
 * @returns Whether the code is explicitly eligible for a business skip.
 */
export function isWorkflowBusinessError(code: string): code is WorkflowBusinessErrorCode {
  return businessCode.safeParse(code).success
}

/** Select the persisted code for a stopped batch, with priority for uncertain publication.
 * @param error - Failure and any private diagnostics from the executor.
 * @returns A code suitable for persistence, or undefined for an unclassified failure.
 */
export function workflowBatchFailureCode(error: unknown): string | undefined {
  const info = workflowToolFailure(error)
  if (info?.publicationOutcome === 'unknown') return 'PUBLICATION_UNKNOWN'
  const cause = error instanceof WorkflowExecutionError && error.code === 'TOOL_FAILED' ? error.cause : error
  const code = info?.code ?? (cause instanceof Error && 'code' in cause ? cause.code : undefined)
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/u.test(code) && !isWorkflowBusinessError(code)
    ? code : undefined
}

const businessSummaries: Record<WorkflowBusinessErrorCode, string> = {
  BUSINESS_DATA_EMPTY: 'The input data is empty.',
  BUSINESS_VALIDATION_FAILED: 'The input data failed business validation.',
  BUSINESS_NO_VALID_PIXELS: 'The input contains no valid pixels.',
  BUSINESS_RULE_REJECTED: 'The input did not meet a business rule.',
}

/** Describe a batch outcome for inclusion in a delivery report.
 * @param code - Safe persisted error code.
 * @returns A summary without tool arguments or private diagnostics.
 */
export function workflowBatchErrorSummary(code: string): string {
  if (isWorkflowBusinessError(code)) return businessSummaries[code]
  if (code === 'NOT_DISPATCHED') return 'The workflow stopped before this sample finished.'
  if (code === 'UNVERIFIED_RESULT') return 'The workflow could not verify the tool outcome.'
  if (code === 'OOM' || code === 'OUT_OF_MEMORY' || code === 'MEMORY_LIMIT') return 'Execution exceeded available memory.'
  return 'The workflow stopped (' + code + ').'
}

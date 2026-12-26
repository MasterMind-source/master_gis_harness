/** Schedule failures for invalid inputs and corrupt stored data. */
import type { ScheduleInputErrorCode } from '../types.ts'

/** Error from malformed or transition-invalid durable Schedule data. */
export class ScheduleLogError extends Error {
  /** Stable machine-readable error code. */
  readonly code = 'corrupt_schedule_log' as const

  /**
   * Construct a durable-log failure.
   * @param message - Package-specific violated invariant.
   */
  constructor(message: string) {
    super(message)
    this.name = 'ScheduleLogError'
  }
}

/** Error from a model-supplied Schedule rule or target Session that cannot become a record. */
export class ScheduleInputError extends Error {
  /** Stable public Schedule input code. */
  readonly code: ScheduleInputErrorCode

  /**
   * Construct a stable input failure.
   * @param code - Public Schedule error discriminator.
   * @param message - Stable public diagnostic.
   * @param options - Optional contained implementation cause.
   */
  constructor(
    code: ScheduleInputErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'ScheduleInputError'
    this.code = code
  }
}

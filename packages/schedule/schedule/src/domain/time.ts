/** Shared Schedule timing validation and recurrence normalization. */
import { Temporal } from '@js-temporal/polyfill'
import {
  Cron, RRule, canonicalizeTimeZone as canonicalizeSharedTimeZone,
  formatFourDigitYearInstant, isFourDigitYearInstant,
} from '@deepseek-ai/dsh-util-time'
import type { RecurrenceResult, TimeZoneRejection } from '@deepseek-ai/dsh-util-time'
import { ScheduleInputError, ScheduleLogError } from './errors.ts'

/** Minimum supported fixed-rate interval. */
export const MIN_EVERY_INTERVAL_SECONDS = 60

/** One latest-only recurring decision derived without enumerating a backlog. */
export interface RecurringOccurrence {
  /** Latest occurrence due at the decision time. */
  readonly occurrenceAt: string
  /** First eligible target after the decision, or exhaustion. */
  readonly nextScheduledAt?: string
}

/**
 * Map one shared zone rejection onto the stable Schedule input code.
 * @param reason - Reason the shared vocabulary refused the name.
 * @param cause - Platform refusal the shared vocabulary caught, when it carried one.
 * @returns The public Schedule diagnostic for that refusal.
 */
function timeZoneError(reason: TimeZoneRejection, cause?: unknown): ScheduleInputError {
  const options = cause === undefined ? undefined : { cause }
  switch (reason) {
    case 'blank':
    case 'padded':
    case 'not_area_location':
    case 'unsupported':
      return new ScheduleInputError('invalid_time_zone', 'time_zone must be UTC or a valid IANA Area/Location name.', options)
    /* v8 ignore next 2 -- the shared parser does not answer not_canonical_shape for a canonical zone. */
    case 'not_canonical_shape':
      return new ScheduleInputError('invalid_time_zone', 'time_zone must resolve to UTC or an IANA Area/Location name.', options)
    /* v8 ignore next 3 -- TimeZoneRejection is closed; this arm only makes adding a reason a compile error. */
    default: {
      const unreachable: never = reason
      return unreachable
    }
  }
}

/**
 * Validate and canonicalize one raw IANA time-zone selector.
 * @param value - Candidate `UTC` or IANA Area/Location name.
 * @returns The runtime's canonical IANA name.
 */
export function canonicalizeTimeZone(value: string): string {
  const resolved = canonicalizeSharedTimeZone(value)
  if (resolved.kind === 'rejected') throw timeZoneError(resolved.reason, resolved.cause)
  return resolved.timeZone
}

/**
 * Require a safe, representable, strictly future UTC target.
 * @param epoch - Candidate target in epoch milliseconds.
 * @param now - Exclusive lower bound in epoch milliseconds.
 * @returns The canonical UTC instant; an out-of-range or past target throws ScheduleInputError.
 */
export function futureInstant(epoch: number, now: number): string {
  const instant = formatFourDigitYearInstant(epoch)
  if (!Number.isSafeInteger(now) || instant === undefined) {
    throw new ScheduleInputError(
      'time_out_of_range',
      'The scheduled time must be representable as a four-digit-year RFC 3339 UTC instant.',
    )
  }
  if (epoch <= now) {
    throw new ScheduleInputError('not_future', 'The scheduled time must be strictly in the future.')
  }
  return instant
}

/**
 * Resolve a wall-clock rule only when its decision is at a representable four-digit-year instant.
 * @param selector - Rule kind named in the failure message.
 * @param acceptedAt - Explicit wall-clock decision time in epoch milliseconds.
 * @returns The validated decision time.
 */
export function acceptedDecision(selector: string, acceptedAt: number): number {
  if (!isFourDigitYearInstant(acceptedAt)) {
    throw new ScheduleLogError(`${selector} acceptedAt must be a representable four-digit-year instant`)
  }
  return acceptedAt
}

const LOCAL_CLOCK_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?$/

/**
 * Parse one strict local clock time shared by the wall-clock selectors.
 * @param value - Candidate `HH:mm:ss` time with optional one-to-three fractional digits.
 * @param selector - Public selector name used in the diagnostic.
 * @returns The parsed plain time; malformed input throws ScheduleInputError.
 */
function localClockTime(value: string, selector: string): Temporal.PlainTime {
  if (!LOCAL_CLOCK_TIME.test(value)) {
    throw new ScheduleInputError(
      'invalid_rule',
      `${selector}.time must use HH:mm:ss with optional 1-3 fractional digits, without leap seconds or 24:00.`,
    )
  }
  return Temporal.PlainTime.from(value)
}

/**
 * Parse one strict local clock time accepted by the daily selector.
 * @param value - Candidate `HH:mm:ss` time with optional one-to-three fractional digits.
 * @returns The parsed plain time; malformed input throws ScheduleInputError.
 */
export function dailyTime(value: string): Temporal.PlainTime {
  return localClockTime(value, 'daily')
}

/**
 * Parse one strict local clock time accepted by the weekly selector.
 * @param value - Candidate `HH:mm:ss` time with optional one-to-three fractional digits.
 * @returns The parsed plain time; malformed input throws ScheduleInputError.
 */
export function weeklyTime(value: string): Temporal.PlainTime {
  return localClockTime(value, 'weekly')
}

/**
 * Normalize the explicit ISO weekday set of one weekly rule.
 * @param weekdays - Untrusted candidate weekday values.
 * @returns Frozen unique ascending weekdays from 1 (Monday) through 7 (Sunday).
 */
export function normalizeWeekdays(weekdays: unknown): number[] {
  if (!Array.isArray(weekdays) || weekdays.length === 0) {
    throw new ScheduleInputError('invalid_rule', 'weekly.weekdays must be a non-empty array of ISO weekday numbers.')
  }
  const unique = new Set<number>()
  for (const weekday of weekdays as unknown[]) {
    if (typeof weekday !== 'number' || !Number.isInteger(weekday) || weekday < 1 || weekday > 7) {
      throw new ScheduleInputError(
        'invalid_rule', 'Each weekly.weekdays entry must be an integer from 1 (Monday) through 7 (Sunday).',
      )
    }
    if (unique.has(weekday)) {
      throw new ScheduleInputError('invalid_rule', `weekly.weekdays must not repeat weekday ${weekday}.`)
    }
    unique.add(weekday)
  }
  const ordered = [...unique].sort((left, right) => left - right)
  Object.freeze(ordered)
  return ordered
}

/**
 * Read a prepared rule or map a time-parser rejection to a ScheduleInputError.
 * @param result - Shared recurrence parser result.
 * @returns The prepared rule.
 */
export function readRecurrence<T>(result: RecurrenceResult<T>): T {
  if (result.kind === 'accepted') return result.rule
  const codes = { syntax: 'invalid_rule', time_zone: 'invalid_time_zone', density: 'frequency_too_high' } as const
  throw new ScheduleInputError(codes[result.reason], result.detail, { cause: result.cause })
}

/**
 * Canonicalize one supported five-field Cron expression.
 * @param expression - Strict five-field input text.
 * @returns Canonical text preserving the Vixie day-matching semantics.
 */
export function canonicalizeCronExpression(expression: string): string {
  return readRecurrence(Cron.parse(expression, 'UTC')).expression
}

/**
 * Validate and normalize the supported RFC 5545 recurrence content.
 * @param value - Two-line DTSTART and RRULE input.
 * @returns The trimmed newline-separated recurrence; an unsupported rule throws ScheduleInputError.
 */
export function normalizeRRule(value: string): string {
  return readRecurrence(RRule.parse(value)).expression
}

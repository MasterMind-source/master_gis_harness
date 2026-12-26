/** Schedule title validation and decoding of durable Host task records. */
import { fourDigitYearEpoch } from '@deepseek-ai/dsh-util-time'
import type { InstantRejection } from '@deepseek-ai/dsh-util-time'
import type {
  AfterScheduleRecord, AtScheduleRecord, CronScheduleRecord, DailyScheduleRecord,
  EveryScheduleRecord, RRuleScheduleRecord, ScheduleId as ScheduleIdType, ScheduleRecord, WeeklyScheduleRecord,
} from '../types.ts'
import { ScheduleInputError, ScheduleLogError } from './errors.ts'
import {
  MIN_EVERY_INTERVAL_SECONDS, canonicalizeCronExpression, canonicalizeTimeZone, dailyTime,
  normalizeRRule, normalizeWeekdays, weeklyTime,
} from './time.ts'

/**
 * Brand a raw task id without changing its runtime value.
 * @param value - Raw task id.
 * @returns The same string with the Schedule brand.
 */
export function ScheduleId(value: string): ScheduleIdType {
  return value as ScheduleIdType
}

/**
 * Narrow an unknown value to a non-array object.
 * @param value - Value to inspect.
 * @returns Whether the value is a non-null, non-array object.
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Require exactly the named durable object keys.
 * @param value - Object to inspect.
 * @param expected - Complete allowed key set.
 * @returns Whether every expected key is present and no other key is present.
 */
export function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const allowed = new Set(expected)
  return expected.every(key => key in value) && Object.keys(value).every(key => allowed.has(key))
}

/** Maximum stored task title length. */
export const MAX_TITLE_LENGTH = 120

/** Stable diagnostic for a title that is missing or empty after trimming. */
export const REQUIRED_TITLE_MESSAGE = 'title is required and must be non-empty after trimming.'

/**
 * Validate the title supplied at creation.
 *
 * Creation requires an explicit title: a missing, blank-after-trim, or over-long
 * value throws instead of deriving a name from the instruction.
 * @param title - Task name supplied at creation.
 * @returns The trimmed title; an invalid title throws ScheduleInputError.
 */
export function scheduleTitle(title: string): string {
  if (typeof title !== 'string' || title.trim().length === 0) {
    throw new ScheduleInputError('invalid_prompt', REQUIRED_TITLE_MESSAGE)
  }
  const normalized = title.trim()
  if (normalized.length > MAX_TITLE_LENGTH) {
    throw new ScheduleInputError('invalid_prompt', `title must be at most ${MAX_TITLE_LENGTH} characters.`)
  }
  return normalized
}

/**
 * Validate one required stored title at the durable boundary.
 *
 * Only records written after titles became required are read: a missing,
 * blank-after-trim, untrimmed, or over-long stored title is invalid, and no name
 * is derived from the instruction.
 * @param value - Untrusted durable title field.
 * @returns The stored title; an invalid title throws ScheduleLogError.
 */
export function decodeStoredTitle(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ScheduleLogError(REQUIRED_TITLE_MESSAGE)
  }
  if (value.length > MAX_TITLE_LENGTH) {
    throw new ScheduleLogError(`title must be at most ${MAX_TITLE_LENGTH} characters`)
  }
  if (value.trim() !== value) {
    throw new ScheduleLogError('title must be a trimmed string')
  }
  return value
}

/**
 * Decode the required stored title of one durable Host record, then require its exact key set.
 *
 * The title decodes first so that a record without the key reports the title
 * diagnostic rather than the record's required-key list.
 * @param value - Untrusted durable record already known to be an object.
 * @param expected - Exact keys the record must carry, including `title`.
 * @param message - Diagnostic naming the record's required keys.
 * @returns The stored title; an invalid title or key set throws ScheduleLogError.
 */
function decodeRecordTitle(value: Record<string, unknown>, expected: readonly string[], message: string): string {
  const title = decodeStoredTitle(value['title'])
  if (!hasExactKeys(value, expected)) throw new ScheduleLogError(message)
  return title
}

/**
 * Validate one stable task id at the durable boundary.
 * @param value - Untrusted durable id field.
 * @returns The branded id; an invalid id throws ScheduleLogError.
 */
export function decodeId(value: unknown): ScheduleIdType {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) {
    throw new ScheduleLogError('schedule id must be a non-empty string without surrounding whitespace')
  }
  return ScheduleId(value)
}

/** Stable Schedule diagnostic for a `scheduledAt` outside the canonical profile. */
const NON_CANONICAL_INSTANT_MESSAGE = 'scheduledAt must be a canonical four-digit-year RFC 3339 UTC instant'

/**
 * Validate one canonical four-digit-year UTC instant at the durable boundary.
 * @param value - Untrusted durable instant field.
 * @returns The canonical instant; an invalid instant throws ScheduleLogError.
 */
export function decodeInstant(value: unknown): string {
  if (typeof value !== 'string') {
    throw new ScheduleLogError(NON_CANONICAL_INSTANT_MESSAGE)
  }
  const parsed = fourDigitYearEpoch(value)
  if (parsed.kind === 'rejected') throw new ScheduleLogError(instantDiagnostic(parsed.reason))
  return value
}

/**
 * Map one shared instant rejection onto the stable stored-data diagnostic.
 * @param reason - Reason the shared vocabulary refused the instant.
 * @returns The Schedule log diagnostic for that refusal.
 */
function instantDiagnostic(reason: InstantRejection): string {
  switch (reason) {
    case 'not_a_calendar_date':
      return 'scheduledAt is not a real UTC calendar instant'
    case 'not_rfc3339':
    case 'out_of_range':
    case 'invalid_numeric_offset':
      return NON_CANONICAL_INSTANT_MESSAGE
    /* v8 ignore next 3 -- the shared parser returns a closed rejection union. */
    default: {
      const unreachable: never = reason
      throw new ScheduleLogError(`unknown instant rejection ${String(unreachable)}`)
    }
  }
}

/** Decode a delayed one-shot Host record. */
function decodeAfterRecord(value: Record<string, unknown>): AfterScheduleRecord {
  const title = decodeRecordTitle(
    value,
    ['id', 'kind', 'title', 'prompt', 'afterSeconds', 'scheduledAt'],
    'after schedule must contain exactly id, kind, title, prompt, afterSeconds, and scheduledAt',
  )
  const prompt = value['prompt']
  if (typeof prompt !== 'string' || prompt.length === 0 || prompt.trim() !== prompt) {
    throw new ScheduleLogError('after prompt must be non-empty and already trimmed')
  }
  const afterSeconds = value['afterSeconds']
  if (!Number.isSafeInteger(afterSeconds) || (afterSeconds as number) <= 0) {
    throw new ScheduleLogError('afterSeconds must be a positive safe integer')
  }
  return Object.freeze({
    id: decodeId(value['id']),
    kind: 'after',
    title,
    prompt,
    afterSeconds: afterSeconds as number,
    scheduledAt: decodeInstant(value['scheduledAt']),
  })
}

/** Decode an absolute one-shot Host record. */
function decodeAtRecord(value: Record<string, unknown>): AtScheduleRecord {
  const title = decodeRecordTitle(
    value,
    ['id', 'kind', 'title', 'prompt', 'scheduledAt'],
    'at schedule must contain exactly id, kind, title, prompt, and scheduledAt',
  )
  const prompt = value['prompt']
  if (typeof prompt !== 'string' || prompt.length === 0 || prompt.trim() !== prompt) {
    throw new ScheduleLogError('at prompt must be non-empty and already trimmed')
  }
  return Object.freeze({
    id: decodeId(value['id']),
    kind: 'at',
    title,
    prompt,
    scheduledAt: decodeInstant(value['scheduledAt']),
  })
}

/** Decode a fixed-rate Host record. */
function decodeEveryRecord(value: Record<string, unknown>): EveryScheduleRecord {
  const title = decodeRecordTitle(
    value,
    ['id', 'kind', 'title', 'prompt', 'everySeconds', 'scheduledAt'],
    'every schedule must contain exactly id, kind, title, prompt, everySeconds, and scheduledAt',
  )
  const prompt = value['prompt']
  if (typeof prompt !== 'string' || prompt.length === 0 || prompt.trim() !== prompt) {
    throw new ScheduleLogError('every prompt must be non-empty and already trimmed')
  }
  const everySeconds = value['everySeconds']
  const interval = typeof everySeconds === 'number' ? everySeconds * 1_000 : Number.NaN
  if (!Number.isSafeInteger(everySeconds)
    || (everySeconds as number) < MIN_EVERY_INTERVAL_SECONDS
    || !Number.isSafeInteger(interval)) {
    throw new ScheduleLogError(`everySeconds must be a safe integer of at least ${MIN_EVERY_INTERVAL_SECONDS}`)
  }
  return Object.freeze({
    id: decodeId(value['id']),
    kind: 'every',
    title,
    prompt,
    everySeconds: everySeconds as number,
    scheduledAt: decodeInstant(value['scheduledAt']),
  })
}

/** Fail already-typed durable values without wrapping the stored-data diagnostic. */
function rethrowLogError(error: unknown): never {
  throw new ScheduleLogError(String(error))
}

/** Decode a Host daily rule without re-resolving its committed UTC target. */
function decodeDailyRecord(value: Record<string, unknown>): DailyScheduleRecord {
  const title = decodeRecordTitle(
    value,
    ['id', 'kind', 'title', 'prompt', 'time', 'timeZone', 'scheduledAt'],
    'daily schedule must contain exactly id, kind, title, prompt, time, timeZone, and scheduledAt',
  )
  const prompt = value['prompt']
  if (typeof prompt !== 'string' || prompt.length === 0 || prompt.trim() !== prompt) {
    throw new ScheduleLogError('daily prompt must be non-empty and already trimmed')
  }
  const time = value['time']
  const timeZone = value['timeZone']
  if (typeof time !== 'string' || typeof timeZone !== 'string') {
    throw new ScheduleLogError('daily time and timeZone must be strings')
  }
  let normalized: string
  try {
    normalized = dailyTime(time).toString({ fractionalSecondDigits: 3 })
    canonicalizeTimeZone(timeZone)
  } catch (error: unknown) {
    rethrowLogError(error)
  }
  if (time !== normalized) throw new ScheduleLogError('daily time must be normalized to HH:mm:ss.SSS')
  return Object.freeze({
    id: decodeId(value['id']), kind: 'daily', title, prompt, time, timeZone,
    scheduledAt: decodeInstant(value['scheduledAt']),
  })
}

/**
 * Decode a Host weekly rule without re-resolving its committed UTC target.
 * @param value - Untrusted durable record already identified as weekly.
 * @returns Detached frozen weekly record; malformed fields throw ScheduleLogError.
 */
function decodeWeeklyRecord(value: Record<string, unknown>): WeeklyScheduleRecord {
  const title = decodeRecordTitle(
    value,
    ['id', 'kind', 'title', 'prompt', 'time', 'timeZone', 'weekdays', 'scheduledAt'],
    'weekly schedule must contain exactly id, kind, title, prompt, time, timeZone, weekdays, and scheduledAt',
  )
  const prompt = value['prompt']
  if (typeof prompt !== 'string' || prompt.length === 0 || prompt.trim() !== prompt) {
    throw new ScheduleLogError('weekly prompt must be non-empty and already trimmed')
  }
  const time = value['time']
  const timeZone = value['timeZone']
  if (typeof time !== 'string' || typeof timeZone !== 'string') {
    throw new ScheduleLogError('weekly time and timeZone must be strings')
  }
  try {
    canonicalizeTimeZone(timeZone)
  } catch (error: unknown) {
    rethrowLogError(error)
  }
  let normalized: string
  try {
    normalized = weeklyTime(time).toString({ fractionalSecondDigits: 3 })
  } catch (error: unknown) {
    rethrowLogError(error)
  }
  if (time !== normalized) throw new ScheduleLogError('weekly time must be normalized to HH:mm:ss.SSS')
  // normalizeWeekdays proves the field is a number array before this check compares it to the decoded copy.
  const stored = value['weekdays'] as number[]
  let weekdays: number[]
  try {
    weekdays = normalizeWeekdays(stored)
  } catch (error: unknown) {
    rethrowLogError(error)
  }
  if (weekdays.some((weekday, index) => weekday !== stored[index])) {
    throw new ScheduleLogError('weekly weekdays must be normalized to unique ascending ISO weekday numbers')
  }
  return Object.freeze({
    id: decodeId(value['id']), kind: 'weekly', title, prompt, time, timeZone,
    weekdays, scheduledAt: decodeInstant(value['scheduledAt']),
  })
}

/**
 * Decode a Host cron rule without re-resolving its committed UTC target.
 * @param value - Untrusted durable record already identified as cron.
 * @returns Detached frozen cron record; malformed fields throw ScheduleLogError.
 */
function decodeCronRecord(value: Record<string, unknown>): CronScheduleRecord {
  const title = decodeRecordTitle(
    value,
    ['id', 'kind', 'title', 'prompt', 'expression', 'timeZone', 'scheduledAt'],
    'cron schedule must contain exactly id, kind, title, prompt, expression, timeZone, and scheduledAt',
  )
  const prompt = value['prompt']
  if (typeof prompt !== 'string' || prompt.length === 0 || prompt.trim() !== prompt) {
    throw new ScheduleLogError('cron prompt must be non-empty and already trimmed')
  }
  const expression = value['expression']
  const timeZone = value['timeZone']
  if (typeof expression !== 'string' || typeof timeZone !== 'string') {
    throw new ScheduleLogError('cron expression and timeZone must be strings')
  }
  try {
    canonicalizeTimeZone(timeZone)
  } catch (error: unknown) {
    rethrowLogError(error)
  }
  let canonical: string
  try {
    canonical = canonicalizeCronExpression(expression)
  } catch (error: unknown) {
    rethrowLogError(error)
  }
  if (expression !== canonical) throw new ScheduleLogError('cron expression must be canonical')
  return Object.freeze({
    id: decodeId(value['id']), kind: 'cron', title, prompt, expression, timeZone,
    scheduledAt: decodeInstant(value['scheduledAt']),
  })
}

/**
 * Decode a current Host task record.
 * @param value - Untrusted durable JSON record.
 * @returns Detached frozen record; malformed fields throw ScheduleLogError.
 */
export function decodeRRuleScheduleRecord(value: unknown): RRuleScheduleRecord {
  if (!isRecord(value) || value['kind'] !== 'rrule' || !hasExactKeys(value, ['id', 'kind', 'title', 'prompt', 'rrule', 'scheduledAt'])) {
    throw new ScheduleLogError('rrule schedule must contain exactly id, kind, title, prompt, rrule, and scheduledAt')
  }
  const title = decodeStoredTitle(value['title'])
  const prompt = value['prompt']
  const rrule = value['rrule']
  if (typeof prompt !== 'string' || prompt.length === 0 || prompt.trim() !== prompt) {
    throw new ScheduleLogError('schedule prompt must be non-empty and already trimmed')
  }
  if (typeof rrule !== 'string') throw new ScheduleLogError('schedule rrule must be a string')
  let normalized: string
  try {
    normalized = normalizeRRule(rrule)
  } catch (error: unknown) {
    throw new ScheduleLogError(`invalid schedule rrule: ${String(error)}`)
  }
  if (normalized !== rrule) throw new ScheduleLogError('schedule rrule must be normalized')
  return Object.freeze({
    id: decodeId(value['id']),
    kind: 'rrule',
    title,
    prompt,
    rrule,
    scheduledAt: decodeInstant(value['scheduledAt']),
  })
}

/**
 * Decode one of the seven current Host timing records without recomputing its committed occurrence.
 * @param value - Untrusted durable JSON record.
 * @returns Detached frozen record with its required title and authoritative timing fields.
 */
export function decodeScheduleRecord(value: unknown): ScheduleRecord {
  if (!isRecord(value)) throw new ScheduleLogError('schedule record must be an object')
  switch (value['kind']) {
    case 'after': return decodeAfterRecord(value)
    case 'at': return decodeAtRecord(value)
    case 'every': return decodeEveryRecord(value)
    case 'daily': return decodeDailyRecord(value)
    case 'weekly': return decodeWeeklyRecord(value)
    case 'cron': return decodeCronRecord(value)
    case 'rrule': return decodeRRuleScheduleRecord(value)
    default: throw new ScheduleLogError('schedule kind must be "after", "at", "every", "daily", "weekly", "cron", or "rrule"')
  }
}

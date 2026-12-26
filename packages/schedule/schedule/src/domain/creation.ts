/** Schedule selector validation and record creation for elapsed, absolute, and wall-clock rules. */
import { Cron, isFourDigitYearInstant, parseLocalCalendar, parseOffsetInstant, resolveLocalInstant } from '@deepseek-ai/dsh-util-time'
import type { LocalCalendarRejection, LocalCalendarTime } from '@deepseek-ai/dsh-util-time'
import type {
  AfterScheduleRecord, AtInput, AtScheduleRecord, CronInput, CronScheduleRecord, DailyInput, DailyScheduleRecord,
  EveryScheduleRecord, LocalAtInput, ScheduleId as ScheduleIdType, WeeklyInput, WeeklyScheduleRecord,
} from '../types.ts'
import { hasExactKeys, isRecord, scheduleTitle } from './decode.ts'
import { ScheduleInputError } from './errors.ts'
import { nextDailyTarget, nextWeeklyTarget } from './occurrence.ts'
import {
  MIN_EVERY_INTERVAL_SECONDS, canonicalizeCronExpression, canonicalizeTimeZone, dailyTime, futureInstant,
  normalizeWeekdays, readRecurrence, weeklyTime,
} from './time.ts'

/**
 * Validate a model after rule and compute its durable target.
 * @param id - Already allocated task id.
 * @param prompt - Reminder content supplied at creation.
 * @param afterSeconds - Requested positive delay.
 * @param now - Single rule-acceptance wall-clock sample in epoch milliseconds.
 * @param title - Required task name supplied at creation.
 * @returns Frozen durable after record.
 */
export function createAfterScheduleRecord(
  id: ScheduleIdType,
  prompt: string,
  afterSeconds: number,
  now: number,
  title: string,
): AfterScheduleRecord {
  const normalizedPrompt = prompt.trim()
  if (normalizedPrompt.length === 0) {
    throw new ScheduleInputError('invalid_prompt', 'prompt must be non-empty after trimming.')
  }
  if (!Number.isSafeInteger(afterSeconds) || afterSeconds <= 0) {
    throw new ScheduleInputError('invalid_rule', 'after_seconds must be a positive safe integer.')
  }
  const delay = afterSeconds * 1_000
  const target = now + delay
  return Object.freeze({
    id,
    kind: 'after',
    title: scheduleTitle(title),
    prompt: normalizedPrompt,
    afterSeconds,
    scheduledAt: futureInstant(target, now),
  })
}

/**
 * Validate an absolute selector and compute its sole durable UTC target.
 * @param id - Already allocated task id.
 * @param prompt - Reminder content supplied at creation.
 * @param at - Explicit-offset instant or structured local calendar value.
 * @param now - Single rule-acceptance wall-clock sample in epoch milliseconds.
 * @param title - Required task name supplied at creation.
 * @returns Frozen durable absolute one-shot record.
 */
export function createAtScheduleRecord(
  id: ScheduleIdType,
  prompt: string,
  at: AtInput,
  now: number,
  title: string,
): AtScheduleRecord {
  const normalizedPrompt = prompt.trim()
  if (normalizedPrompt.length === 0) {
    throw new ScheduleInputError('invalid_prompt', 'prompt must be non-empty after trimming.')
  }

  return Object.freeze({
    id,
    kind: 'at',
    title: scheduleTitle(title),
    prompt: normalizedPrompt,
    scheduledAt: futureInstant(parseAtInput(at), now),
  })
}

/** Parse strict local calendar fields without consulting a process time zone. */
function parseLocalAt(value: LocalAtInput): LocalCalendarTime {
  const parsed = parseLocalCalendar(value.date, value.time)
  if (parsed.kind === 'rejected') {
    throw new ScheduleInputError('invalid_rule', localCalendarDiagnostic(parsed.reason))
  }
  return parsed.time
}

/** Map one shared local-calendar rejection onto the stable Schedule diagnostic. */
function localCalendarDiagnostic(reason: LocalCalendarRejection): string {
  switch (reason) {
    case 'malformed':
      return 'Local at requires date YYYY-MM-DD and time HH:mm:ss with optional one-to-three digit milliseconds.'
    case 'not_a_calendar_date':
      return 'The at value must be a real ISO calendar date and time.'
    case 'out_of_range':
      return 'The local at value must be a real ISO calendar date and time.'
    /* v8 ignore next 3 -- the shared parser returns a closed rejection union. */
    default: {
      const unreachable: never = reason
      throw new Error(`unknown local calendar rejection ${String(unreachable)}`)
    }
  }
}

/** Resolve a local one-shot, rejecting nonexistent wall-clock times. */
function resolveLocalAt(parts: LocalCalendarTime, timeZone: string): number {
  const target = resolveLocalInstant(parts, timeZone)
  if (target === undefined) {
    throw new ScheduleInputError('invalid_rule', 'The local at time does not exist in the selected time zone.')
  }
  return target
}

/** Parse a strict RFC 3339 instant whose numeric offset is part of the input. */
function parseAtOffsetInstant(value: string): number {
  const parsed = parseOffsetInstant(value)
  if (parsed.kind === 'accepted') return parsed.epoch
  switch (parsed.reason) {
    case 'not_rfc3339':
      throw new ScheduleInputError(
        'invalid_rule',
        'at must use YYYY-MM-DDTHH:mm:ss with optional 1-3 digit fractional seconds and an explicit Z or numeric offset.',
      )
    case 'invalid_numeric_offset':
      throw new ScheduleInputError('invalid_rule', 'The at numeric offset is invalid.')
    case 'not_a_calendar_date':
    case 'out_of_range':
      throw new ScheduleInputError('invalid_rule', 'The at value must be a real ISO calendar date and time.')
    /* v8 ignore next 3 -- the shared parser returns a closed rejection union. */
    default: {
      const unreachable: never = parsed.reason
      throw new Error(`unknown instant rejection ${String(unreachable)}`)
    }
  }
}

/**
 * Parse an absolute selector without requiring it to be future.
 * @param at - Explicit-offset instant or strict local calendar input.
 * @returns Resolved epoch milliseconds; malformed input throws ScheduleInputError.
 */
export function parseAtInput(at: AtInput): number {
  let target: number
  if (typeof at === 'string') {
    target = parseAtOffsetInstant(at)
  } else if (isRecord(at)) {
    if (!hasExactKeys(at, ['date', 'time', 'time_zone'])) {
      throw new ScheduleInputError('invalid_rule', 'Local at must contain exactly date, time, and time_zone.')
    }
    if (typeof at['date'] !== 'string' || typeof at['time'] !== 'string') {
      throw new ScheduleInputError('invalid_rule', 'Local at date and time must be strings.')
    }
    const rawTimeZone = at['time_zone']
    if (typeof rawTimeZone !== 'string') {
      throw new ScheduleInputError('invalid_time_zone', 'time_zone must be a string.')
    }
    const local: LocalAtInput = {
      date: at['date'],
      time: at['time'],
      time_zone: rawTimeZone,
    }
    target = resolveLocalAt(parseLocalAt(local), canonicalizeTimeZone(rawTimeZone))
  } else {
    throw new ScheduleInputError('invalid_rule', 'at must be an explicit-offset string or local calendar object.')
  }

  return target
}

/**
 * Validate a fixed-rate selector and compute the first target of a new interval anchor.
 * @param id - Already allocated task id.
 * @param prompt - Reminder content supplied at creation.
 * @param everySeconds - Requested fixed safe-integer interval.
 * @param now - Single rule-acceptance wall-clock sample in epoch milliseconds.
 * @param title - Required task name supplied at creation.
 * @returns Frozen durable fixed-rate record.
 */
export function createEveryScheduleRecord(
  id: ScheduleIdType,
  prompt: string,
  everySeconds: number,
  now: number,
  title: string,
): EveryScheduleRecord {
  const normalizedPrompt = prompt.trim()
  if (normalizedPrompt.length === 0) {
    throw new ScheduleInputError('invalid_prompt', 'prompt must be non-empty after trimming.')
  }
  if (!Number.isSafeInteger(everySeconds)) {
    throw new ScheduleInputError('invalid_rule', 'every_seconds must be a safe integer.')
  }
  if (everySeconds < MIN_EVERY_INTERVAL_SECONDS) {
    throw new ScheduleInputError(
      'frequency_too_high',
      `every_seconds must be at least ${MIN_EVERY_INTERVAL_SECONDS}.`,
    )
  }
  const interval = everySeconds * 1_000
  const target = now + interval
  return Object.freeze({
    id,
    kind: 'every',
    title: scheduleTitle(title),
    prompt: normalizedPrompt,
    everySeconds,
    scheduledAt: futureInstant(target, now),
  })
}

/**
 * Create a daily wall-clock rule with a strictly future committed UTC target.
 * @param id - Already allocated task identity.
 * @param prompt - Reminder content supplied at creation.
 * @param daily - Strict local time and explicit IANA zone.
 * @param now - Single rule-acceptance wall-clock sample in epoch milliseconds.
 * @param title - Required task name supplied at creation.
 * @returns Frozen daily record; absent future dates throw time_out_of_range.
 */
export function createDailyScheduleRecord(
  id: ScheduleIdType,
  prompt: string,
  daily: DailyInput,
  now: number,
  title: string,
): DailyScheduleRecord {
  const normalizedPrompt = prompt.trim()
  if (normalizedPrompt.length === 0) {
    throw new ScheduleInputError('invalid_prompt', 'prompt must be non-empty after trimming.')
  }
  const { time, timeZone } = parseDailyInput(daily)
  if (!isFourDigitYearInstant(now)) {
    throw new ScheduleInputError('time_out_of_range', 'Daily creation time must be a representable four-digit-year UTC instant.')
  }
  const scheduledAt = nextDailyTarget(dailyTime(time), timeZone, now)
  if (scheduledAt === undefined) {
    throw new ScheduleInputError('time_out_of_range', 'No future daily occurrence is representable as a four-digit-year UTC instant.')
  }
  return Object.freeze({
    id, kind: 'daily', title: scheduleTitle(title), prompt: normalizedPrompt, time, timeZone, scheduledAt,
  })
}

/**
 * Normalize a daily selector without calculating a new committed target.
 * @param daily - Strict local time and explicit IANA zone.
 * @returns Normalized time and canonical zone; malformed input throws ScheduleInputError.
 */
export function parseDailyInput(daily: DailyInput): { readonly time: string; readonly timeZone: string } {
  if (!isRecord(daily) || !hasExactKeys(daily, ['time', 'time_zone']) || typeof daily['time'] !== 'string') {
    throw new ScheduleInputError(
      'invalid_rule', 'daily must contain exactly time and time_zone, with time HH:mm:ss and optional 1-3 fractional digits.',
    )
  }
  if (typeof daily['time_zone'] !== 'string') {
    throw new ScheduleInputError('invalid_time_zone', 'time_zone must be a string.')
  }
  return {
    time: dailyTime(daily['time']).toString({ fractionalSecondDigits: 3 }),
    timeZone: canonicalizeTimeZone(daily['time_zone']),
  }
}

/**
 * Create a weekly wall-clock rule with a strictly future committed UTC target.
 * @param id - Already allocated task identity.
 * @param prompt - Reminder content supplied at creation.
 * @param weekly - Strict local time, explicit IANA zone, and explicit ISO weekday set.
 * @param now - Single rule-acceptance wall-clock sample in epoch milliseconds.
 * @param title - Required task name supplied at creation.
 * @returns Frozen weekly record; absent future weekdays throw time_out_of_range.
 */
export function createWeeklyScheduleRecord(
  id: ScheduleIdType,
  prompt: string,
  weekly: WeeklyInput,
  now: number,
  title: string,
): WeeklyScheduleRecord {
  const normalizedPrompt = prompt.trim()
  if (normalizedPrompt.length === 0) {
    throw new ScheduleInputError('invalid_prompt', 'prompt must be non-empty after trimming.')
  }
  const { time, timeZone, weekdays } = parseWeeklyInput(weekly)
  if (!isFourDigitYearInstant(now)) {
    throw new ScheduleInputError('time_out_of_range', 'Weekly creation time must be a representable four-digit-year UTC instant.')
  }
  const scheduledAt = nextWeeklyTarget(weeklyTime(time), timeZone, weekdays, now)
  if (scheduledAt === undefined) {
    throw new ScheduleInputError('time_out_of_range', 'No future weekly occurrence is representable as a four-digit-year UTC instant.')
  }
  return Object.freeze({
    id, kind: 'weekly', title: scheduleTitle(title), prompt: normalizedPrompt, time, timeZone,
    weekdays, scheduledAt,
  })
}

/**
 * Create a cron wall-clock rule with a strictly future committed UTC target.
 * @param id - Already allocated task identity.
 * @param prompt - Reminder content supplied at creation.
 * @param cron - Strict five-field expression and explicit IANA zone.
 * @param now - Single rule-acceptance wall-clock sample in epoch milliseconds.
 * @param title - Required task name supplied at creation.
 * @returns Frozen cron record; absent future occurrences throw time_out_of_range.
 */
export function createCronScheduleRecord(
  id: ScheduleIdType,
  prompt: string,
  cron: CronInput,
  now: number,
  title: string,
): CronScheduleRecord {
  const normalizedPrompt = prompt.trim()
  if (normalizedPrompt.length === 0) {
    throw new ScheduleInputError('invalid_prompt', 'prompt must be non-empty after trimming.')
  }
  const { expression, timeZone } = parseCronInput(cron)
  if (!isFourDigitYearInstant(now)) {
    throw new ScheduleInputError('time_out_of_range', 'Cron creation time must be a representable four-digit-year UTC instant.')
  }
  const scheduledAt = readRecurrence(Cron.parse(expression, timeZone)).next(now)
  if (scheduledAt === undefined) {
    throw new ScheduleInputError('time_out_of_range', 'No future cron occurrence is representable as a four-digit-year UTC instant.')
  }
  return Object.freeze({
    id, kind: 'cron', title: scheduleTitle(title), prompt: normalizedPrompt, expression, timeZone, scheduledAt,
  })
}

/**
 * Normalize a weekly selector without calculating a new committed target.
 * @param weekly - Strict local time, explicit IANA zone, and explicit ISO weekday set.
 * @returns Normalized time, canonical zone, and unique ascending weekdays; malformed input throws ScheduleInputError.
 */
export function parseWeeklyInput(
  weekly: WeeklyInput,
): { readonly time: string; readonly timeZone: string; readonly weekdays: number[] } {
  if (!isRecord(weekly)
    || !hasExactKeys(weekly, ['time', 'time_zone', 'weekdays'])
    || typeof weekly['time'] !== 'string') {
    throw new ScheduleInputError(
      'invalid_rule',
      'weekly must contain exactly time, time_zone, and weekdays, with time HH:mm:ss and optional 1-3 fractional digits.',
    )
  }
  if (typeof weekly['time_zone'] !== 'string') {
    throw new ScheduleInputError('invalid_time_zone', 'time_zone must be a string.')
  }
  return {
    time: weeklyTime(weekly['time']).toString({ fractionalSecondDigits: 3 }),
    timeZone: canonicalizeTimeZone(weekly['time_zone']),
    weekdays: normalizeWeekdays(weekly['weekdays']),
  }
}

/**
 * Normalize a cron selector without calculating a new committed target.
 * @param cron - Strict five-field expression and explicit IANA zone.
 * @returns The canonical expression and canonical zone; malformed input throws ScheduleInputError.
 */
export function parseCronInput(cron: CronInput): { readonly expression: string; readonly timeZone: string } {
  if (!isRecord(cron) || !hasExactKeys(cron, ['expression', 'time_zone']) || typeof cron['expression'] !== 'string') {
    throw new ScheduleInputError(
      'invalid_rule', 'cron must contain exactly expression and time_zone, with a five-field cron expression.',
    )
  }
  if (typeof cron['time_zone'] !== 'string') {
    throw new ScheduleInputError('invalid_time_zone', 'time_zone must be a string.')
  }
  return {
    expression: canonicalizeCronExpression(cron['expression']),
    timeZone: canonicalizeTimeZone(cron['time_zone']),
  }
}

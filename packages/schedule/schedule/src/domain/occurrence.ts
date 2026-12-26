/** First-target searches and latest-only recurring Schedule decisions. */
import { Temporal } from '@js-temporal/polyfill'
import {
  Cron, MAX_FOUR_DIGIT_YEAR_MS, MIN_FOUR_DIGIT_YEAR_MS, isFourDigitYearInstant, resolveLocalInstant,
} from '@deepseek-ai/dsh-util-time'
import type {
  CronScheduleRecord, DailyScheduleRecord, EveryScheduleRecord, RecurringScheduleRecord,
  ScheduleRecord, WeeklyScheduleRecord,
} from '../types.ts'
import { ScheduleLogError } from './errors.ts'
import { resolveRRuleOccurrence } from './rrule.ts'
import { acceptedDecision, dailyTime, normalizeWeekdays, readRecurrence, weeklyTime, type RecurringOccurrence } from './time.ts'

/** Timing fields one fixed-rate decision needs from its record. */
type EveryOccurrenceInput = Pick<EveryScheduleRecord, 'everySeconds' | 'scheduledAt'>

/**
 * Resolve one fixed-rate decision without enumerating missed occurrences.
 * @param record - Active record whose target is the earliest unaccepted occurrence.
 * @param acceptedAt - Wall-clock decision time in epoch milliseconds.
 * @returns The latest due occurrence and first strictly future target, if representable.
 */
export function resolveEveryOccurrence(
  record: EveryOccurrenceInput,
  acceptedAt: number,
): RecurringOccurrence {
  const target = Date.parse(record.scheduledAt)
  const interval = record.everySeconds * 1_000
  if (!isFourDigitYearInstant(acceptedAt)) {
    throw new ScheduleLogError('every acceptedAt must be a representable four-digit-year instant')
  }
  if (!Number.isSafeInteger(interval) || interval <= 0) {
    throw new ScheduleLogError('every interval milliseconds must be a positive safe integer')
  }
  if (acceptedAt < target) {
    throw new ScheduleLogError('every dispatch cannot precede the active scheduledAt')
  }
  const steps = Math.floor((acceptedAt - target) / interval)
  const occurrence = target + steps * interval
  /* v8 ignore next -- bounded operands and a quotient-derived product stay safe. */
  if (!Number.isSafeInteger(occurrence) || occurrence < target || occurrence > acceptedAt) {
    throw new ScheduleLogError('every occurrence arithmetic must stay within the accepted interval')
  }
  const occurrenceAt = new Date(occurrence).toISOString()
  const next = occurrence + interval
  if (!isFourDigitYearInstant(next)) {
    return Object.freeze({ occurrenceAt })
  }
  return Object.freeze({
    occurrenceAt,
    nextScheduledAt: new Date(next).toISOString(),
  })
}

/** Project an explicit instant into a calendar date in the rule's zone. */
function localDate(epoch: number, timeZone: string): Temporal.PlainDate {
  return Temporal.Instant.fromEpochMilliseconds(epoch).toZonedDateTimeISO(timeZone).toPlainDate()
}

/** Recognize one of the rule's explicit ISO weekdays on a local calendar date. */
type WeekdayMatch = (date: Temporal.PlainDate) => boolean

/** Skip every local date; used by a rule that selects by time alone. */
const EVERY_DATE: WeekdayMatch = () => true

/** Select the explicit ISO weekdays of one normalized weekly rule. */
function weekdaySet(weekdays: readonly number[]): WeekdayMatch {
  const selected = new Set(weekdays)
  return date => selected.has(date.dayOfWeek)
}

/** Find the first actual occurrence after now and, when supplied, after a delivered date. */
function nextMatchingTarget(
  time: Temporal.PlainTime,
  timeZone: string,
  now: number,
  matches: WeekdayMatch,
  afterDate?: Temporal.PlainDate,
): string | undefined {
  let date = localDate(now, timeZone)
  const lastDate = localDate(MAX_FOUR_DIGIT_YEAR_MS, 'UTC').add({ days: 1 })
  if (afterDate !== undefined && Temporal.PlainDate.compare(date, afterDate) <= 0) {
    date = afterDate.add({ days: 1 })
  }
  for (; Temporal.PlainDate.compare(date, lastDate) <= 0; date = date.add({ days: 1 })) {
    if (!matches(date)) continue
    const target = resolveLocalInstant(date.toPlainDateTime(time), timeZone)
    if (target === undefined) continue
    if (target > MAX_FOUR_DIGIT_YEAR_MS) return undefined
    if (target >= MIN_FOUR_DIGIT_YEAR_MS && target > now) return new Date(target).toISOString()
  }
  return undefined
}

/** Find the latest actual occurrence at or before a decision without leaving the committed floor. */
function latestDueOccurrence(
  timeZone: string,
  matches: WeekdayMatch,
  time: Temporal.PlainTime,
  acceptedAt: number,
  savedTarget: number,
): number {
  // Offsets are less than 24 hours; a date-line rollback can make the current local date earlier than a due date.
  let date = localDate(acceptedAt, 'UTC').add({ days: 1 })
  for (;; date = date.subtract({ days: 1 })) {
    if (!matches(date)) continue
    const candidate = resolveLocalInstant(date.toPlainDateTime(time), timeZone)
    if (candidate === undefined || candidate > acceptedAt) continue
    // A committed target remains due even if current tzdata places the rule before it.
    return Math.max(candidate, savedTarget)
  }
}

/**
 * Find the first actual daily occurrence after now and, when supplied, after a delivered date.
 * @param time - Normalized local clock time of the rule.
 * @param timeZone - Explicit zone interpreting that clock time.
 * @param now - Explicit decision time in epoch milliseconds.
 * @param afterDate - Local date of the delivered occurrence, excluded from the search.
 * @returns The first strictly future target, or exhaustion as undefined.
 */
export function nextDailyTarget(
  time: Temporal.PlainTime,
  timeZone: string,
  now: number,
  afterDate?: Temporal.PlainDate,
): string | undefined {
  return nextMatchingTarget(time, timeZone, now, EVERY_DATE, afterDate)
}

/**
 * Resolve a daily decision near the decision's local date, not across its missed history.
 * @param record - Daily rule with a committed earliest unaccepted UTC target.
 * @param acceptedAt - Explicit wall-clock decision time, at or after the committed target.
 * @returns Latest actual due occurrence and the next future occurrence on a later local date.
 */
export function resolveDailyOccurrence(record: DailyScheduleRecord, acceptedAt: number): RecurringOccurrence {
  const decision = acceptedDecision('daily', acceptedAt)
  const savedTarget = Date.parse(record.scheduledAt)
  if (decision < savedTarget) throw new ScheduleLogError('daily dispatch cannot precede the active scheduledAt')
  const time = dailyTime(record.time)
  const occurrence = latestDueOccurrence(record.timeZone, EVERY_DATE, time, decision, savedTarget)
  const occurrenceAt = new Date(occurrence).toISOString()
  const nextScheduledAt = nextDailyTarget(time, record.timeZone, decision, localDate(occurrence, record.timeZone))
  return Object.freeze(nextScheduledAt === undefined ? { occurrenceAt } : { occurrenceAt, nextScheduledAt })
}

/**
 * Find the first actual weekly occurrence after now and, when supplied, after a delivered date.
 * @param time - Normalized local clock time of the rule.
 * @param timeZone - Explicit zone interpreting that clock time.
 * @param weekdays - Normalized explicit ISO weekdays of the rule.
 * @param now - Explicit decision time in epoch milliseconds.
 * @param afterDate - Local date of the delivered occurrence, excluded from the search.
 * @returns The first strictly future target, or exhaustion as undefined.
 */
export function nextWeeklyTarget(
  time: Temporal.PlainTime,
  timeZone: string,
  weekdays: readonly number[],
  now: number,
  afterDate?: Temporal.PlainDate,
): string | undefined {
  return nextMatchingTarget(time, timeZone, now, weekdaySet(weekdays), afterDate)
}

/**
 * Resolve a weekly decision near the decision's local date, not across its missed history.
 * @param record - Weekly rule with a committed earliest unaccepted UTC target.
 * @param acceptedAt - Explicit wall-clock decision time, at or after the committed target.
 * @returns Latest actual due occurrence and the next future occurrence on a selected weekday.
 */
export function resolveWeeklyOccurrence(record: WeeklyScheduleRecord, acceptedAt: number): RecurringOccurrence {
  const decision = acceptedDecision('weekly', acceptedAt)
  const savedTarget = Date.parse(record.scheduledAt)
  if (decision < savedTarget) throw new ScheduleLogError('weekly dispatch cannot precede the active scheduledAt')
  const time = weeklyTime(record.time)
  const weekdays = normalizeWeekdays(record.weekdays)
  const occurrence = latestDueOccurrence(record.timeZone, weekdaySet(weekdays), time, decision, savedTarget)
  const occurrenceAt = new Date(occurrence).toISOString()
  const nextScheduledAt = nextWeeklyTarget(time, record.timeZone, weekdays, decision, localDate(occurrence, record.timeZone))
  return Object.freeze(nextScheduledAt === undefined ? { occurrenceAt } : { occurrenceAt, nextScheduledAt })
}

/**
 * Resolve a Cron rule through the shared bounded recurrence engine.
 * @param record - Authoritative Cron expression, zone, and committed occurrence.
 * @param acceptedAt - Decision time at or after the committed occurrence.
 * @returns The latest due occurrence and optional future successor.
 */
export function resolveCronOccurrence(record: CronScheduleRecord, acceptedAt: number): RecurringOccurrence {
  acceptedDecision('cron', acceptedAt)
  if (acceptedAt < Date.parse(record.scheduledAt)) throw new ScheduleLogError('cron dispatch cannot precede the active scheduledAt')
  return readRecurrence(Cron.parse(record.expression, record.timeZone)).resolve(record.scheduledAt, acceptedAt)
}

/**
 * Identify recurring Host records explicitly, excluding both one-shot variants.
 * @param record - Current Host schedule record.
 * @returns Whether the record uses a recurring rule.
 */
export function isRecurringScheduleRecord(record: ScheduleRecord): record is RecurringScheduleRecord {
  return record.kind === 'every' || record.kind === 'daily' || record.kind === 'weekly' || record.kind === 'cron' || record.kind === 'rrule'
}

/**
 * Resolve one due recurring Host record with its rule-specific calendar or interval arithmetic.
 * @param record - Due recurring rule.
 * @param acceptedAt - Explicit decision time in epoch milliseconds.
 * @returns Latest due occurrence and optional future target.
 */
export function resolveRecurringOccurrence(record: RecurringScheduleRecord, acceptedAt: number): RecurringOccurrence {
  switch (record.kind) {
    case 'every': return resolveEveryOccurrence(record, acceptedAt)
    case 'daily': return resolveDailyOccurrence(record, acceptedAt)
    case 'weekly': return resolveWeeklyOccurrence(record, acceptedAt)
    case 'cron': return resolveCronOccurrence(record, acceptedAt)
    case 'rrule': return resolveRRuleOccurrence(record, acceptedAt)
  }
}

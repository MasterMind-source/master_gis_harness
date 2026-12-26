/** Schedule creation, editing, and occurrence policy for RFC 5545 RRULE records. */
import { RRule, isFourDigitYearInstant } from '@deepseek-ai/dsh-util-time'
import type { RRuleScheduleRecord, ScheduleId as ScheduleIdType } from '../types.ts'
import { scheduleTitle } from './decode.ts'
import { ScheduleInputError, ScheduleLogError } from './errors.ts'
import { acceptedDecision, readRecurrence, type RecurringOccurrence } from './time.ts'

/** Freeze a record whose scheduledAt is the first occurrence of a prepared rule strictly after a time. */
function firstRecord(id: ScheduleIdType, title: string, prompt: string, prepared: RRule, now: number): RRuleScheduleRecord {
  if (!isFourDigitYearInstant(now)) throw new ScheduleInputError('time_out_of_range', 'The recurrence reference time is outside the supported range.')
  const scheduledAt = prepared.next(now)
  if (scheduledAt === undefined) {
    throw new ScheduleInputError('not_future', 'rrule must contain an occurrence strictly in the future.')
  }
  return Object.freeze({ id, kind: 'rrule', title, prompt, rrule: prepared.expression, scheduledAt })
}

/**
 * Create one Host task record with its first committed occurrence.
 * @param id - Host-allocated canonical schedule id.
 * @param title - User-facing schedule title.
 * @param prompt - Instruction delivered when the schedule fires.
 * @param rrule - DTSTART and RRULE content.
 * @param now - Exclusive creation-time lower bound in epoch milliseconds.
 * @returns Frozen schedule record.
 */
export function createRRuleScheduleRecord(
  id: ScheduleIdType,
  title: string,
  prompt: string,
  rrule: string,
  now: number,
): RRuleScheduleRecord {
  const normalizedTitle = scheduleTitle(title)
  const normalizedPrompt = prompt.trim()
  if (normalizedPrompt.length === 0) {
    throw new ScheduleInputError('invalid_prompt', 'prompt must be non-empty after trimming.')
  }
  const prepared = readRecurrence(RRule.parse(rrule, { rejectIneffectiveSetPositions: true }))
  return firstRecord(id, normalizedTitle, normalizedPrompt, prepared, now)
}

/**
 * Update descriptive fields and optionally recompute the next occurrence.
 * @param current - Existing schedule record.
 * @param change - Supplied editable record fields.
 * @param now - Exclusive edit-time lower bound in epoch milliseconds.
 * @param recompute - Whether to derive a fresh next occurrence.
 * @returns Frozen updated schedule record.
 */
export function updateRRuleScheduleRecord(
  current: RRuleScheduleRecord,
  change: { readonly title?: string; readonly prompt?: string; readonly rrule?: string },
  now: number,
  recompute: boolean,
): RRuleScheduleRecord {
  const title = scheduleTitle(change.title ?? current.title)
  const prompt = (change.prompt ?? current.prompt).trim()
  if (prompt.length === 0) throw new ScheduleInputError('invalid_prompt', 'prompt must be non-empty after trimming.')
  const prepared = change.rrule === undefined
    ? readRecurrence(RRule.parse(current.rrule))
    : readRecurrence(RRule.parse(change.rrule, { rejectIneffectiveSetPositions: true }))
  if (recompute) return firstRecord(current.id, title, prompt, prepared, now)
  return Object.freeze({ ...current, title, prompt, rrule: prepared.expression })
}

/**
 * Resolve the latest due occurrence and the first later occurrence without replaying a backlog.
 * @param record - Due schedule record.
 * @param acceptedAt - Dispatch admission time in epoch milliseconds.
 * @returns Latest due occurrence and optional next occurrence.
 */
export function resolveRRuleOccurrence(record: RRuleScheduleRecord, acceptedAt: number): RecurringOccurrence {
  const decision = acceptedDecision('rrule', acceptedAt)
  const savedTarget = Date.parse(record.scheduledAt)
  if (decision < savedTarget) throw new ScheduleLogError('rrule dispatch cannot precede the active scheduledAt')
  return readRecurrence(RRule.parse(record.rrule)).resolve(record.scheduledAt, decision)
}

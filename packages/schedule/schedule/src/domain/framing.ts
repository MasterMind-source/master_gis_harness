/** Schedule delivery text and local-time formatting. */
import { Temporal } from '@js-temporal/polyfill'
import { RRule } from '@deepseek-ai/dsh-util-time'
import type { ScheduleId as ScheduleIdType, ScheduleRecord } from '../types.ts'
import { readRecurrence } from './time.ts'

/** Fixed model-facing origin line shared by one-shot and recurring reminder delivery. */
const SCHEDULED_MESSAGE_FRAMING = 'This is a scheduled message from the user'

/**
 * Render the fixed model framing for one due reminder.
 * @param record - Due task identity, instruction, and delivered occurrence.
 * @returns Stable model-visible text with JSON-escaped dynamic fields.
 */
export function renderReminderFraming(
  record: { readonly id: ScheduleIdType; readonly prompt: string; readonly scheduledAt: string },
): string {
  return [
    '[SCHEDULE REMINDER]',
    SCHEDULED_MESSAGE_FRAMING,
    `schedule_id_json: ${JSON.stringify(record.id)}`,
    `occurrence_at: ${record.scheduledAt}`,
    `reminder_prompt_json: ${JSON.stringify(record.prompt)}`,
  ].join('\n')
}

/**
 * Render one recurring reminder batch in the supplied order.
 * @param reminders - Complete admitted batch with one latest occurrence per record.
 * @returns Stable model-visible text whose dynamic payload is canonical JSON.
 */
export function renderRecurringReminderBatchFraming(
  reminders: readonly {
    readonly record: { readonly id: ScheduleIdType; readonly prompt: string }
    readonly occurrenceAt: string
  }[],
): string {
  const payload = reminders.map(({ record, occurrenceAt }) => ({
    schedule_id: record.id,
    occurrence_at: occurrenceAt,
    reminder_prompt: record.prompt,
  }))
  return [
    '[SCHEDULE REMINDER BATCH]',
    SCHEDULED_MESSAGE_FRAMING,
    `reminders_json: ${JSON.stringify(payload)}`,
  ].join('\n')
}

/**
 * Render an instant in the authoritative zone of any timing kind; elapsed and absolute rules use UTC.
 * @param record - Timing record that owns the display zone.
 * @param instant - UTC instant to render with second precision.
 * @returns Local ISO date-time with its numeric offset.
 */
export function formatScheduleLocalTime(record: ScheduleRecord, instant: string): string {
  const timeZone = record.kind === 'rrule' ? readRecurrence(RRule.parse(record.rrule)).timeZone
    : 'timeZone' in record ? record.timeZone : 'UTC'
  return Temporal.Instant.from(instant).toZonedDateTimeISO(timeZone)
    .toString({ timeZoneName: 'never', smallestUnit: 'second' })
}

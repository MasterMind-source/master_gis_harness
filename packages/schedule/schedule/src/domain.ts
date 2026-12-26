/**
 * Host task decoding, timing validation, occurrence selection, and reminder framing.
 * @module @deepseek-ai/dsh-schedule
 */

export {
  createAfterScheduleRecord,
  createAtScheduleRecord,
  createCronScheduleRecord,
  createDailyScheduleRecord,
  createEveryScheduleRecord,
  createWeeklyScheduleRecord,
  parseAtInput,
  parseCronInput,
  parseDailyInput,
  parseWeeklyInput,
} from './domain/creation.ts'
export {
  MAX_TITLE_LENGTH,
  REQUIRED_TITLE_MESSAGE,
  ScheduleId,
  decodeId,
  decodeInstant,
  decodeRRuleScheduleRecord,
  decodeScheduleRecord,
  decodeStoredTitle,
  hasExactKeys,
  isRecord,
  scheduleTitle,
} from './domain/decode.ts'
export { ScheduleInputError, ScheduleLogError } from './domain/errors.ts'
export { formatScheduleLocalTime, renderRecurringReminderBatchFraming, renderReminderFraming } from './domain/framing.ts'
export {
  isRecurringScheduleRecord,
  resolveCronOccurrence,
  resolveDailyOccurrence,
  resolveEveryOccurrence,
  resolveRecurringOccurrence,
  resolveWeeklyOccurrence,
} from './domain/occurrence.ts'
export { createRRuleScheduleRecord, resolveRRuleOccurrence, updateRRuleScheduleRecord } from './domain/rrule.ts'
export {
  MIN_EVERY_INTERVAL_SECONDS,
  acceptedDecision,
  canonicalizeCronExpression,
  canonicalizeTimeZone,
  futureInstant,
  normalizeRRule,
  normalizeWeekdays,
  weeklyTime,
  type RecurringOccurrence,
} from './domain/time.ts'

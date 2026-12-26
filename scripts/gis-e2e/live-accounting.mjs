/** Pricing, batch spending caps and final ledger counter validation. */
import { reservation } from '../../packages/gis/launcher-core/lib/types/ledger.js'
import { resolveModelRate } from '../../packages/gis/launcher-core/lib/types/pricing.js'
import { verifiedMode } from './live-options.mjs'

/** Resolve test units by default, or bind the model to the launcher's versioned tariff.
 * @param env - Optional operator rates, V14 opt-in and cap.
 * @param model - Required exact model ID for the offline USD table.
 * @returns Integer tariff and finite or unlimited cap.
 */
export function accounting(env, model) {
  const {GIS_E2E_INPUT_RATE:input, GIS_E2E_OUTPUT_RATE:output, GIS_E2E_BUDGET_CAP:cap} = env
  const priced = input !== undefined || output !== undefined
  if (priced && (cap === undefined || ![input,output].every(value=>/^[0-9]+$/u.test(value)))) {
    throw new Error('BUDGET')
  }
  const verified = verifiedMode(env)
  if (verified && priced) throw new Error('BUDGET')
  const rate = verified ? resolveModelRate(model)
    : {context:1048576,input:priced ? Number(input) : 1,output:priced ? Number(output) : 2}
  const ceiling = 4 * reservation(rate)
  const budgetCap = cap === undefined ? ceiling : cap === '' || cap === null ? null : Number(cap)
  if (budgetCap !== null && (!Number.isSafeInteger(budgetCap) || budgetCap < 0 || budgetCap > ceiling ||
      (cap !== undefined && String(budgetCap) !== cap))) throw new Error('BUDGET')
  return {rate,budgetCap}
}

/** @param usage - Final proxy counters. @param cap - Budget supplied to this proxy, or null if unlimited. */
export function checkUsage(usage,cap) {
  const counts = ['committed','pending','promptTokens','completionTokens','totalTokens','requests','overruns']
  if (usage?.failed !== false || usage.overruns !== 0 || usage.budgetCap !== cap ||
      counts.some(key=>!Number.isSafeInteger(usage[key]) || usage[key] < 0) ||
      (cap !== null && usage.committed > cap)) throw new Error('BUDGET')
}

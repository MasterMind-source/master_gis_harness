/** Versioned offline estimates and integer tariff validation for launcher policy. */
import { record, Refusal, units } from './common.ts'

/** Per-token prices in billionths of the budget currency and a combined token ceiling. */
export type Rate = Readonly<{ context: number; input: number; output: number }>

/** Tariff snapshot sent to first-run clients. Rates use the named currency and include no cache discounts. */
export type PricingTable = Readonly<{
  schemaVersion: 1
  version: number
  currency: 'USD'
  rates: Readonly<Partial<Record<string, Rate>>>
}>

/** DeepSeek standard USD estimates, in billionths of a dollar per token. */
export const offlinePricing: PricingTable = Object.freeze({
  schemaVersion: 1,
  version: 1,
  currency: 'USD',
  rates: Object.freeze({
    'deepseek-flash': Object.freeze({ context: 1_048_576, input: 140, output: 280 }),
    'deepseek-v4-pro': Object.freeze({ context: 1_048_576, input: 1_740, output: 3_480 }),
  }),
})

/** Validate the per-token tariff and its maximum debit.
 * @param rate - Combined token ceiling and per-token prices.
 * @returns Worst-case debit in the budget's integer units.
 */
export function reservation(rate: Rate): number {
  return units(units(rate.context, 1) * Math.max(units(rate.input, 1), units(rate.output, 1)))
}

/** Resolve an exact model ID with an optional complete operator-supplied tariff.
 * @param model - Provider model ID.
 * @param override - Explicitly confirmed tariff from policy, when present.
 * @returns Validated tariff. Unknown models without an override raise `CONFIGURE_TARIFF`.
 */
export function resolveModelRate(model: string, override?: unknown): Rate {
  if (!/^[a-z0-9.-]{1,80}$/u.test(model)) throw new Refusal('INVALID_MODEL')
  if (override !== undefined) {
    const row = record(override)
    const rate = { context: units(row.context, 1), input: units(row.input, 1), output: units(row.output, 1) }
    reservation(rate)
    return rate
  }
  const rate = Object.hasOwn(offlinePricing.rates, model) ? offlinePricing.rates[model] : undefined
  if (!rate) throw new Refusal('CONFIGURE_TARIFF')
  return rate
}

/** Require a saved tariff for the exact image-capable model approved by the host.
 * @param model - Approved provider model ID.
 * @param rates - Host-configured tariff table, including tariffs for image input tokens.
 * @returns Validated tariff for quoting or reserving image requests. A missing entry raises `CONFIGURE_TARIFF`.
 */
export function resolveVisionModelRate(model: string, rates: PricingTable['rates']): Rate {
  const rate = Object.hasOwn(rates, model) ? rates[model] : undefined
  if (rate === undefined) throw new Refusal('CONFIGURE_TARIFF')
  return resolveModelRate(model, rate)
}

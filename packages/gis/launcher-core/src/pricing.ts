/** Versioned offline estimates and integer tariff validation for launcher policy. */
import { record, Refusal, units } from './common.ts'

/** Per-token prices in billionths of the budget currency and a combined token ceiling. */
export type Rate = Readonly<{ context: number; input: number; output: number }>

/** Operator-confirmed price per DeepSeek server search. The offline token table supplies no search prices. */
export type WebSearch = Readonly<{ model: string; maxUses: number; unitPriceNanoUsd: number }>

/** The search limit on a request is its declared max_uses, bounded by the host policy. */
export type RequestRate = Rate & { readonly search?: WebSearch }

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

/** Validate the full debit, including all authorized searches, before budget admission.
 * @param rate - Combined token ceiling, per-token prices and optional search tariff.
 * @returns Worst-case debit in the budget's integer units.
 */
export function reservation(rate: RequestRate): number {
  const tokens = units(rate.context, 1) * Math.max(units(rate.input, 1), units(rate.output, 1))
  const search = rate.search
  return units(tokens + (search ? units(search.maxUses, 1) * units(search.unitPriceNanoUsd, 1) : 0))
}

/** Only an explicit host tariff enables search on the fixed DeepSeek endpoint.
 * @param value - Saved webSearch settings for one approved model.
 * @param rates - Saved token prices for the same account, in billionths of a dollar.
 * @returns The approved model, per-request cap and unit price.
 */
export function webSearchPolicy(value: unknown, rates: PricingTable['rates']): WebSearch {
  const row = record(value)
  if (Object.keys(row).some(key => !['model', 'maxUses', 'unitPriceNanoUsd'].includes(key))) {
    throw new Refusal('INVALID_POLICY')
  }
  const { model, maxUses, unitPriceNanoUsd } = row
  if (typeof model !== 'string' || !Object.hasOwn(rates, model)) throw new Refusal('CONFIGURE_SEARCH_TARIFF')
  const rate = rates[model]
  if (!rate || typeof unitPriceNanoUsd !== 'number'
    || !Number.isSafeInteger(unitPriceNanoUsd) || unitPriceNanoUsd <= 0) throw new Refusal('CONFIGURE_SEARCH_TARIFF')
  const search = { model, maxUses: units(maxUses, 1), unitPriceNanoUsd }
  reservation({ ...rate, search })
  return search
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

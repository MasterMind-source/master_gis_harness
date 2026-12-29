/** Offline operator commands for the launcher's search ledger. */
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { Refusal } from './common.ts'
import { Ledger } from './ledger.ts'

const usage = `Usage:
  <root> search inspect --request-id ID [--json]
  <root> search reconcile --request-id ID --confirm TOKEN --launcher-stopped --billing-verified --billing-evidence REF
    --bill-model MODEL --bill-unit-price-nano-usd N --prompt-tokens N --completion-tokens N
    --search-requests N --search-cost-nano-usd N --total-nano-usd N [--json]
  <root> search bound --request-id ID --confirm TOKEN --launcher-stopped --billing-verified --billing-evidence REF
    --bill-model MODEL --bill-unit-price-nano-usd N --max-search-requests N --max-total-nano-usd N [--json]

Quit the launcher and its instances and prevent restart until recovery is complete.
Match the inspected request ID to a trusted provider record and copy the confirmation token.
Use a record ID of up to 128 ASCII letters, digits, underscores or hyphens for --billing-evidence.
Keep credentials and URLs out of this flag. Reconcile with exact billed counts and amounts.
Bound uses verified ceilings for an eligible missing-count response and keeps the full
reservation and search block in place. Legacy unknown rows require exact settlement.`

const commonOptions = {
  'request-id': { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean' },
} as const

const billingOptions = {
  ...commonOptions,
  confirm: { type: 'string' },
  'launcher-stopped': { type: 'boolean' },
  'billing-verified': { type: 'boolean' },
  'billing-evidence': { type: 'string' },
  'bill-model': { type: 'string' },
  'bill-unit-price-nano-usd': { type: 'string' },
} as const

const reconcileOptions = {
  ...billingOptions,
  'prompt-tokens': { type: 'string' },
  'completion-tokens': { type: 'string' },
  'search-requests': { type: 'string' },
  'search-cost-nano-usd': { type: 'string' },
  'total-nano-usd': { type: 'string' },
} as const

const boundOptions = {
  ...billingOptions,
  'max-search-requests': { type: 'string' },
  'max-total-nano-usd': { type: 'string' },
} as const

class SearchCommandError extends Refusal {
  readonly guidance: string

  constructor(code: string, guidance: string, cause?: unknown) {
    super(code)
    this.guidance = guidance
    this.cause = cause
  }
}

function required(value: string | undefined, flag: string) {
  if (!value?.trim()) throw new SearchCommandError('SEARCH_USAGE', `Supply --${flag}. See search --help.`)
  return value
}

function integer(value: string | undefined, flag: string, minimum: 0 | 1) {
  const raw = required(value, flag)
  const amount = Number(raw)
  if (!/^\d+$/u.test(raw) || !Number.isSafeInteger(amount) || amount < minimum) {
    const range = minimum === 0 ? 'nonnegative' : 'positive'
    throw new SearchCommandError('INVALID_SEARCH_BILL', `Use a ${range} safe decimal integer for --${flag}.`)
  }
  return amount
}

function parseSearchArgs(args: string[], command: string | undefined) {
  try {
    const allowed = command === 'bound' ? boundOptions : command === 'reconcile' ? reconcileOptions : commonOptions
    const parsed = parseArgs({ args, options: { ...reconcileOptions, ...boundOptions }, tokens: true })
    const flags = new Set<string>()
    for (const token of parsed.tokens) {
      if (token.kind !== 'option') throw new SearchCommandError('SEARCH_USAGE', 'Use named flags. See search --help.')
      if (!Object.hasOwn(allowed, token.name)) {
        throw new SearchCommandError('SEARCH_USAGE', `Check the command for --${token.name}. See search --help.`)
      }
      if (flags.has(token.name)) throw new SearchCommandError('SEARCH_USAGE', `Supply --${token.name} once.`)
      flags.add(token.name)
    }
    return parsed.values
  } catch (error) {
    if (error instanceof SearchCommandError) throw error
    throw new SearchCommandError('SEARCH_USAGE', 'Check the command and its flags. See search --help.', error)
  }
}

function report(error: unknown) {
  if (error instanceof SearchCommandError) return { error: error.code, message: error.guidance }
  if (error instanceof Refusal) {
    switch (error.code) {
      case 'SEARCH_NOT_PENDING':
        return { error: error.code, message: 'No pending search matches that ID. Check the full ID and whether it has already settled.' }
      case 'SEARCH_QUOTE_MISMATCH':
        return { error: error.code, message: 'The search state or original quote differs. Inspect again and match the bill to the original quote.' }
      case 'INVALID_SEARCH_BILL':
      case 'INVALID_UNITS':
        return { error: error.code, message: 'Check the provider counts and amounts or ceilings against the original quote and limits.' }
      case 'SEARCH_NOT_BOUNDABLE':
        return { error: error.code, message: 'Only an audited missing search counter can accept a ceiling. Obtain exact billing records for reconciliation.' }
    }
  }
  if (error instanceof Error && 'errcode' in error && typeof error.errcode === 'number'
    && [5, 6].includes(error.errcode & 0xff)) {
    return { error: 'SEARCH_LEDGER_BUSY', message: 'The ledger is locked. Quit the launcher and its instances, then inspect again.' }
  }
  return {
    error: error instanceof Refusal ? error.code : 'SEARCH_LEDGER_FAILED',
    message: 'Check the private ledger and inspect the request before retrying. Verify whether a charge was already posted.',
  }
}

/** Run a local search ledger command. The operator verifies provider evidence and keeps the launcher stopped
 * throughout settlement. Ledger owns writer exclusion, transactional settlement, and the redacted audit row.
 * @param root - Private launcher data root containing host/usage.sqlite.
 * @param args - Command and flags. A failed settlement or close requires inspection before retry.
 * @returns CLI exit status. Machine-readable failures are written to stderr with --json.
 */
export function searchReconcile(root: string, args: string[]): number {
  const [command, ...flags] = args
  const json = args.includes('--json')
  try {
    if (command !== 'inspect' && command !== 'reconcile' && command !== 'bound' && command !== '--help' && command !== undefined) {
      throw new SearchCommandError('SEARCH_USAGE', 'Choose inspect, reconcile or bound. See search --help.')
    }
    const values = parseSearchArgs(flags, command)
    if (values.help || command === '--help' || command === undefined) {
      console.log(json ? JSON.stringify({ usage }) : usage)
      return 0
    }
    const directory = resolve(root, 'host')
    const requestId = required(values['request-id'], 'request-id')
    const quote = Ledger.inspectSearch(directory, requestId)
    const confirmation = createHash('sha256').update(JSON.stringify({ directory, quote })).digest('hex')
    if (command === 'inspect') {
      if (json) console.log(JSON.stringify({ ...quote, confirmation }))
      else console.log(`Pending search ${JSON.stringify(requestId)} (${quote.status}, classification ${quote.classification ?? 'unclassified'}).
Original quote ${JSON.stringify(quote)}
For reconciliation use --confirm ${confirmation}. Verify the provider record and keep the launcher stopped.`)
      return 0
    }
    if (!values['launcher-stopped']) {
      throw new SearchCommandError('SEARCH_STOP_REQUIRED', 'Quit the launcher and its instances, prevent restart, and pass --launcher-stopped.')
    }
    if (!values['billing-verified']) {
      throw new SearchCommandError('SEARCH_BILL_REQUIRED', 'Match trusted provider billing records to the full request ID and pass --billing-verified.')
    }
    const evidence = values['billing-evidence']
    if (!evidence || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(evidence) || /^sk-/iu.test(evidence)) {
      throw new SearchCommandError('SEARCH_BILL_REQUIRED', 'Supply a short provider record ID with --billing-evidence. Use letters, digits, underscores or hyphens and omit credentials and URLs.')
    }
    if (required(values.confirm, 'confirm') !== confirmation) {
      throw new SearchCommandError('SEARCH_QUOTE_MISMATCH', 'Inspect the current pending quote and copy its confirmation token.')
    }
    const quoteTerms = {
      requestId,
      model: required(values['bill-model'], 'bill-model'),
      unitPriceNanoUsd: integer(values['bill-unit-price-nano-usd'], 'bill-unit-price-nano-usd', 1),
      evidenceDigest: createHash('sha256').update(evidence).digest('hex'),
    }
    const bill = command === 'bound' ? {
      ...quoteTerms,
      kind: 'bound' as const,
      maxSearchRequests: integer(values['max-search-requests'], 'max-search-requests', 1),
      maxTotalNanoUsd: integer(values['max-total-nano-usd'], 'max-total-nano-usd', 1),
    } : {
      ...quoteTerms,
      kind: 'settle' as const,
      prompt: integer(values['prompt-tokens'], 'prompt-tokens', 0),
      completion: integer(values['completion-tokens'], 'completion-tokens', 0),
      searchRequests: integer(values['search-requests'], 'search-requests', 1),
      searchCostNanoUsd: integer(values['search-cost-nano-usd'], 'search-cost-nano-usd', 1),
      totalNanoUsd: integer(values['total-nano-usd'], 'total-nano-usd', 1),
    }
    const ledger = new Ledger(directory)
    try { ledger.reconcileSearch(quote, bill) }
    finally { ledger.close() }

    if (bill.kind === 'bound') {
      const { maxSearchRequests, maxTotalNanoUsd } = bill
      console.log(json ? JSON.stringify({ requestId, status: 'bounded', maxSearchRequests, maxTotalNanoUsd })
        : `Bounded ${JSON.stringify(requestId)}. The full reservation is retained and web_search remains blocked.`)
    } else {
      const { searchRequests, searchCostNanoUsd, totalNanoUsd } = bill
      console.log(json ? JSON.stringify({ requestId, status: 'settled', searchRequests, searchCostNanoUsd, totalNanoUsd })
        : `Settled ${JSON.stringify(requestId)} at ${totalNanoUsd} nanoUSD with a reconciliation audit record.`)
    }
    return 0
  } catch (error) {
    const failure = report(error)
    console.error(json ? JSON.stringify(failure) : `${failure.error} — ${failure.message}`)
    return 1
  }
}

/** A single SQLite owner admits requests across all instances. Amounts are integer billionths of a currency unit. */
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createPrivateFile, pinWindowsPath, privateDir, privatePrincipal, Refusal, trustedPython, units, windowsStorage } from './common.ts'
import { offlinePricing, reservation, type PricingTable, type RequestRate } from './pricing.ts'

export { reservation, type Rate } from './pricing.ts'

/** The provider's input count includes cache reads and writes. */
export interface Usage {
  prompt: number
  completion: number
  /** Final server count. An explicit zero is required even when the authorized search was unused. */
  searchRequests?: number
}

/** Only the proxy translates transport and Messages failures into these audit fields. */
export type SearchFailure = {
  stage: 'transport' | 'response'
  httpStatus: number | undefined
  errorClass: 'unauthorized' | 'over-limit' | 'mismatch' | 'missing-count' | 'unclassified'
}

const messageFailureCodes = [
  'UPSTREAM_DNS_ERROR', 'UPSTREAM_TLS_ERROR', 'UPSTREAM_TIMEOUT', 'CLIENT_ABORTED',
  'UPSTREAM_HTTP_ERROR', 'UPSTREAM_SSE_TRUNCATED', 'USAGE_MISSING',
] as const

/** Redacted outcome of an ordinary Messages request. Retry eligibility does not release its debit. */
export type MessageFailure = {
  code: typeof messageFailureCodes[number]
  httpStatus: number | undefined
  retryable: boolean
}

/** Original debit and pending state observed before the operator confirms reconciliation. */
export type PendingSearch = {
  requestId: string
  model: string
  reserved: number
  input: number
  output: number
  maxUses: number
  unitPriceNanoUsd: number
  status: 'unknown' | 'reserved'
  classification: 'bounded' | 'global' | null
}

/** Independently verified provider billing evidence. A ceiling cannot settle any counters. */
export type SearchBill = {
  requestId: string
  model: string
  unitPriceNanoUsd: number
  /** SHA-256 digest of the operator's provider record ID, when supplied. */
  evidenceDigest?: string
} & (
  | { kind: 'bound'; maxSearchRequests: number; maxTotalNanoUsd: number }
  | { kind: 'settle'; prompt: number; completion: number; searchRequests: number; searchCostNanoUsd: number; totalNanoUsd: number }
)

/** Loopback correlation and encoded inline image totals from the admitted Messages request. */
export type RequestMetadata = Readonly<{
  sessionId: string | null
  inlineImageCount: number
  inlineImageBytes: number
}>

function unsafeLedger() {
  return new Refusal('UNSAFE_LEDGER', 503)
}

const siblings = ['-wal', '-shm', '-journal']

function openLedger(directory: string, create: boolean) {
  if (create) privateDir(directory)
  else if (!lstatSync(directory, { throwIfNoEntry: false })) {
    if (process.platform === 'win32') trustedPython()
    return
  }
  const principal = privatePrincipal(directory, 'directory', 'UNSAFE_LEDGER')
  const file = join(directory, 'usage.sqlite')
  const windows = 'sid' in principal
  function inspect(provision: boolean) {
    if (windows) {
      const result = windowsStorage({ op: 'sqlite', path: file, create: provision })
      if (result.sid !== principal.sid) throw unsafeLedger()
      return result.present
    }
    const current = privatePrincipal(directory, 'directory', 'UNSAFE_LEDGER')
    if (!('uid' in current) || current.uid !== principal.uid) throw unsafeLedger()
    const present = lstatSync(file, { throwIfNoEntry: false })
    for (const suffix of siblings) {
      if (!lstatSync(file + suffix, { throwIfNoEntry: false })) continue
      if (!present) throw unsafeLedger()
      privatePrincipal(file + suffix, 'file', 'UNSAFE_LEDGER')
    }
    if (!present) {
      if (!provision) return false
      createPrivateFile(file, '')
    }
    privatePrincipal(file, 'file', 'UNSAFE_LEDGER')
    return true
  }
  if (!inspect(create)) return

  // Each live check retains new SQLite siblings on the original private parent until close.
  const pin = windows ? pinWindowsPath({ path: file, sid: principal.sid, kind: 'sqlite' }) : undefined
  const identities = new Map<string, { ino: bigint; dev: bigint }>()
  function verify(phase: 'open' | 'wal' | 'active' | 'closed' = 'open') {
    pin?.check()
    if (!inspect(false)) throw unsafeLedger()
    for (const path of [directory, file, ...siblings.map(suffix => file + suffix)]) {
      const info = lstatSync(path, { bigint: true, throwIfNoEntry: false })
      const prior = identities.get(path)
      const required = path === directory || path === file || (phase === 'active' && path === file + '-wal')
      // Only the rollback journal may disappear during the WAL switch.
      if (!info && phase === 'wal' && path === file + '-journal') {
        identities.delete(path)
        continue
      }
      if (!info && !required && !(windows && prior && phase !== 'closed')) continue
      if (!info || (prior && (info.ino !== prior.ino || info.dev !== prior.dev))) throw unsafeLedger()
      if (path !== directory && (!info.isFile() || info.nlink !== 1n)) throw unsafeLedger()
      if (windows || required) identities.set(path, info)
    }
    pin?.check()
  }
  try {
    verify()
    const db = new DatabaseSync(file, { readOnly: !create })
    try {
      verify()
      db.prepare('PRAGMA trusted_schema=OFF').run()
    } catch (error) {
      db.close()
      throw error
    }
    return {
      db, verify,
      enableWal() {
        if (pin && db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'wal') pin.check('wal')
        if (db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode !== 'wal') throw new Refusal('WAL_REQUIRED')
        verify('wal')
      },
      close() {
        try {
          try { verify() }
          finally {
            db.close()
            verify('closed')
          }
        } finally { pin?.release() }
      },
    }
  } catch (error) {
    pin?.release()
    throw error
  }
}

function readLedger<T>(directory: string, read: (db?: DatabaseSync, verify?: () => void) => T): T {
  const connection = openLedger(directory, false)
  if (!connection) return read()
  try { return read(connection.db, connection.verify) }
  finally { connection.close() }
}

function hasClassification(db: DatabaseSync) {
  return db.prepare("SELECT 1 FROM pragma_table_info('search_usage') WHERE name='classification'").get()
}

function contextOf(quote: PendingSearch) {
  const tokens = quote.reserved - units(quote.maxUses * quote.unitPriceNanoUsd, 1)
  return units(tokens / Math.max(quote.input, quote.output), 1)
}

function pendingSearch(db: DatabaseSync, id: string): PendingSearch {
  const row = db.prepare(`SELECT requestId,model,reserved,status,input,output,maxUses,unitPriceNanoUsd,
    ${hasClassification(db) ? 'classification' : 'NULL'} AS classification
    FROM requests JOIN search_usage USING(requestId) WHERE requestId=? AND estimatedCost IS NULL
    AND promptTokens IS NULL AND completionTokens IS NULL AND totalTokens IS NULL
    AND searchRequests IS NULL AND searchCostNanoUsd IS NULL`).get(id)
  if (!row || typeof row.model !== 'string' || !row.model
    || (row.status !== 'unknown' && row.status !== 'reserved')
    || (row.classification !== null && row.classification !== 'global' && row.classification !== 'bounded')) {
    throw new Refusal('SEARCH_NOT_PENDING', 409)
  }
  const quote: PendingSearch = { requestId: id, model: row.model, reserved: units(row.reserved, 1),
    input: units(row.input, 1), output: units(row.output, 1), maxUses: units(row.maxUses, 1),
    unitPriceNanoUsd: units(row.unitPriceNanoUsd, 1), status: row.status, classification: row.classification }
  contextOf(quote)
  return quote
}

/** The engine releases EXCLUSIVE locking on process death. Outstanding debits survive it. */
export class Ledger {
  #db: DatabaseSync
  #cap: number | null
  #failed = false
  readonly #activeSearches = new Set<string>()
  #connection: NonNullable<ReturnType<typeof openLedger>>

  constructor(directory: string, budgetCap?: number | null) {
    this.#cap = budgetCap == null ? null : units(budgetCap)
    const connection = openLedger(directory, true)
    if (!connection) throw new Refusal('LEDGER_UNAVAILABLE', 503)
    this.#connection = connection
    this.#db = connection.db
    try {
      this.#db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL')
      connection.enableWal()
      this.#db.exec(`BEGIN EXCLUSIVE;
        CREATE TABLE IF NOT EXISTS requests (
          requestId TEXT PRIMARY KEY, instanceId TEXT NOT NULL, model TEXT NOT NULL,
          reserved INTEGER NOT NULL CHECK(reserved>0),
          status TEXT NOT NULL CHECK(status IN ('reserved','unknown','settled','overrun')),
          promptTokens INTEGER, completionTokens INTEGER, totalTokens INTEGER, estimatedCost INTEGER,
          createdAt INTEGER NOT NULL DEFAULT(unixepoch()),
          sessionId TEXT, inlineImageCount INTEGER, inlineImageBytes INTEGER
        ) STRICT;
        CREATE TABLE IF NOT EXISTS search_usage (
          requestId TEXT PRIMARY KEY REFERENCES requests(requestId),
          maxUses INTEGER CHECK(maxUses>0), unitPriceNanoUsd INTEGER CHECK(unitPriceNanoUsd>0),
          input INTEGER NOT NULL, output INTEGER NOT NULL,
          searchRequests INTEGER CHECK(searchRequests BETWEEN 0 AND maxUses), searchCostNanoUsd INTEGER,
          CHECK((maxUses IS NULL) = (unitPriceNanoUsd IS NULL)),
          CHECK((searchRequests IS NULL) = (searchCostNanoUsd IS NULL)),
          CHECK(searchRequests IS NULL OR maxUses IS NOT NULL)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS search_audit (
          requestId TEXT NOT NULL REFERENCES search_usage(requestId),
          stage TEXT NOT NULL CHECK(stage IN ('transport','response','billing','reconcile')),
          httpStatus INTEGER CHECK(httpStatus BETWEEN 100 AND 599),
          errorClass TEXT NOT NULL CHECK(errorClass IN
            ('unauthorized','over-limit','mismatch','missing-count','unclassified','bound-confirmed','settled')),
          createdAt INTEGER NOT NULL DEFAULT(unixepoch()), evidenceDigest TEXT, PRIMARY KEY(requestId,stage)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS message_failures (
          requestId TEXT PRIMARY KEY REFERENCES requests(requestId),
          code TEXT NOT NULL CHECK(code IN (${messageFailureCodes.map(code => `'${code}'`).join(',')})),
          httpStatus INTEGER CHECK(httpStatus BETWEEN 100 AND 599),
          retryable INTEGER NOT NULL CHECK(retryable IN (0,1))
        ) STRICT;
        CREATE INDEX IF NOT EXISTS pending_search ON search_usage(requestId) WHERE searchRequests IS NULL;`)
      if (!hasClassification(this.#db)) {
        this.#db.exec(`ALTER TABLE search_usage ADD COLUMN classification TEXT
          CHECK(classification IN ('bounded','global'))`)
      }
      if (!this.#db.prepare("SELECT 1 FROM pragma_table_info('search_audit') WHERE name='evidenceDigest'").get()) {
        this.#db.exec('ALTER TABLE search_audit ADD COLUMN evidenceDigest TEXT')
      }
      if (!this.#db.prepare("SELECT 1 FROM pragma_table_info('requests') WHERE name='sessionId'").get()) {
        this.#db.exec(`ALTER TABLE requests ADD COLUMN sessionId TEXT;
          ALTER TABLE requests ADD COLUMN inlineImageCount INTEGER;
          ALTER TABLE requests ADD COLUMN inlineImageBytes INTEGER;`)
      }
      if (this.#db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok'
        || this.#db.prepare('PRAGMA foreign_key_check').get()
        || this.#db.prepare(`SELECT 1 FROM requests LEFT JOIN search_usage s USING(requestId)
          WHERE (status IN ('unknown','reserved')) <> (estimatedCost IS NULL)
          OR (estimatedCost IS NULL) <> (totalTokens IS NULL)
          OR (estimatedCost IS NULL) <> (promptTokens IS NULL)
          OR (estimatedCost IS NULL) <> (completionTokens IS NULL)
          OR totalTokens <> promptTokens + completionTokens OR min(promptTokens,completionTokens,estimatedCost) < 0
          OR (status='settled' AND estimatedCost > reserved)
          OR (s.requestId IS NOT NULL AND (estimatedCost IS NULL) <> (searchRequests IS NULL))
          OR searchCostNanoUsd <> searchRequests * unitPriceNanoUsd
          OR estimatedCost <> promptTokens * input + completionTokens * output + searchCostNanoUsd LIMIT 1`).get()) {
        throw unsafeLedger()
      }
      connection.verify()
      this.#db.exec('COMMIT')
      connection.verify('active')
    } catch (error) {
      connection.close()
      throw error
    }
  }

  #verify() {
    try { this.#connection.verify('active') }
    catch (error) {
      this.#failed = true
      if (error instanceof Refusal) throw new Refusal(error.code, 503)
      throw unsafeLedger()
    }
  }

  #write<T>(action: () => T): T {
    if (this.#failed) throw new Refusal('LEDGER_UNAVAILABLE', 503)
    this.#verify()
    let result: T
    try {
      this.#db.exec('BEGIN IMMEDIATE')
      result = action()
      this.#verify()
      this.#db.exec('COMMIT')
    } catch (error) {
      const rejected = error instanceof Refusal && !this.#failed
      this.#failed = true
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK')
      if (rejected) this.#failed = false
      throw error
    }
    this.#verify()
    return result
  }

  /** Commit the worst-case debit before transport. Only searches admitted here and awaiting finish are live.
   * @param id - Globally unique request ID.
   * @param instance - Authenticated instance.
   * @param model - Allowed model.
   * @param rate - Token rates and any approved search limit and price.
   * @param metadata - Validated loopback correlation and image totals, when available.
   */
  reserve(id: string, instance: string, model: string, rate: RequestRate, metadata?: RequestMetadata): void {
    const amount = reservation(rate)
    const search = rate.search
    if (search && search.model !== model) throw new Refusal('CONFIGURE_SEARCH_TARIFF')
    this.#write(() => {
      const pending = this.#db.prepare(`SELECT requestId,status,classification,maxUses,
        EXISTS(SELECT 1 FROM search_audit a WHERE a.requestId=s.requestId
          AND stage='billing' AND errorClass='bound-confirmed') AND
        EXISTS(SELECT 1 FROM search_audit a WHERE a.requestId=s.requestId
          AND stage='response' AND errorClass='missing-count' AND httpStatus=200) AS confirmed
        FROM search_usage s LEFT JOIN requests USING(requestId) WHERE searchRequests IS NULL`)
      for (const row of pending.iterate()) {
        if (typeof row.requestId === 'string' && row.maxUses !== null) {
          if (row.status === 'reserved' && row.classification === null && this.#activeSearches.has(row.requestId)) continue
          if (!search && row.status === 'unknown' && row.classification === 'bounded' && row.confirmed === 1) {
            pendingSearch(this.#db, row.requestId)
            continue
          }
        }
        throw new Refusal('SEARCH_USAGE_PENDING', 503)
      }
      if (this.#db.prepare('SELECT 1 FROM requests WHERE requestId=?').get(id)) throw new Refusal('DUPLICATE', 409)
      if (this.#db.prepare("SELECT 1 FROM requests WHERE status='overrun' LIMIT 1").get()) {
        throw new Refusal('TARIFF_BOUND_EXCEEDED', 503)
      }
      if (this.#cap !== null) {
        const totals = Ledger.#totals(this.#db, this.#cap, this.#failed)
        if (amount > this.#cap - totals.committed) throw new Refusal('BUDGET', 402)
      }
      this.#db.prepare(`INSERT INTO requests(requestId,instanceId,model,reserved,status,sessionId,inlineImageCount,inlineImageBytes)
        VALUES(?,?,?,?,'reserved',?,?,?)`)
        .run(id, instance, model, amount, metadata?.sessionId ?? null,
          metadata?.inlineImageCount ?? null, metadata?.inlineImageBytes ?? null)
      if (search) {
        this.#db.prepare('INSERT INTO search_usage(requestId,maxUses,unitPriceNanoUsd,input,output) VALUES(?,?,?,?,?)')
          .run(id, search.maxUses, search.unitPriceNanoUsd, rate.input, rate.output)
      }
    })
    if (search) this.#activeSearches.add(id)
  }

  #audit(id: string, stage: SearchFailure['stage'] | 'billing' | 'reconcile',
    errorClass: SearchFailure['errorClass'] | 'bound-confirmed' | 'settled', status?: number, evidenceDigest?: string) {
    const http = status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599 ? status : null
    const result = this.#db.prepare('INSERT INTO search_audit(requestId,stage,httpStatus,errorClass,evidenceDigest) VALUES(?,?,?,?,?)')
      .run(id, stage, http, errorClass, evidenceDigest ?? null)
    if (result.changes !== 1) throw unsafeLedger()
  }

  #record(id: string, expected: PendingSearch['status'], rate: RequestRate, usage?: Usage) {
    const total = usage ? units(units(usage.prompt) + units(usage.completion)) : null
    const status = total === null ? 'unknown' : total > rate.context ? 'overrun' : 'settled'
    let searchCost = 0
    if (usage && rate.search) {
      const count = units(usage.searchRequests)
      if (count > rate.search.maxUses) throw new Refusal('SEARCH_USAGE_UNKNOWN', 502)
      searchCost = units(count * rate.search.unitPriceNanoUsd)
      const row = this.#db.prepare(`UPDATE search_usage SET searchRequests=?,searchCostNanoUsd=?
        WHERE requestId=? AND searchRequests IS NULL`).run(count, searchCost, id)
      if (row.changes !== 1) throw new Refusal('SEARCH_NOT_PENDING', 409)
    }
    const cost = usage ? units(usage.prompt * rate.input + usage.completion * rate.output + searchCost) : null
    const result = this.#db.prepare(`UPDATE requests SET status=?,promptTokens=?,completionTokens=?,totalTokens=?,estimatedCost=?
      WHERE requestId=? AND status=? AND estimatedCost IS NULL`)
      .run(status, usage?.prompt ?? null, usage?.completion ?? null, total, cost, id, expected)
    if (result.changes !== 1) throw new Refusal('RESERVATION_MISSING', 409)
    return status
  }

  /** Unknown outcomes consume the full debit. No transport failure alone establishes a fee bound.
   * @param id - Existing reservation.
   * @param rate - Original tariff.
   * @param outcome - Final counters or a redacted failure. Omission retains the debit without a diagnostic.
   */
  finish(id: string, rate: RequestRate, outcome?: Usage | SearchFailure | MessageFailure | 'unexpected-search'): void {
    // The exemption ends even if the settlement transaction fails.
    const active = this.#activeSearches.delete(id)
    const { rejected, overrun } = this.#write(() => {
      let rejected = false
      const quote = this.#db.prepare(`SELECT model,reserved,status,maxUses,unitPriceNanoUsd,input,output
        FROM search_usage JOIN requests USING(requestId) WHERE requestId=?`).get(id)
      const { search } = rate
      const report = outcome === 'unexpected-search' ? undefined : outcome
      let usage = report && 'prompt' in report ? report : undefined
      const failure = report && 'stage' in report ? report : undefined
      if (quote || search || failure || outcome === 'unexpected-search' || usage?.searchRequests !== undefined) {
        if (quote && (!active || quote.status !== 'reserved')) throw new Refusal('SEARCH_USAGE_UNKNOWN', 502)
        let reason = failure?.errorClass
        if (!quote) {
          this.#db.prepare('INSERT INTO search_usage(requestId,input,output) VALUES(?,?,?)').run(id, rate.input, rate.output)
          reason = 'unauthorized'
        } else if (!search || quote.model !== search.model || quote.maxUses !== search.maxUses
          || quote.unitPriceNanoUsd !== search.unitPriceNanoUsd || quote.input !== rate.input
          || quote.output !== rate.output || quote.reserved !== reservation(rate)) {
          reason = 'mismatch'
        } else if (usage) {
          const count = usage.searchRequests
          if (count === undefined || !Number.isSafeInteger(count) || count < 0) reason = 'unclassified'
          else if (count > search.maxUses) reason = 'over-limit'
        }
        if (reason || !usage) {
          rejected = !!usage
          usage = undefined
          this.#db.prepare("UPDATE search_usage SET classification='global' WHERE requestId=?").run(id)
          this.#audit(id, failure?.stage ?? 'response', reason ?? 'unclassified',
            outcome === 'unexpected-search' ? 200 : failure?.httpStatus)
        }
      }
      const overrun = this.#record(id, 'reserved', rate, usage) === 'overrun'
      if (report && 'code' in report) {
        this.#db.prepare('INSERT INTO message_failures(requestId,code,httpStatus,retryable) VALUES(?,?,?,?)')
          .run(id, report.code, report.httpStatus ?? null, Number(report.retryable))
      }
      return { rejected, overrun }
    })
    if (rejected) throw new Refusal('SEARCH_USAGE_UNKNOWN', 502)
    if (overrun) throw new Refusal('TARIFF_BOUND_EXCEEDED', 503)
  }

  /** Read a pending quote without initializing or migrating a legacy database.
   * @param directory - Private launcher host directory.
   * @param id - Exact request ID on the provider evidence.
   * @returns Pending state to compare under the exclusive writer lock.
   */
  static inspectSearch(directory: string, id: string): PendingSearch {
    return readLedger(directory, (db, verify) => {
      if (!db) throw new Refusal('LEDGER_UNAVAILABLE', 503)
      const quote = pendingSearch(db, id)
      verify?.()
      return quote
    })
  }

  /** Offline only. The caller authenticates the independent provider bill before confirmation.
   * Only an audited missing counter can accept a ceiling. Legacy and interrupted searches require exact charges.
   * A failed commit or verification requires reinspection before any retry.
   * @param expected - Previously inspected quote and state, checked again inside the write transaction.
   * @param bill - A positive upper bound or exact billed counters and amounts. Never inferred from Messages.
   */
  reconcileSearch(expected: PendingSearch, bill: SearchBill): void {
    this.#write(() => {
      const id = expected.requestId
      const quote = pendingSearch(this.#db, id)
      if (this.#activeSearches.has(id) || quote.status !== expected.status || quote.classification !== expected.classification
        || quote.model !== expected.model || quote.reserved !== expected.reserved || quote.maxUses !== expected.maxUses
        || quote.input !== expected.input || quote.output !== expected.output || quote.unitPriceNanoUsd !== expected.unitPriceNanoUsd
        || bill.requestId !== id || bill.model !== quote.model || bill.unitPriceNanoUsd !== quote.unitPriceNanoUsd) {
        throw new Refusal('SEARCH_QUOTE_MISMATCH', 409)
      }
      if (bill.kind === 'bound') {
        if (quote.status !== 'unknown' || quote.classification !== 'global'
          || units(bill.maxSearchRequests, 1) > quote.maxUses
          || units(bill.maxTotalNanoUsd, 1) > quote.reserved
          || bill.maxTotalNanoUsd < bill.maxSearchRequests * quote.unitPriceNanoUsd) throw new Refusal('INVALID_SEARCH_BILL')
        const changed = this.#db.prepare(`UPDATE search_usage SET classification='bounded'
          WHERE requestId=? AND classification='global' AND searchRequests IS NULL
          AND EXISTS(SELECT 1 FROM search_audit WHERE requestId=? AND stage='response'
            AND errorClass='missing-count' AND httpStatus=200)`).run(id, id)
        if (changed.changes !== 1) throw new Refusal('SEARCH_NOT_BOUNDABLE', 409)
        this.#audit(id, 'billing', 'bound-confirmed', undefined, bill.evidenceDigest)
        return
      }
      const context = contextOf(quote)
      const kind: string = bill.kind
      if (kind !== 'settle' || units(bill.prompt) + units(bill.completion) > context
        || units(bill.searchRequests, 1) > quote.maxUses
        || units(bill.searchCostNanoUsd, 1) !== bill.searchRequests * quote.unitPriceNanoUsd
        || units(bill.totalNanoUsd, 1) !== bill.prompt * quote.input + bill.completion * quote.output + bill.searchCostNanoUsd
        || bill.totalNanoUsd > quote.reserved) throw new Refusal('INVALID_SEARCH_BILL')
      this.#record(id, quote.status, { ...quote, context, search: quote }, bill)
      this.#audit(id, 'reconcile', 'settled', undefined, bill.evidenceDigest)
    })
  }

  /** Inspect prior charges without creating a database or starting a writer during onboarding.
   * @param directory - Private launcher host directory.
   * @param cap - Budget from the launcher policy.
   * @returns Historical usage or empty counters for a new root, with the offline tariff snapshot for first-run clients.
   */
  static history(directory: string, cap: number | null): ReturnType<Ledger['summary']> {
    return readLedger(directory, db => Ledger.#totals(db, cap, false))
  }

  /** Keep offline instance edits mutually exclusive with another launcher's running hosts.
   * @param directory - Private launcher host directory.
   * @param edit - Synchronous instance mutation.
   * @returns The edit result while an existing database is held for reading.
   */
  static whileIdle<T>(directory: string, edit: () => T): T {
    return readLedger(directory, (db, verify) => {
      try {
        db?.prepare('BEGIN').run()
        db?.prepare('SELECT 1 FROM requests LIMIT 1').get()
      } catch { throw new Refusal('LEDGER_UNAVAILABLE', 503) }
      verify?.()
      return edit()
    })
  }

  /** Include unsettled reservations from prior processes.
   * @returns Shared budget, usage counters, write failure state and the offline tariff snapshot.
   */
  summary(): {
    budgetCap: number | null
    committed: number
    pending: number
    promptTokens: number
    completionTokens: number
    totalTokens: number
    searchRequests: number
    searchCostNanoUsd: number
    requests: number
    overruns: number
    failed: boolean
    offlinePricing: PricingTable
  } {
    this.#verify()
    return Ledger.#totals(this.#db, this.#cap, this.#failed)
  }

  static #totals(db: DatabaseSync | undefined, budgetCap: number | null, failed: boolean) {
    if (!db) return { budgetCap, committed: 0, pending: 0, promptTokens: 0, completionTokens: 0,
      totalTokens: 0, searchRequests: 0, searchCostNanoUsd: 0, requests: 0, overruns: 0, failed, offlinePricing }
    // Read-only onboarding can open a ledger predating server search before a writer creates the table.
    const hasSearch = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='search_usage'").get()
    const searches = hasSearch ? db.prepare(`SELECT coalesce(sum(searchRequests),0) AS requests,
      coalesce(sum(searchCostNanoUsd),0) AS cost FROM search_usage`).get() : { requests: 0, cost: 0 }
    const row = db.prepare(`SELECT coalesce(sum(coalesce(estimatedCost,reserved)),0) AS committed,
      coalesce(sum(promptTokens),0) AS promptTokens, coalesce(sum(completionTokens),0) AS completionTokens,
      coalesce(sum(totalTokens),0) AS totalTokens,
      count(*) FILTER (WHERE estimatedCost IS NULL) AS pending, count(*) AS requests,
      count(*) FILTER (WHERE status='overrun') AS overruns FROM requests`).get()
    if (!row || !searches) throw new Refusal('LEDGER_UNAVAILABLE', 503)
    return { budgetCap, committed: units(row.committed), pending: units(row.pending),
      searchRequests: units(searches.requests), searchCostNanoUsd: units(searches.cost),
      promptTokens: units(row.promptTokens), completionTokens: units(row.completionTokens), totalTokens: units(row.totalTokens),
      requests: units(row.requests), overruns: units(row.overruns), failed, offlinePricing }
  }

  /** Checkpoint after requests drain. Always close and release the pin, even on verification failure. */
  close(): void {
    try {
      this.#verify()
      if (this.#db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy !== 0) throw new Refusal('LEDGER_UNAVAILABLE', 503)
      this.#verify()
    } finally { this.#connection.close() }
  }
}

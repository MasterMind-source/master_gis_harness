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

/** The engine releases EXCLUSIVE locking on process death. Outstanding debits survive it. */
export class Ledger {
  #db: DatabaseSync
  #cap: number | null
  #failed = false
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
        CREATE INDEX IF NOT EXISTS pending_search ON search_usage(requestId) WHERE searchRequests IS NULL;`)
      if (!this.#db.prepare("SELECT 1 FROM pragma_table_info('requests') WHERE name='sessionId'").get()) {
        this.#db.exec(`ALTER TABLE requests ADD COLUMN sessionId TEXT;
          ALTER TABLE requests ADD COLUMN inlineImageCount INTEGER;
          ALTER TABLE requests ADD COLUMN inlineImageBytes INTEGER;`)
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

  #write(action: () => void) {
    if (this.#failed) throw new Refusal('LEDGER_UNAVAILABLE', 503)
    this.#verify()
    try {
      this.#db.exec('BEGIN IMMEDIATE')
      action()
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
  }

  /** Commit a worst-case debit before transport. Caller-supplied token estimates have no authority.
   * @param id - Globally unique request ID.
   * @param instance - Authenticated instance.
   * @param model - Allowed model.
   * @param rate - Token rates and any approved search limit and price.
   * @param metadata - Validated loopback correlation and image totals, when available.
   * @param activeSearches - Search IDs still in flight on this proxy. Any other pending search blocks admission.
   * Omission treats every pending search as unresolved.
   */
  reserve(
    id: string, instance: string, model: string, rate: RequestRate, metadata?: RequestMetadata,
    activeSearches?: ReadonlySet<string>,
  ): void {
    const amount = reservation(rate)
    const search = rate.search
    if (search && search.model !== model) throw new Refusal('CONFIGURE_SEARCH_TARIFF')
    this.#write(() => {
      const pending = this.#db.prepare('SELECT requestId FROM search_usage WHERE searchRequests IS NULL')
      for (const { requestId } of pending.iterate()) {
        if (typeof requestId !== 'string' || !activeSearches?.has(requestId)) {
          throw new Refusal('SEARCH_USAGE_PENDING', 503)
        }
      }
      if (this.#db.prepare('SELECT 1 FROM requests WHERE requestId=?').get(id)) throw new Refusal('DUPLICATE', 409)
      if (this.#cap !== null) {
        const totals = Ledger.#totals(this.#db, this.#cap, this.#failed)
        if (totals.overruns) throw new Refusal('TARIFF_BOUND_EXCEEDED', 503)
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
  }

  /** Unknown outcomes continue to consume the full debit.
   * @param id - Existing reservation.
   * @param rate - Original tariff.
   * @param outcome - Final counters, absent on uncertain outcome. An unrequested server charge also stops admission.
   */
  finish(id: string, rate: RequestRate, outcome?: Usage | 'unexpected-search'): void {
    const usage = outcome === 'unexpected-search' ? undefined : outcome
    const total = usage ? units(units(usage.prompt) + units(usage.completion)) : null
    const status = total === null ? 'unknown' : total > rate.context ? 'overrun' : 'settled'
    this.#write(() => {
      let searchCost = 0
      if (outcome === 'unexpected-search') {
        this.#db.prepare('INSERT INTO search_usage(requestId,input,output) VALUES(?,?,?)').run(id, rate.input, rate.output)
      } else if (usage) {
        const quote = this.#db.prepare(`SELECT model,reserved,maxUses,unitPriceNanoUsd,input,output
          FROM search_usage JOIN requests USING(requestId) WHERE requestId=?`).get(id)
        const { search } = rate
        if (quote || search || usage.searchRequests !== undefined) {
          const count = usage.searchRequests
          if (!quote || !search || quote.model !== search.model || quote.maxUses !== search.maxUses
            || quote.unitPriceNanoUsd !== search.unitPriceNanoUsd || quote.input !== rate.input
            || quote.output !== rate.output || quote.reserved !== reservation(rate)
            || count === undefined || !Number.isSafeInteger(count) || count < 0 || count > search.maxUses) {
            throw new Refusal('SEARCH_USAGE_UNKNOWN', 502)
          }
          searchCost = units(count * search.unitPriceNanoUsd)
          this.#db.prepare('UPDATE search_usage SET searchRequests=?,searchCostNanoUsd=? WHERE requestId=?')
            .run(count, searchCost, id)
        }
      }
      const cost = usage ? units(usage.prompt * rate.input + usage.completion * rate.output + searchCost) : null
      const result = this.#db.prepare(`UPDATE requests SET status=?,promptTokens=?,completionTokens=?,totalTokens=?,estimatedCost=?
        WHERE requestId=? AND status='reserved'`)
        .run(status, usage?.prompt ?? null, usage?.completion ?? null, total, cost, id)
      if (result.changes !== 1) throw new Error('Reservation missing')
    })
    if (status === 'overrun') throw new Refusal('TARIFF_BOUND_EXCEEDED', 503)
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

/** A single SQLite owner admits requests across all instances. Amounts are integer billionths of a currency unit. */
import { chmodSync, lstatSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { privateDir, Refusal, units } from './common.ts'

/** Per-token prices in the same units as the deployment cap. */
export interface Rate {
  input: number
  output: number
  context: number
}

/** The provider's input count includes cache reads and writes. */
export interface Usage {
  prompt: number
  completion: number
}

/** Loopback correlation and encoded inline image totals from the admitted Messages request. */
export type RequestMetadata = Readonly<{
  sessionId: string | null
  inlineImageCount: number
  inlineImageBytes: number
}>

/** Validate prices and the maximum debit before allocating any launcher resources.
 * @param rate - Operator's context bound and per-token prices.
 * @returns Worst-case debit in the budget's integer units.
 */
export function reservation(rate: Rate): number {
  return units(units(rate.context, 1) * Math.max(units(rate.input, 1), units(rate.output, 1)))
}

function ledgerFile(directory: string, create: boolean) {
  if (create) privateDir(directory)
  else {
    const dir = lstatSync(directory, { throwIfNoEntry: false })
    if (!dir) return
    if (!dir.isDirectory() || (process.getuid && dir.uid !== process.getuid())) throw new Refusal('UNSAFE_LEDGER')
  }
  const file = join(directory, 'usage.sqlite')
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const path = file + suffix
    let info = lstatSync(path, { throwIfNoEntry: false })
    if (!info) {
      if (suffix) continue
      if (!create) return
      writeFileSync(path, '', { flag: 'wx', mode: 0o600 })
      info = lstatSync(path)
    }
    if (!info.isFile() || info.nlink !== 1 || (process.getuid && info.uid !== process.getuid())) {
      throw new Refusal('UNSAFE_LEDGER')
    }
    if (create && process.platform !== 'win32') chmodSync(path, 0o600)
  }
  return file
}

function readLedger<T>(directory: string, read: (db?: DatabaseSync) => T): T {
  const file = ledgerFile(directory, false)
  if (!file) return read()
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.prepare('PRAGMA trusted_schema=OFF').run()
    return read(db)
  } finally { db.close() }
}

/** The engine releases EXCLUSIVE locking on process death. Outstanding debits survive it. */
export class Ledger {
  #db: DatabaseSync
  #cap: number | null
  #failed = false
  #files: { path: string; ino: bigint; dev: bigint }[]

  constructor(directory: string, budgetCap?: number | null) {
    this.#cap = budgetCap == null ? null : units(budgetCap)
    const file = ledgerFile(directory, true)
    if (!file) throw new Refusal('LEDGER_UNAVAILABLE', 503)
    this.#db = new DatabaseSync(file)
    try {
      this.#db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF')
      if (this.#db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode !== 'wal') throw new Refusal('WAL_REQUIRED')
      this.#db.exec(`BEGIN EXCLUSIVE;
        CREATE TABLE IF NOT EXISTS requests (
          requestId TEXT PRIMARY KEY, instanceId TEXT NOT NULL, model TEXT NOT NULL,
          reserved INTEGER NOT NULL CHECK(reserved>0),
          status TEXT NOT NULL CHECK(status IN ('reserved','unknown','settled','overrun')),
          promptTokens INTEGER, completionTokens INTEGER, totalTokens INTEGER, estimatedCost INTEGER,
          createdAt INTEGER NOT NULL DEFAULT(unixepoch()),
          sessionId TEXT, inlineImageCount INTEGER, inlineImageBytes INTEGER
        ) STRICT;`)
      if (!this.#db.prepare("SELECT 1 FROM pragma_table_info('requests') WHERE name='sessionId'").get()) {
        this.#db.exec(`ALTER TABLE requests ADD COLUMN sessionId TEXT;
          ALTER TABLE requests ADD COLUMN inlineImageCount INTEGER;
          ALTER TABLE requests ADD COLUMN inlineImageBytes INTEGER;`)
      }
      this.#db.exec('COMMIT')
      this.#files = [file, file + '-wal'].map((path) => {
        const { ino, dev } = lstatSync(path, { bigint: true })
        return { path, ino, dev }
      })
    } catch (error) {
      this.#db.close()
      throw error
    }
  }

  #write(action: () => void) {
    if (this.#failed) throw new Refusal('LEDGER_UNAVAILABLE', 503)
    try {
      // A still-open descriptor can accept writes after unlink or chmod on POSIX.
      for (const file of this.#files) {
        const stat = lstatSync(file.path, { bigint: true })
        if (!stat.isFile() || file.ino !== stat.ino || file.dev !== stat.dev || stat.nlink !== 1n
          || (process.platform !== 'win32' && (stat.mode & 0o777n) !== 0o600n)) throw new Error('Unsafe ledger file')
      }
      this.#db.exec('BEGIN IMMEDIATE')
      action()
      this.#db.exec('COMMIT')
    } catch (error) {
      this.#failed = true
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK')
      if (error instanceof Refusal) this.#failed = false
      throw error
    }
  }

  /** Commit a worst-case debit before transport. Caller-supplied token estimates have no authority.
   * @param id - Globally unique request ID.
   * @param instance - Authenticated instance.
   * @param model - Allowed model.
   * @param rate - Operator's upper bound for the model.
   * @param metadata - Validated loopback correlation and image totals, when available.
   */
  reserve(id: string, instance: string, model: string, rate: Rate, metadata?: RequestMetadata): void {
    const amount = reservation(rate)
    this.#write(() => {
      if (this.#db.prepare('SELECT 1 FROM requests WHERE requestId=?').get(id)) throw new Refusal('DUPLICATE', 409)
      if (this.#cap !== null) {
        const totals = this.summary()
        if (totals.overruns) throw new Refusal('TARIFF_BOUND_EXCEEDED', 503)
        if (amount > this.#cap - totals.committed) throw new Refusal('BUDGET', 402)
      }
      this.#db.prepare(`INSERT INTO requests(requestId,instanceId,model,reserved,status,sessionId,inlineImageCount,inlineImageBytes)
        VALUES(?,?,?,?,'reserved',?,?,?)`)
        .run(id, instance, model, amount, metadata?.sessionId ?? null,
          metadata?.inlineImageCount ?? null, metadata?.inlineImageBytes ?? null)
    })
  }

  /** Unknown outcomes continue to consume the full debit.
   * @param id - Existing reservation.
   * @param rate - Original tariff.
   * @param usage - Final counters only, absent on uncertain outcome.
   */
  finish(id: string, rate: Rate, usage?: Usage): void {
    const total = usage ? units(units(usage.prompt) + units(usage.completion)) : null
    const cost = usage ? units(usage.prompt * rate.input + usage.completion * rate.output) : null
    const status = total === null ? 'unknown' : total > rate.context ? 'overrun' : 'settled'
    this.#write(() => {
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
   * @returns Historical usage or empty counters for a new root.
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
    return readLedger(directory, (db) => {
      try {
        db?.prepare('BEGIN').run()
        db?.prepare('SELECT 1 FROM requests LIMIT 1').get()
      } catch { throw new Refusal('LEDGER_UNAVAILABLE', 503) }
      return edit()
    })
  }

  /** Include unsettled reservations from prior processes.
   * @returns Budget, committed amount, request counts, provider-reported token totals and write failure state.
   */
  summary(): {
    budgetCap: number | null
    committed: number
    pending: number
    promptTokens: number
    completionTokens: number
    totalTokens: number
    requests: number
    overruns: number
    failed: boolean
  } {
    return Ledger.#totals(this.#db, this.#cap, this.#failed)
  }

  static #totals(db: DatabaseSync | undefined, budgetCap: number | null, failed: boolean) {
    if (!db) return { budgetCap, committed: 0, pending: 0, promptTokens: 0, completionTokens: 0,
      totalTokens: 0, requests: 0, overruns: 0, failed }
    const row = db.prepare(`SELECT coalesce(sum(coalesce(estimatedCost,reserved)),0) AS committed,
      coalesce(sum(promptTokens),0) AS promptTokens, coalesce(sum(completionTokens),0) AS completionTokens,
      coalesce(sum(totalTokens),0) AS totalTokens,
      count(*) FILTER (WHERE estimatedCost IS NULL) AS pending, count(*) AS requests,
      count(*) FILTER (WHERE status='overrun') AS overruns FROM requests`).get()
    if (!row) throw new Refusal('LEDGER_UNAVAILABLE', 503)
    return { budgetCap, committed: units(row.committed), pending: units(row.pending),
      promptTokens: units(row.promptTokens), completionTokens: units(row.completionTokens), totalTokens: units(row.totalTokens),
      requests: units(row.requests), overruns: units(row.overruns), failed }
  }

  /** Release ownership after all requests have drained. */
  close(): void { this.#db.close() }
}

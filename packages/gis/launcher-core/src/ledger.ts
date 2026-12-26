/** A single SQLite owner admits requests across all instances. Amounts are integer billionths of a currency unit. */
import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createPrivateFile, pinWindowsPath, privateDir, privatePrincipal, Refusal, trustedPython, units, windowsStorage } from './common.ts'
import { offlinePricing, reservation, type PricingTable, type Rate } from './pricing.ts'

export { reservation, type Rate } from './pricing.ts'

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
        ) STRICT;`)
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
   * @param rate - Operator's upper bound for the model.
   * @param metadata - Validated loopback correlation and image totals, when available.
   */
  reserve(id: string, instance: string, model: string, rate: Rate, metadata?: RequestMetadata): void {
    const amount = reservation(rate)
    this.#write(() => {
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
      totalTokens: 0, requests: 0, overruns: 0, failed, offlinePricing }
    const row = db.prepare(`SELECT coalesce(sum(coalesce(estimatedCost,reserved)),0) AS committed,
      coalesce(sum(promptTokens),0) AS promptTokens, coalesce(sum(completionTokens),0) AS completionTokens,
      coalesce(sum(totalTokens),0) AS totalTokens,
      count(*) FILTER (WHERE estimatedCost IS NULL) AS pending, count(*) AS requests,
      count(*) FILTER (WHERE status='overrun') AS overruns FROM requests`).get()
    if (!row) throw new Refusal('LEDGER_UNAVAILABLE', 503)
    return { budgetCap, committed: units(row.committed), pending: units(row.pending),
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

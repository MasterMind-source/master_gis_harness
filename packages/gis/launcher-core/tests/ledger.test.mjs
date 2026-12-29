/** Offline admission and reconciliation against private, disposable SQLite files. */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Ledger } from '../src/ledger.ts'

const chat = { input: 1, output: 2, context: 100 }
const search = { model: 'flash', maxUses: 3, unitPriceNanoUsd: 10 }
const priced = { ...chat, search }
const id = 'legacy-search-req-001-fixture'
const identity = { requestId: id, model: 'flash', unitPriceNanoUsd: 10 }
const bound = { ...identity, kind: 'bound', maxSearchRequests: 2, maxTotalNanoUsd: 28 }
const bill = { ...identity, kind: 'settle', prompt: 4, completion: 2, searchRequests: 2, searchCostNanoUsd: 20, totalNanoUsd: 28 }

function fixture(t) {
  const path = mkdtempSync(join(tmpdir(), 'gis-meter-'))
  t.after(() => rmSync(path, { recursive: true }))
  return path
}

function database(path, action) {
  const db = new DatabaseSync(join(path, 'usage.sqlite'))
  try { action(db) }
  finally { db.close() }
}

function pending(path, errorClass = 'missing-count', httpStatus = 200) {
  const ledger = new Ledger(path)
  try {
    ledger.reserve(id, 'first', 'flash', priced)
    ledger.finish(id, priced, { stage: 'response', httpStatus, errorClass })
  } finally { ledger.close() }
  return Ledger.inspectSearch(path, id)
}

function blocked(ledger, code = 'SEARCH_USAGE_PENDING') {
  for (const rate of [chat, priced]) {
    assert.throws(() => ledger.reserve('new', 'second', 'flash', rate), { code })
  }
}

test('V18 unknown stays globally blocked through additive migration until verified settlement', t => {
  const path = fixture(t)
  pending(path)
  database(path, db => db.exec('DROP TABLE search_audit; ALTER TABLE search_usage DROP COLUMN classification'))
  const legacy = Ledger.inspectSearch(path, id)
  assert.equal(legacy.classification, null)
  database(path, db => assert.equal(db.prepare("SELECT 1 FROM pragma_table_info('search_usage') WHERE name='classification'").get(), undefined))
  const ledger = new Ledger(path)
  try {
    blocked(ledger)
    assert.throws(() => ledger.reconcileSearch(legacy, bound))
    assert.equal(ledger.summary().committed, 230)
    ledger.reconcileSearch(legacy, bill)
    assert.throws(() => ledger.reconcileSearch(legacy, bill), { code: 'SEARCH_NOT_PENDING' })
    assert.equal(ledger.summary().committed, 28)
    assert.equal(ledger.summary().searchRequests, 2)
    assert.equal(ledger.summary().searchCostNanoUsd, 20)
    assert.equal(ledger.summary().pending, 0)
    assert.throws(() => ledger.reserve(id, 'second', 'flash', chat), { code: 'DUPLICATE' })
    ledger.reserve('ok', 'second', 'flash', priced)
  } finally { ledger.close() }
  database(path, db => {
    const audit = db.prepare('SELECT requestId,stage,httpStatus,errorClass FROM search_audit').all()
    assert.deepEqual(audit.map(row => ({ ...row })), [
      { requestId: id, stage: 'reconcile', httpStatus: null, errorClass: 'settled' },
    ])
  })
})

test('no stale, mismatched, zero or inconsistent bill can release a reservation', t => {
  const path = fixture(t)
  const quote = pending(path)
  const ledger = new Ledger(path)
  try {
    for (const change of [{ requestId: 'other' }, { status: 'reserved' }, { classification: null },
      { input: 2 }, { output: 1 }, { reserved: 231 }, { model: 'other' }, { maxUses: 2 }, { unitPriceNanoUsd: 11 }]) {
      assert.throws(() => ledger.reconcileSearch({ ...quote, ...change }, bill))
    }
    for (const change of [{ requestId: 'other' }, { model: 'other' }, { unitPriceNanoUsd: 9 }, { prompt: 99 },
      { searchRequests: 0, searchCostNanoUsd: 0, totalNanoUsd: 8 }, { searchRequests: 1 }, { searchRequests: 4 },
      { searchCostNanoUsd: 0 }, { totalNanoUsd: 0 }, { totalNanoUsd: 230 }, { searchRequests: undefined }]) {
      assert.throws(() => ledger.reconcileSearch(quote, { ...bill, ...change }))
    }
    for (const change of [{ requestId: 'other' }, { model: 'other' }, { unitPriceNanoUsd: 9 }, { maxSearchRequests: 4 },
      { maxSearchRequests: 0 }, { maxTotalNanoUsd: 19 }, { maxTotalNanoUsd: 231 }]) {
      assert.throws(() => ledger.reconcileSearch(quote, { ...bound, ...change }))
    }
    blocked(ledger)
    assert.equal(ledger.summary().committed, 230)
    ledger.reconcileSearch(quote, bound)
    assert.throws(() => ledger.reconcileSearch(quote, bill), { code: 'SEARCH_QUOTE_MISMATCH' })
  } finally { ledger.close() }
  const confirmed = Ledger.inspectSearch(path, id)
  const reopened = new Ledger(path)
  try {
    assert.equal(confirmed.classification, 'bounded')
    reopened.reconcileSearch(confirmed, bill)
    assert.equal(reopened.summary().committed, 28)
    reopened.reserve('new', 'second', 'flash', priced)
  } finally { reopened.close() }
})

test('HTTP status and a quote cannot bound unauthorized, excessive, mismatched or unclassified charges', t => {
  for (const [reason, status] of [['unauthorized', 401], ['over-limit', 200], ['mismatch', 200],
    ['unclassified', 200], ['missing-count', 503], ['missing-count', 600]]) {
    const path = fixture(t)
    const quote = pending(path, reason, status)
    const ledger = new Ledger(path)
    try {
      assert.throws(() => ledger.reconcileSearch(quote, bound), { code: 'SEARCH_NOT_BOUNDABLE' })
      blocked(ledger)
    } finally { ledger.close() }
    database(path, db => assert.equal(db.prepare('SELECT httpStatus FROM search_audit').get().httpStatus,
      status === 600 ? null : status))
  }
})

test('a global block wins even when a concurrent request has a confirmed ceiling', t => {
  const path = fixture(t)
  const ledger = new Ledger(path)
  try {
    ledger.reserve(id, 'first', 'flash', priced)
    ledger.reserve('other', 'second', 'flash', priced)
    ledger.finish(id, priced, { stage: 'response', httpStatus: 200, errorClass: 'missing-count' })
    ledger.finish('other', priced, { stage: 'response', httpStatus: 403, errorClass: 'unauthorized' })
  } finally { ledger.close() }
  const quote = Ledger.inspectSearch(path, id)
  const reopened = new Ledger(path)
  try {
    reopened.reconcileSearch(quote, bound)
    blocked(reopened)
    assert.equal(reopened.summary().committed, 460)
  } finally { reopened.close() }
})

test('an unaudited classification cannot weaken the global block', t => {
  const path = fixture(t)
  pending(path)
  database(path, db => db.exec("UPDATE search_usage SET classification='bounded'"))
  const ledger = new Ledger(path)
  try { blocked(ledger) }
  finally { ledger.close() }
})

test('a pending row with a spurious posted charge prevents opening the writer', t => {
  const path = fixture(t)
  pending(path)
  database(path, db => db.exec('UPDATE requests SET estimatedCost=1'))
  assert.throws(() => new Ledger(path), { code: 'UNSAFE_LEDGER' })
})

test('an audit write failure rolls back settlement and keeps the full debit after restart', t => {
  const path = fixture(t)
  const quote = pending(path)
  database(path, db => db.exec(`CREATE TRIGGER deny BEFORE INSERT ON search_audit
    BEGIN SELECT RAISE(ABORT, 'fixture'); END`))
  const ledger = new Ledger(path)
  try {
    assert.throws(() => ledger.reconcileSearch(quote, bill))
    blocked(ledger, 'LEDGER_UNAVAILABLE')
  } finally { ledger.close() }
  const reopened = new Ledger(path)
  try {
    blocked(reopened)
    assert.equal(reopened.summary().committed, 230)
    assert.equal(reopened.summary().searchRequests, 0)
  } finally { reopened.close() }
})

test('token overrun blocks capped and uncapped chat and search across restarts', t => {
  const path = fixture(t)
  const ledger = new Ledger(path)
  try {
    ledger.reserve('over', 'first', 'flash', chat)
    assert.throws(() => ledger.finish('over', chat, { prompt: 100, completion: 1 }), { code: 'TARIFF_BOUND_EXCEEDED' })
    blocked(ledger, 'TARIFF_BOUND_EXCEEDED')
  } finally { ledger.close() }
  for (const cap of [null, 900]) {
    const reopened = new Ledger(path, cap)
    try { blocked(reopened, 'TARIFF_BOUND_EXCEEDED') }
    finally { reopened.close() }
  }
})

test('an interrupted search has no live exemption on restart', t => {
  const path = fixture(t)
  const ledger = new Ledger(path)
  const expected = { ...identity, input: 1, output: 2, reserved: 230, maxUses: 3, status: 'reserved', classification: null }
  try {
    ledger.reserve(id, 'first', 'flash', priced)
    assert.throws(() => ledger.reconcileSearch(expected, bill), { code: 'SEARCH_QUOTE_MISMATCH' })
    ledger.reserve('chat', 'second', 'flash', chat)
    ledger.reserve('search', 'second', 'flash', priced)
    ledger.finish('search', priced, { prompt: 4, completion: 2, searchRequests: 2 })
    ledger.finish('chat', chat, { prompt: 2, completion: 2 })
  } finally { ledger.close() }
  const orphan = Ledger.inspectSearch(path, id)
  const reopened = new Ledger(path)
  try {
    blocked(reopened)
    assert.throws(() => reopened.finish(id, priced, bill), { code: 'SEARCH_USAGE_UNKNOWN' })
    reopened.reconcileSearch(orphan, bill)
    assert.equal(reopened.summary().pending, 0)
  } finally { reopened.close() }
})

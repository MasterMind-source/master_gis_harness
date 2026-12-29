/** Rehearse the offline CLI against disposable SQLite ledgers with synthetic bills. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { hostEnv } from '../src/common.ts'
import { Ledger } from '../src/ledger.ts'

const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
const id = 'search-rehearsal-fixture'
const evidenceRef = 'provider-bill-fixture-1042'
const digest = createHash('sha256').update(evidenceRef).digest('hex')
const rate = { input: 1, output: 2, context: 100, search: { model: 'flash', maxUses: 3, unitPriceNanoUsd: 10 } }
const bill = {
  'bill-model': 'flash',
  'bill-unit-price-nano-usd': '10',
  'prompt-tokens': '4',
  'completion-tokens': '2',
  'search-requests': '2',
  'search-cost-nano-usd': '20',
  'total-nano-usd': '28',
}

function fixture(t, { legacy = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'gis-search-reconcile-'))
  t.after(() => rmSync(root, { recursive: true }))
  const directory = join(root, 'host')
  const file = join(directory, 'usage.sqlite')
  // A normal launcher would initialize instance storage and fail to parse this policy.
  writeFileSync(join(root, 'policy.json'), '{', { mode: 0o600 })
  const ledger = new Ledger(directory)
  try {
    ledger.reserve(id, 'test', 'flash', rate)
    ledger.finish(id, rate, { stage: 'response', httpStatus: 200, errorClass: 'missing-count' })
  } finally { ledger.close() }
  if (legacy) {
    database(file, db => db.exec('DROP TABLE search_audit; ALTER TABLE search_usage DROP COLUMN classification'), false)
  }
  return { root, directory, file }
}

function database(file, read, readOnly = true) {
  const db = new DatabaseSync(file, { readOnly })
  try { return read(db) }
  finally { db.close() }
}

function run(root, ...args) {
  const { GIS_LAUNCHER_PYTHON, GIS_LAUNCHER_PYTHON_SHA256 } = process.env
  const { status, error, stderr, stdout } = spawnSync(process.execPath, [...process.execArgv, cli, root, 'search', ...args], {
    env: { ...hostEnv(), GIS_LAUNCHER_PYTHON, GIS_LAUNCHER_PYTHON_SHA256, TSX_DISABLE_CACHE: '1', NODE_NO_WARNINGS: '1' },
    encoding: 'utf8',
    timeout: 30000,
  })
  if (error) throw error
  return { status, stderr, stdout }
}

function json(root, args, expectedError) {
  const result = run(root, ...args, '--json')
  assert.equal(result.status, expectedError ? 1 : 0, result.stderr)
  if (expectedError) {
    assert.equal(result.stdout, '')
    assert.equal(JSON.parse(result.stderr).error, expectedError)
    return
  }
  assert.equal(result.stderr, '')
  return JSON.parse(result.stdout)
}

function inspect(root) {
  return json(root, ['inspect', '--request-id', id])
}

function reconcile(confirmation, overrides = {}) {
  return billing('reconcile', confirmation, { ...bill, ...overrides })
}

function bound(confirmation, overrides = {}) {
  return billing('bound', confirmation, {
    'bill-model': bill['bill-model'], 'bill-unit-price-nano-usd': bill['bill-unit-price-nano-usd'],
    'max-search-requests': '2', 'max-total-nano-usd': '28', ...overrides,
  })
}

function billing(command, confirmation, flags) {
  return [command, '--request-id', id, '--confirm', confirmation, '--launcher-stopped', '--billing-verified',
    ...Object.entries({ 'billing-evidence': evidenceRef, ...flags }).flatMap(([name, value]) => [`--${name}`, value])]
}

function accounting(file) {
  return database(file, db => ({
    request: { ...db.prepare('SELECT status,reserved,estimatedCost,promptTokens,completionTokens FROM requests').get() },
    usage: { ...db.prepare('SELECT searchRequests,searchCostNanoUsd FROM search_usage').get() },
    audit: db.prepare("SELECT stage,errorClass,evidenceDigest FROM search_audit WHERE stage IN ('billing','reconcile')")
      .all().map(row => ({ ...row })),
  }))
}

test('inspect reads a V18 unknown reservation without migration or launcher initialization', t => {
  const { root, file } = fixture(t, { legacy: true })
  const bytes = readFileSync(file)
  const quote = inspect(root)
  assert.deepEqual(quote, {
    requestId: id, status: 'unknown', classification: null, model: 'flash',
    input: 1, output: 2, maxUses: 3, unitPriceNanoUsd: 10, reserved: 230, confirmation: quote.confirmation,
  })
  assert.match(quote.confirmation, /^[a-f0-9]{64}$/u)
  assert.deepEqual(inspect(root), quote)
  const human = run(root, 'inspect', '--request-id', id)
  assert.equal(human.status, 0, human.stderr)
  assert.ok(human.stdout.includes(`--confirm ${quote.confirmation}`))
  assert.deepEqual(readFileSync(file), bytes)
  database(file, db => {
    assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='search_audit'").get(), undefined)
    assert.equal(db.prepare("SELECT 1 FROM pragma_table_info('search_usage') WHERE name='classification'").get(), undefined)
  })
  assert.deepEqual(readdirSync(root), ['host', 'policy.json'])
})

test('a verified legacy bill posts exact counters and one audit row across replay', t => {
  const { root, directory, file } = fixture(t, { legacy: true })
  const { confirmation } = inspect(root)
  const args = reconcile(confirmation)
  assert.deepEqual(json(root, args), {
    requestId: id, status: 'settled', searchRequests: 2, searchCostNanoUsd: 20, totalNanoUsd: 28,
  })
  const settled = {
    request: { status: 'settled', reserved: 230, estimatedCost: 28, promptTokens: 4, completionTokens: 2 },
    usage: { searchRequests: 2, searchCostNanoUsd: 20 },
    audit: [{ stage: 'reconcile', errorClass: 'settled', evidenceDigest: digest }],
  }
  assert.deepEqual(accounting(file), settled)
  json(root, args, 'SEARCH_NOT_PENDING')
  assert.deepEqual(accounting(file), settled)
  assert.equal(Ledger.history(directory, null).committed, 28)
  assert.deepEqual(readdirSync(root), ['host', 'policy.json'])
})

test('a verified ceiling admits ordinary chat while retaining the reservation and search block', t => {
  const { root, directory, file } = fixture(t)
  database(file, db => db.exec('ALTER TABLE search_audit DROP COLUMN evidenceDigest'), false)
  const before = inspect(root)
  const args = bound(before.confirmation)
  json(root, bound(before.confirmation, { 'max-total-nano-usd': '231' }), 'INVALID_SEARCH_BILL')
  json(root, [...args, '--search-requests', '2'], 'SEARCH_USAGE')
  assert.deepEqual(json(root, args), { requestId: id, status: 'bounded', maxSearchRequests: 2, maxTotalNanoUsd: 28 })
  const after = inspect(root)
  assert.equal(after.classification, 'bounded')
  assert.equal(after.reserved, before.reserved)
  assert.deepEqual(accounting(file).usage, { searchRequests: null, searchCostNanoUsd: null })
  assert.deepEqual(accounting(file).audit, [{ stage: 'billing', errorClass: 'bound-confirmed', evidenceDigest: digest }])
  json(root, args, 'SEARCH_QUOTE_MISMATCH')
  const ledger = new Ledger(directory)
  try {
    assert.equal(ledger.summary().committed, 230)
    assert.throws(() => ledger.reserve('new-search', 'test', 'flash', rate), { code: 'SEARCH_USAGE_PENDING' })
    ledger.reserve('chat', 'test', 'flash', { input: 1, output: 2, context: 100 })
  } finally { ledger.close() }
  assert.equal(json(root, reconcile(after.confirmation)).status, 'settled')
})

test('a legacy unknown charge cannot be bounded with a provider record', t => {
  const { root, directory } = fixture(t, { legacy: true })
  json(root, bound(inspect(root).confirmation), 'INVALID_SEARCH_BILL')
  assert.equal(inspect(root).classification, null)
  const ledger = new Ledger(directory)
  try {
    assert.throws(() => ledger.reserve('chat', 'test', 'flash', { input: 1, output: 2, context: 100 }),
      { code: 'SEARCH_USAGE_PENDING' })
  } finally { ledger.close() }
})

test('bound and reconcile require a short billing reference without URLs or credential syntax', t => {
  const { root, file } = fixture(t)
  const { confirmation } = inspect(root)
  const before = accounting(file)
  for (const command of [bound, reconcile]) {
    json(root, command(confirmation).filter(flag => flag !== '--billing-evidence' && flag !== evidenceRef), 'SEARCH_BILL_REQUIRED')
    for (const ref of ['', ' ', 'https://billing.example/record', 'sk-fixture', 'x'.repeat(129)]) {
      json(root, command(confirmation, { 'billing-evidence': ref }), 'SEARCH_BILL_REQUIRED')
    }
  }
  assert.deepEqual(accounting(file), before)
})

test('incomplete, zero, inconsistent, and mismatched bills leave the original debit pending', t => {
  const { root, directory, file } = fixture(t)
  const { confirmation } = inspect(root)
  const args = reconcile(confirmation)
  const before = accounting(file)
  json(root, args.filter(flag => flag !== '--launcher-stopped'), 'SEARCH_STOP_REQUIRED')
  json(root, args.filter(flag => flag !== '--billing-verified'), 'SEARCH_BILL_REQUIRED')
  json(root, args.slice(0, -2), 'SEARCH_USAGE')
  for (const changes of [
    { 'search-requests': '0', 'search-cost-nano-usd': '0' },
    { 'search-cost-nano-usd': '0' },
    { 'total-nano-usd': '0' },
    { 'total-nano-usd': '230' },
    { 'search-requests': '1' },
  ]) json(root, reconcile(confirmation, changes), 'INVALID_SEARCH_BILL')
  json(root, reconcile(confirmation, { 'bill-model': 'different' }), 'SEARCH_QUOTE_MISMATCH')
  json(root, reconcile(confirmation, { 'bill-unit-price-nano-usd': '9' }), 'SEARCH_QUOTE_MISMATCH')
  json(root, [...args, '--search-requests', '2'], 'SEARCH_USAGE')
  assert.deepEqual(accounting(file), before)
  assert.equal(Ledger.history(directory, null).committed, 230)
})

test('reconciliation rejects an inspection token after the pending state changes', t => {
  const { root, file } = fixture(t)
  const { confirmation } = inspect(root)
  database(file, db => db.exec("UPDATE requests SET status='reserved'"), false)
  json(root, reconcile(confirmation), 'SEARCH_QUOTE_MISMATCH')
  assert.equal(accounting(file).request.status, 'reserved')
  assert.deepEqual(accounting(file).audit, [])
})

test('an active ledger owner excludes CLI reconciliation despite stop confirmation', t => {
  const { root, directory, file } = fixture(t)
  const { confirmation } = inspect(root)
  const before = accounting(file)
  const active = new Ledger(directory)
  try { json(root, reconcile(confirmation), 'SEARCH_LEDGER_BUSY') }
  finally { active.close() }
  assert.deepEqual(accounting(file), before)
})

test('audit failure rolls back both search counters and the posted charge', t => {
  const { root, file } = fixture(t)
  const { confirmation } = inspect(root)
  const before = accounting(file)
  database(file, db => db.exec(`CREATE TRIGGER reject_reconcile BEFORE INSERT ON search_audit
    WHEN NEW.stage='reconcile' BEGIN SELECT RAISE(ABORT, 'test-audit-refusal'); END`), false)
  json(root, reconcile(confirmation), 'SEARCH_LEDGER_FAILED')
  assert.deepEqual(accounting(file), before)
})

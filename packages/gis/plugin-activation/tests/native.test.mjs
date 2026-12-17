import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import {
  boot, initProfile, loadProfileDirectory, readProfileManifest, readProfilePatches,
} from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-plugin-activation'
const scope = { kind: 'profile', id: 'activation-fixture' }
const name = suffix => '@activation-fixture/bundle-' + suffix
const mod = suffix => '@activation-fixture/module-' + suffix
const row = suffix => 'probe-' + suffix
const write = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
const hash = value => createHash('sha256').update(value).digest('hex')
const binding = suffix => ({ bundle: name(suffix), rowId: row(suffix), moduleName: mod(suffix) })
const mapping = (id, suffix, requires = [], optional = [], readiness = 'not-required') =>
  ({ id: 'gis-' + id, binding: suffix === null ? null : binding(suffix), requires, optional, readiness })
const chosen = ['core', 'anchor', 'retained', 'disabled', 'failed', 'collision-owner']

test('release archive previews a real current profile without writing or loading other GIS plugins', async t => {
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo'])
  const report = { status: 'FAIL', module: import.meta.resolve(pkg), networkInterfaces: Object.keys(networkInterfaces()), checks: [] }
  const evidence = resolve('fixture-readback')
  mkdirSync(evidence)
  let host
  t.after(async () => {
    await host?.fiber.dispose()
    write(process.env.GIS_ACTIVATION_HOST_REPORT, report)
  })
  const home = resolve('activation-home')
  const dir = join(home, 'profiles', scope.id)
  mkdirSync(home, { recursive: true })
  const installAnchor = join(home, 'package.json')
  write(installAnchor, { name: 'activation-test-installation', dependencies: {} })
  initProfile(dir, chosen.map(name))
  const manifestPath = join(dir, 'package.json')
  const patchPath = join(dir, 'cordis.patch.yml')
  const configPath = join(dir, 'cordis.yml')
  const manifest = readProfileManifest(scope.id, dir)
  manifest.dependencies = {}
  const options = {
    schemaVersion: 1, revision: 'fixture-20261212', entries: [
      mapping('plan-target', 'target', ['gis-plan-base'], ['gis-missing-optional']),
      mapping('plan-base', 'base'),
      mapping('compensate', 'compensate'),
      mapping('retained', 'retained', ['gis-anchor']),
      mapping('anchor', 'anchor'),
      mapping('disabled-row', 'disabled'),
      mapping('failed-row', 'failed'),
      mapping('dependency-missing', 'missing-dep', ['gis-not-mapped-at-all']),
      mapping('cycle-one', 'cycle-one', ['gis-cycle-two']),
      mapping('cycle-two', 'cycle-two', ['gis-cycle-one']),
      mapping('unmapped', null),
      mapping('unavailable', 'unavailable'),
      mapping('multiple', 'multiple'),
      mapping('backend', 'backend', [], [], 'unknown'),
      mapping('overlay', 'overlay'),
      mapping('collision', 'collision'),
    ]
  }
  function bundled(suffix, rows) {
    const packageDir = join(dir, 'node_modules', name(suffix))
    mkdirSync(packageDir, { recursive: true })
    write(join(packageDir, 'package.json'), { name: name(suffix), version: '1.0.0', dsh: { bundle: { patch: 'cordis.patch.yml' } } })
    write(join(packageDir, 'cordis.patch.yml'), [{ insert: rows }])
    manifest.dependencies[name(suffix)] = '1.0.0'
  }
  function module(suffix) {
    const packageDir = resolve('node_modules', mod(suffix))
    mkdirSync(packageDir, { recursive: true })
    write(join(packageDir, 'package.json'), { name: mod(suffix), version: '1.0.0', type: 'module', exports: './index.js' })
    const body = suffix === 'failed'
      ? 'export function apply() { throw new Error("fixture-confidential-startup-detail") }\n'
      : 'export function apply() {}\n'
    writeFileSync(join(packageDir, 'index.js'), body)
  }
  bundled('core', [
    { id: 'plugin-manager', name: '@deepseek-ai/dsh-plugin-manager' },
    { id: 'session', name: '@deepseek-ai/dsh-session' },
    { id: 'system-prompt', name: '@deepseek-ai/dsh-system-prompt' },
    { id: 'tools', name: '@deepseek-ai/dsh-tools' },
    { id: 'gis-plugin-activation', name: pkg, config: options },
  ])
  for (const suffix of ['target', 'base', 'compensate', 'anchor', 'retained', 'disabled', 'failed', 'missing-dep', 'cycle-one', 'cycle-two', 'multiple', 'backend', 'companion', 'overlay', 'collision', 'collision-owner']) {
    module(suffix)
    const rows = [{ id: row(suffix === 'collision-owner' ? 'collision' : suffix), name: mod(suffix), ...(suffix === 'disabled' ? { disabled: true } : {}) }]
    if (suffix === 'multiple') rows.push({ id: row('companion'), name: mod('companion') })
    bundled(suffix, rows)
  }
  manifest.dependencies[name('unavailable')] = '1.0.0'
  write(manifestPath, manifest)
  write(configPath, [])
  write(patchPath, [{ id: row('overlay'), disabled: true }])
  write(join(evidence, 'mapping.json'), options)
  const startup = loadProfileDirectory(scope.id, dir, installAnchor)
  const profile = {
    name: scope.id, dir, patchPath, installAnchor, home, cwd: process.cwd(),
    startedBundles: startup.layers.map(layer => layer.packageName), overlays: [], telemetryDisabledEnv: undefined,
  }
  host = await boot(scope.id, configPath, readProfilePatches(scope.id, profile, startup), ctx => {
    ctx.provide('profileContext', profile)
  }, pathToFileURL(process.cwd() + '/').href)
  const planner = host.gisPluginActivation
  const gisEntries = [...host.loader.entries()].filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  report.nativeEntries = [...host.loader.entries()].map(entry => entry.options.name)
  assert.deepEqual(gisEntries.map(entry => entry.options.name), [pkg])
  report.schemas = host.tools.schemas()
  assert.deepEqual(report.schemas, [])
  const sessionOne = host.sessions.create('activation-one', { meta: { cwd: process.cwd() } })
  const sessionTwo = host.sessions.create('activation-two', { meta: { cwd: process.cwd() } })
  const sessionFacts = () => [sessionOne, sessionTwo].map(session => ({ id: session.id, header: session.header }))
  const sessions = JSON.stringify(sessionFacts())
  const files = () => {
    const paths = ['package.json', 'cordis.patch.yml', 'cordis.yml', 'pnpm-workspace.yaml']
    for (const folder of readdirSync(join(dir, 'node_modules', '@activation-fixture')).sort()) {
      paths.push(join('node_modules', '@activation-fixture', folder, 'package.json'))
      paths.push(join('node_modules', '@activation-fixture', folder, 'cordis.patch.yml'))
    }
    return Object.fromEntries(paths.map(path => [path, hash(readFileSync(join(dir, path)))]))
  }
  const copyManifest = name => copyFileSync(manifestPath, join(evidence, name))
  const before = files()
  copyManifest('native-profile-before.json')
  copyFileSync(patchPath, join(evidence, 'native-profile-patch.yml'))
  const initial = await planner.readActivationStatus(scope)
  assert.equal(initial.liveSessionCount, 2)
  assert.equal(initial.nativeHmrObserved, false)
  assert.equal(initial.impact, 'all-sessions-using-profile')
  assert.deepEqual(await planner.readActivationStatus(scope), initial)
  const find = (snapshot, id) => snapshot.entries.find(entry => entry.id === id)
  const target = find(initial, 'gis-plan-target')
  assert.equal(target.bundle.selected, false)
  assert.equal(target.bundle.profileDeclared, true)
  assert.equal(target.bundle.availability, 'profile')
  assert.equal(target.loader, null)
  assert.deepEqual(find(initial, 'gis-anchor').loader, { enabled: true, phase: 'active' })
  assert.deepEqual(find(initial, 'gis-disabled-row').loader, { enabled: false, phase: null })
  assert.equal(find(initial, 'gis-failed-row').loader.phase, 'failed')
  assert(!JSON.stringify(initial).includes('fixture-confidential-startup-detail'))
  report.initial = initial
  report.checks.push('real bundle inventory and Loader phases, profile scope and no model-visible tools')

  const request = (enable = [], disable = [], expectedSnapshot = initial.snapshotId) => ({ scope, expectedSnapshot, enable, disable })
  report.plan = await planner.previewActivation(request(['gis-plan-target']))
  assert.equal(report.plan.ready, true)
  assert.equal(report.plan.disposition, 'review-only')
  assert.equal(report.plan.application, 'restart-required')
  assert.deepEqual(report.plan.requiredClosure, ['gis-plan-base', 'gis-plan-target'])
  assert.deepEqual(report.plan.operations, [{ id: 'gis-plan-base', bundle: name('base'), selection: 'enable' },
  { id: 'gis-plan-target', bundle: name('target'), selection: 'enable' }])
  assert.deepEqual(report.plan.diagnostics, [{ code: 'OPTIONAL_UNAVAILABLE', id: 'gis-plan-target', related: 'gis-missing-optional', level: 'warning' }])
  report.disable = await planner.previewActivation(request([], ['gis-retained']))
  assert.deepEqual(report.disable.operations, [{ id: 'gis-retained', bundle: name('retained'), selection: 'disable' }])
  assert.deepEqual((await planner.previewActivation(request(['gis-disabled-row']))).operations, [])
  assert((await planner.previewActivation(request(['gis-failed-row']))).diagnostics.some(item => item.code === 'LOADER_INACTIVE'))

  const blockers = [
    [[], ['gis-anchor'], 'DEPENDENCY_IN_USE'], [['gis-plan-target'], ['gis-plan-base'], 'DEPENDENCY_IN_USE'],
    [['gis-dependency-missing'], [], 'DEPENDENCY_MISSING'], [['gis-cycle-one'], [], 'DEPENDENCY_CYCLE'],
    [['gis-unmapped'], [], 'UNMAPPED_PLUGIN'], [['gis-new-unknown'], [], 'UNKNOWN_PLUGIN'],
    [['gis-unavailable'], [], 'BUNDLE_UNAVAILABLE'], [['gis-multiple'], [], 'BUNDLE_HAS_OTHER_ROWS'],
    [['gis-backend'], [], 'BACKEND_NOT_READY'],
    [['gis-overlay'], [], 'BUNDLE_MAPPING_CONFLICT'], [['gis-collision'], [], 'BUNDLE_MAPPING_CONFLICT'],
  ]
  report.blockers = []
  for (const [enable, disable, code] of blockers) {
    const preview = await planner.previewActivation(request(enable, disable))
    assert.equal(preview.ready, false)
    assert.deepEqual(preview.operations, [])
    assert(preview.diagnostics.some(item => item.code === code), JSON.stringify(preview))
    report.blockers.push({ enable, disable, code })
  }
  await assert.rejects(planner.previewActivation({ ...request(['gis-anchor']), uri: 'https://example.invalid' }), /INVALID_INTENT/)
  await assert.rejects(planner.previewActivation(request(['gis-anchor'], ['gis-anchor'])), /INVALID_INTENT/)
  await assert.rejects(planner.readActivationStatus({ kind: 'session', id: 'activation-one' }), /UNSUPPORTED_SCOPE/)
  await assert.rejects(planner.readActivationStatus({ ...scope, id: 'other-profile' }), /UNSUPPORTED_SCOPE/)
  await assert.rejects(planner.previewActivation(request(['gis-plan-target']), AbortSignal.abort()), /CANCELLED/)
  const controller = new AbortController()
  const cancellation = planner.previewActivation(request(['gis-plan-target']), controller.signal)
  controller.abort()
  await assert.rejects(cancellation, /CANCELLED/)
  const afterPreview = files()
  assert.deepEqual(afterPreview, before)
  assert.equal(JSON.stringify(sessionFacts()), sessions)
  report.sessionDigests = { before: hash(sessions), afterPreview: hash(JSON.stringify(sessionFacts())) }
  report.refusals = ['INVALID_INTENT', 'UNSUPPORTED_SCOPE', 'CANCELLED', 'STALE_SNAPSHOT']
  report.cancellation = ['pre-aborted', 'in-flight', 'disposed']
  report.checks.push('deterministic dependency-first closure, optional warnings, blockers, cancelled preview and unchanged artifacts')

  // Simulate a persisted startup-only selection change by the authorized fixture operator.
  const edited = readProfileManifest(scope.id, dir)
  edited.dsh.profile.bundles.push(name('target'), '@deepseek-ai/dsh-experimental-schedule-bundle')
  write(manifestPath, edited)
  const afterEdit = files()
  copyManifest('native-profile-after-operator-edit.json')
  await assert.rejects(planner.previewActivation(request(['gis-plan-target'])), /STALE_SNAPSHOT/)
  const current = await planner.readActivationStatus(scope)
  assert.notEqual(current.snapshotId, initial.snapshotId)
  const pending = find(current, 'gis-plan-target')
  assert.equal(pending.bundle.selected, true)
  assert.equal(pending.bundle.started, false)
  assert.equal(pending.loader, null)
  assert.deepEqual(files(), afterEdit)
  assert(readFileSync(manifestPath, 'utf8').includes('@deepseek-ai/dsh-experimental-schedule-bundle'))
  assert.equal(JSON.stringify(sessionFacts()), sessions)
  report.current = current
  copyManifest('native-profile-after-read.json')
  report.profileDigests = { before, afterPreview, afterOperatorEdit: afterEdit, afterRead: files() }
  report.sessionDigests.afterRead = hash(JSON.stringify(sessionFacts()))
  report.checks.push('saved selection re-read, stale snapshot, retired record retained, no mutation or restart')
  write(manifestPath, manifest)
  const confirmed = () => planner.readActivationStatus(scope)
    .then(snapshot => request(['gis-compensate'], [], snapshot.snapshotId))
  const live = new AbortController().signal
  const cancelled = await planner.applyProfileSelection(await confirmed(), AbortSignal.abort())
  assert.equal(cancelled.application, 'cancelled')
  assert.equal(cancelled.beforeDigest, cancelled.afterDigest)
  const first = await planner.applyProfileSelection(await confirmed(), live)
  assert.equal(first.application, 'restart-required', JSON.stringify(first))
  assert.equal(first.afterDigest, first.expectedDigest)
  assert.notEqual(first.beforeDigest, first.afterDigest)
  assert.ok(planner.readProfileRecoveryState().bundles.includes(name('compensate')))
  const restored = await planner.compensateProfileSelection(first, live)
  assert.equal(restored.status, 'restored')
  assert.equal(restored.receipt.afterDigest, first.beforeDigest)
  assert.equal((await planner.compensateProfileSelection(first, live)).status, 'manual-recovery-required')

  const second = await planner.applyProfileSelection(await confirmed(), live)
  const originalPatch = readFileSync(patchPath, 'utf8')
  writeFileSync(patchPath, originalPatch + '# concurrent operator edit\n')
  const drift = planner.readProfileRecoveryState()
  assert.equal((await planner.compensateProfileSelection(second, live)).status, 'concurrent-drift')
  assert.deepEqual(planner.readProfileRecoveryState(), drift)
  assert.equal((await planner.compensateProfileSelection(second, AbortSignal.abort())).status, 'cancelled')
  writeFileSync(patchPath, originalPatch)
  assert.equal((await planner.compensateProfileSelection(second, live)).status, 'restored')
  const third = await planner.applyProfileSelection(await confirmed(), live)
  const selected = await planner.readActivationStatus(scope)
  const removal = await planner.applyProfileSelection(request([], ['gis-compensate'], selected.snapshotId), live)
  assert.equal(removal.application, 'restart-required')
  const bundlePatch = join(dir, 'node_modules', name('compensate'), 'cordis.patch.yml')
  renameSync(bundlePatch, bundlePatch + '.hold')
  try {
    const failed = await planner.compensateProfileSelection(removal, live)
    assert.equal(failed.status, 'rollback-failed')
    assert.equal(failed.receipt.application, 'failed')
    assert.equal(failed.receipt.afterDigest, removal.afterDigest)
    assert.deepEqual(planner.readProfileRecoveryState().bundles.includes(name('compensate')), false)
  } finally {
    renameSync(bundlePatch + '.hold', bundlePatch)
  }
  assert.equal((await planner.compensateProfileSelection(removal, live)).status, 'restored')
  assert.equal((await planner.compensateProfileSelection(third, live)).status, 'restored')
  report.profileMutation = { cancelled, first, restored, drift, rollbackFailure: 'PASS' }
  await gisEntries[0].fiber.dispose()
  assert.equal(host.get('gisPluginActivation'), undefined)
  await assert.rejects(planner.readActivationStatus(scope), /CANCELLED/)
  assert.deepEqual(host.tools.schemas(), [])
  report.status = 'PASS'
})

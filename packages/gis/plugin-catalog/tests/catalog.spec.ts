import assert from 'node:assert/strict'
import {
  getGisCatalogEntriesByPackage, getGisCatalogEntry, gisCatalogEntries, gisCatalogSourceSummary,
} from '../src/contracts.ts'
import { aggregateSources, type RuntimeSources } from '../src/runtime.ts'

const register: (name: string, run: () => void) => void | Promise<void> = process.env['VITEST']
  ? (await import('vitest')).it
  : (await import('node:test')).it

function it(name: string, run: () => void): void {
  void register(name, run)
}

it('exposes the audited placement and resolves shared package exports', () => {
  for (const [source, { entries, packages, tools }] of Object.entries(gisCatalogSourceSummary)) {
    const rows = gisCatalogEntries.filter(row => row.source === source)
    assert.equal(rows.length, entries)
    assert.equal(new Set(rows.map(row => row.packageName)).size, packages)
    assert.equal(rows.flatMap(row => row.tools).length, tools)
  }
  assert.deepEqual(Object.fromEntries(Object.entries(gisCatalogSourceSummary).map(([source, row]) => [source, row.entries])),
    { core: 30, lib: 88, cloud: 2 })
  const qgis = getGisCatalogEntriesByPackage('@deepseek-ai/dsh-gis-qgis-studio')
  assert.deepEqual(qgis.map(({ id, moduleSpecifier, source }) => [id, moduleSpecifier, source]), [
    ['gis-qgis-layout-bridge', '@deepseek-ai/dsh-gis-qgis-studio/layout-bridge', 'core'],
    ['gis-qgis-studio', '@deepseek-ai/dsh-gis-qgis-studio', 'core'],
  ])
  assert.equal(getGisCatalogEntry('gis-qgis-layout-bridge'), qgis[0])
  assert.equal(getGisCatalogEntry('gis-ext-ogc-processes')?.source, 'cloud')
  assert.equal(getGisCatalogEntry('gis-missing'), undefined)
  assert.deepEqual(getGisCatalogEntriesByPackage('@deepseek-ai/dsh-gis-qgis-studio/layout-bridge'), [])
})

it('declares separate development authorization independently of placement', () => {
  const gated = gisCatalogEntries.filter(entry => entry.requiresSeparateAuthorization)
  assert.deepEqual(gated.map(({ id, source }) => [id, source]), [
    ['gis-agent-plugin-creation', 'core'],
    ['gis-geoai-lab', 'lib'],
    ['gis-geoai-tabular-ml', 'lib'],
    ['gis-geoai-vision-guide', 'lib'],
  ])
  const geoai = getGisCatalogEntriesByPackage('@deepseek-ai/dsh-gis-geoai-lab')
  assert.deepEqual(geoai.map(entry => entry.id), gated.slice(1).map(entry => entry.id))
})

it('marks the modules that require isolated Agent mounts', () => {
  const isolated = gisCatalogEntries.filter(entry => entry.requiresIsolatedMount)
  assert.deepEqual(isolated.map(({ id, source }) => [id, source]), [
    ['gis-3d-web', 'lib'],
    ['gis-geoai-lab', 'lib'],
    ['gis-terrain-derivatives', 'lib'],
  ])
})

it('aggregates fresh Doctor tiers without requiring optional runtimes', () => {
  type Doctor = NonNullable<RuntimeSources['doctor']>['value']
  const ready = { status: 'ready', reasonCode: 'READY', affectedPacks: [] } as const
  const capabilities = {
    core_vector_table: ready,
    qgis_cartography: { ...ready, status: 'degraded', reasonCode: 'QGIS_RUNTIME_UNAVAILABLE' },
    geoai_cpu: ready,
    geoai_gpu: { ...ready, status: 'degraded', reasonCode: 'GPU_WORKER_UNAVAILABLE' },
    oci_sandbox: { ...ready, status: 'blocked', reasonCode: 'OCI_NOT_PROBED' },
    dev_authoring: ready,
  } satisfies NonNullable<Doctor['capabilities']>
  const read = (value: Doctor, sampledAt = 10) =>
    aggregateSources([], false, [], { doctor: { value, observedAt: 5, ttlMs: 5 } }, 10, sampledAt).doctor
  const profile = { profile: 'gis-core', ready: true }
  assert.deepEqual(read(profile).value, profile)
  const native = { ...profile, mode: 'native', capabilities } as const
  assert.deepEqual(read(native).value, native)
  assert.equal(read({ ...native, mode: 'oci' }).value?.ready, false)
  assert.equal(read({ ...native, capabilities: { ...capabilities, core_vector_table: capabilities.oci_sandbox } }).value?.ready, false)
  assert.deepEqual(read(native, 11), { source: 'gis-doctor', freshness: 'expired', observedAt: 5, ttlMs: 5, value: null })
})

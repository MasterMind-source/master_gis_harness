import { expect, it } from 'vitest'
import {
  getGisCatalogEntriesByPackage, getGisCatalogEntry, gisCatalogEntries, gisCatalogSourceSummary,
} from '../src/contracts.ts'

it('exposes the audited placement and resolves shared package exports', () => {
  for (const [source, { entries, packages, tools }] of Object.entries(gisCatalogSourceSummary)) {
    const rows = gisCatalogEntries.filter(row => row.source === source)
    expect(rows).toHaveLength(entries)
    expect(new Set(rows.map(row => row.packageName)).size).toBe(packages)
    expect(rows.flatMap(row => row.tools)).toHaveLength(tools)
  }
  const qgis = getGisCatalogEntriesByPackage('@deepseek-ai/dsh-gis-qgis-studio')
  expect(qgis.map(({ id, moduleSpecifier, source }) => [id, moduleSpecifier, source])).toEqual([
    ['gis-qgis-layout-bridge', '@deepseek-ai/dsh-gis-qgis-studio/layout-bridge', 'core'],
    ['gis-qgis-studio', '@deepseek-ai/dsh-gis-qgis-studio', 'core'],
  ])
  expect(getGisCatalogEntry('gis-qgis-layout-bridge')).toBe(qgis[0])
  expect(getGisCatalogEntry('gis-ext-ogc-processes')?.source).toBe('cloud')
  expect(getGisCatalogEntry('gis-missing')).toBeUndefined()
  expect(getGisCatalogEntriesByPackage('@deepseek-ai/dsh-gis-qgis-studio/layout-bridge')).toEqual([])
})

it('declares separate development authorization independently of placement', () => {
  const gated = gisCatalogEntries.filter(entry => entry.requiresSeparateAuthorization)
  expect(gated.map(({ id, source }) => [id, source])).toEqual([
    ['gis-agent-plugin-creation', 'core'],
    ['gis-geoai-lab', 'lib'],
    ['gis-geoai-tabular-ml', 'lib'],
    ['gis-geoai-vision-guide', 'lib'],
  ])
  const geoai = getGisCatalogEntriesByPackage('@deepseek-ai/dsh-gis-geoai-lab')
  expect(geoai.map(entry => entry.id)).toEqual(gated.slice(1).map(entry => entry.id))
})

it('marks the modules that require isolated Agent mounts', () => {
  const isolated = gisCatalogEntries.filter(entry => entry.requiresIsolatedMount)
  expect(isolated.map(({ id, source }) => [id, source])).toEqual([
    ['gis-3d-web', 'lib'],
    ['gis-geoai-lab', 'lib'],
    ['gis-terrain-derivatives', 'lib'],
  ])
})

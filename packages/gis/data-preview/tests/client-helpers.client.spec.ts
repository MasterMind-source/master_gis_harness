import { afterEach, describe, expect, it } from 'vitest'
import { GIS_ID, gisDefinition } from '../src/client/definition.ts'
import { overlayChoices } from '../src/client/useOverlays.tsx'
import { clearGisViewState, restoreGisViewState, saveGisViewState } from '../src/client/view-state.ts'

describe('gisDefinition admission', () => {
  const def = gisDefinition()

  it('admits Session GIS datasets, static images, and authorized 3D viewer artifacts', () => {
    expect(def.id).toBe(GIS_ID)
    expect(def.canOpen?.('dsh-resource://file/session/s1/ny_zones.gpkg')).toBe(true)
    expect(def.canOpen?.('dsh-resource://file/session/s1/data/dem.tif')).toBe(true)
    expect(def.canOpen?.('dsh-resource://file/session/s1/data/map.PNG')).toBe(true)
    expect(def.canOpen?.('dsh-resource://file/session/s1/runs/demo3d/viewer.html')).toBe(true)
    expect(def.canOpen?.(`dsh-resource://file/session/s1/runs/demo3d/viewer.html#sha256=${'a'.repeat(64)}`)).toBe(true)
    expect(def.title('dsh-resource://file/session/s1/runs/demo3d/viewer.html#sha256=' + 'a'.repeat(64))).toBe('viewer.html')
  })

  it('rejects arbitrary HTML, traversal paths, and non-session scopes', () => {
    expect(def.canOpen?.('dsh-resource://file/session/s1/index.html')).toBe(false)
    expect(def.canOpen?.('dsh-resource://file/session/s1/runs/a/b/viewer.html')).toBe(false)
    expect(def.canOpen?.('dsh-resource://file/session/s1/../outside.gpkg')).toBe(false)
    expect(def.canOpen?.('dsh-resource://file/workspace/ny_zones.gpkg')).toBe(false)
  })
})

describe('workspace overlay choices', () => {
  const listing = {
    path: 'survey/current',
    truncated: true,
    entries: [
      { name: 'round 2', type: 'directory' },
      { name: 'primary.gpkg', type: 'file' },
      { name: 'water.GEOJSON', type: 'file' },
      { name: 'roads.fgb', type: 'file' },
      { name: 'slope.TIFF', type: 'file' },
      { name: 'preview.png', type: 'file' },
      { name: 'broken.tif', type: 'other' },
    ],
  } as const

  it('keeps folders and comparable workspace files in listing order', () => {
    expect(overlayChoices(listing, 'vector', './survey/current/primary.gpkg')).toEqual([
      { name: 'round 2', path: 'survey/current/round 2', directory: true },
      { name: 'water.GEOJSON', path: 'survey/current/water.GEOJSON', directory: false },
      { name: 'roads.fgb', path: 'survey/current/roads.fgb', directory: false },
    ])
    expect(overlayChoices(listing, 'raster', 'left.tif')).toEqual([
      { name: 'round 2', path: 'survey/current/round 2', directory: true },
      { name: 'slope.TIFF', path: 'survey/current/slope.TIFF', directory: false },
    ])
  })
})

describe('revision-bound view-state persistence', () => {
  const backing = new Map<string, string>()
  const originalWindow = globalThis.window

  const installMockWindow = () => {
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        sessionStorage: {
          getItem: (k: string) => backing.get(k) ?? null,
          setItem: (k: string, v: string) => { backing.set(k, v) },
          removeItem: (k: string) => { backing.delete(k) },
        },
      },
    })
  }

  afterEach(() => {
    backing.clear()
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: originalWindow,
    })
  })

  it('restores state only when Session, path, and exact artifact revision match', () => {
    installMockWindow()
    saveGisViewState('sess-a', 'ny_zones.gpkg', {
      schemaVersion: 1,
      revision: 'rev-1',
      layer: 0,
      offset: 175,
      window: { west: 580000, south: 4505000, east: 590000, north: 4515000 },
      bands: [1, 2, 3],
      stretchMode: 'histogram',
      stretchLow: 2,
      stretchHigh: 98,
      noDataMask: 'highlight',
      comparePath: 'stations_4326.gpkg',
      compareMode: 'swipe',
      swipePos: 65,
    })

    const matched = restoreGisViewState('sess-a', 'ny_zones.gpkg', 'rev-1')
    expect(matched?.offset).toBe(175)
    expect(matched?.bands).toEqual([1, 2, 3])
    expect(matched?.stretchMode).toBe('histogram')
    expect(matched?.compareMode).toBe('swipe')
    expect(matched?.swipePos).toBe(65)

    // Different session never sees sess-a state
    expect(restoreGisViewState('sess-b', 'ny_zones.gpkg', 'rev-1')).toBeNull()

    // Changed file revision evicts stale state immediately
    expect(restoreGisViewState('sess-a', 'ny_zones.gpkg', 'rev-2')).toBeNull()
    expect(restoreGisViewState('sess-a', 'ny_zones.gpkg', 'rev-1')).toBeNull()

    saveGisViewState('sess-a', 'ny_zones.gpkg', {
      schemaVersion: 1,
      revision: 'rev-2',
      layer: 0,
      offset: 25,
      window: null,
      bands: [1],
      stretchMode: 'percentile',
      stretchLow: 2,
      stretchHigh: 98,
      noDataMask: 'transparent',
      comparePath: '',
      compareMode: 'overlay',
      swipePos: 50,
    })
    clearGisViewState('sess-a', 'ny_zones.gpkg')
    expect(restoreGisViewState('sess-a', 'ny_zones.gpkg', 'rev-2')).toBeNull()
  })
})

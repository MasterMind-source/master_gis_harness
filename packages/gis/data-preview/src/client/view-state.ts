/** Same-origin + Session view-state persistence verified against live artifact revision. */
import type { PreviewWindow } from '../types.ts'

/** Arrangement of two raster views. */
export type CompareMode = 'overlay' | 'swipe' | 'side-by-side'
/** Method used to map raster values to display intensities. */
export type StretchMode = 'percentile' | 'minmax' | 'histogram'
/** Display treatment of missing cells. */
export type NoDataMaskMode = 'transparent' | 'highlight'

/** Tab settings valid only for the recorded file revision. */
export interface PersistedGisViewState {
  schemaVersion: 1
  revision: string
  layer: number
  offset: number
  window: PreviewWindow | null
  bands: number[]
  stretchMode: StretchMode
  stretchLow: number
  stretchHigh: number
  noDataMask: NoDataMaskMode
  comparePath: string
  compareMode: CompareMode
  /** Last released or keyboard-committed divider position. */
  swipePos: number
}

const KEY_PREFIX = 'gis-preview:v1:'

/** Inclusive percentage bounds shared by the divider and view restoration. */
export const swipePositionRange = { min: 5, max: 95 } as const

/**
 * Keep a swipe position within the slider range.
 * @param position - Finite percentage from the stage or stored settings.
 * @returns Percentage within the slider bounds.
 */
export function clampSwipePosition(position: number): number {
  return Math.min(swipePositionRange.max, Math.max(swipePositionRange.min, position))
}

function storageKey(sessionId: string, path: string): string {
  return `${KEY_PREFIX}${sessionId}:${path}`
}

function isFiniteWindow(value: unknown): value is PreviewWindow {
  if (!value || typeof value !== 'object') return false
  const w = value as Record<string, unknown>
  return typeof w.west === 'number' && Number.isFinite(w.west)
    && typeof w.south === 'number' && Number.isFinite(w.south)
    && typeof w.east === 'number' && Number.isFinite(w.east)
    && typeof w.north === 'number' && Number.isFinite(w.north)
    && w.east > w.west && w.north > w.south
}

/**
 * Restore state for the exact file revision returned by the host. Evict stale or malformed entries.
 * @param sessionId - Session owning the view.
 * @param path - Workspace file to preview.
 * @param expectedRevision - Revision reported by the host.
 * @returns Validated settings or null when absent, stale or malformed.
 */
export function restoreGisViewState(sessionId: string, path: string, expectedRevision: string): PersistedGisViewState | null {
  if (typeof window === 'undefined') return null
  const key = storageKey(sessionId, path)
  try {
    const raw = window.sessionStorage.getItem(key)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') {
      window.sessionStorage.removeItem(key)
      return null
    }
    const row = parsed as Record<string, unknown>
    if (row.schemaVersion !== 1 || row.revision !== expectedRevision) {
      window.sessionStorage.removeItem(key)
      return null
    }
    const layer = typeof row.layer === 'number' && Number.isInteger(row.layer) && row.layer >= 0 ? row.layer : 0
    const offset = typeof row.offset === 'number' && Number.isInteger(row.offset) && row.offset >= 0 ? row.offset : 0
    const win = row.window === null ? null : isFiniteWindow(row.window) ? row.window : null
    const bands = Array.isArray(row.bands)
      && (row.bands.length === 1 || row.bands.length === 3)
      && row.bands.every((b): b is number => typeof b === 'number' && Number.isInteger(b) && b >= 1 && b <= 256)
      ? row.bands : [1]
    const stretchMode: StretchMode = row.stretchMode === 'minmax' || row.stretchMode === 'histogram' ? row.stretchMode : 'percentile'
    const stretchLow = typeof row.stretchLow === 'number' && Number.isFinite(row.stretchLow) && row.stretchLow >= 0 && row.stretchLow < 50 ? row.stretchLow : 2
    const stretchHigh = typeof row.stretchHigh === 'number' && Number.isFinite(row.stretchHigh) && row.stretchHigh > stretchLow && row.stretchHigh <= 100 ? row.stretchHigh : 98
    const noDataMask: NoDataMaskMode = row.noDataMask === 'highlight' ? 'highlight' : 'transparent'
    const comparePath = typeof row.comparePath === 'string' && row.comparePath.length <= 512 ? row.comparePath : ''
    const compareMode: CompareMode = row.compareMode === 'swipe' || row.compareMode === 'side-by-side' ? row.compareMode : 'overlay'
    const swipePos = typeof row.swipePos === 'number' && Number.isFinite(row.swipePos) ? clampSwipePosition(row.swipePos) : 50
    return {
      schemaVersion: 1, revision: expectedRevision, layer, offset, window: win,
      bands, stretchMode, stretchLow, stretchHigh, noDataMask, comparePath, compareMode, swipePos,
    }
  } catch {
    return null
  }
}

/**
 * Save view settings when browser session storage is available.
 * @param sessionId - Session owning the view.
 * @param path - Workspace file to preview.
 * @param state - Revision-bound settings to store.
 */
export function saveGisViewState(sessionId: string, path: string, state: PersistedGisViewState): void {
  if (typeof window === 'undefined') return
  try {
    window.sessionStorage.setItem(storageKey(sessionId, path), JSON.stringify(state))
  } catch {
    /* Ignore storage quota or private-mode failures. */
  }
}

/**
 * Remove stored settings for one view.
 * @param sessionId - Session owning the view.
 * @param path - Workspace file to preview.
 */
export function clearGisViewState(sessionId: string, path: string): void {
  if (typeof window === 'undefined') return
  try {
    window.sessionStorage.removeItem(storageKey(sessionId, path))
  } catch {
    /* Ignore storage errors. */
  }
}

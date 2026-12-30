// @vitest-environment jsdom
import { act, render, waitFor } from '@testing-library/react'
import { expect, it, onTestFinished, vi } from 'vitest'
import { ThemePresenter } from '../../../client/ui-layout/src/client/theme-presenter.ts'
import { en } from '../src/client/locales.ts'
import { MapView, type MapLayerSpec } from '../src/client/MapView.tsx'
import { contrast, workbenchTheme } from './panel-contrast.client.ts'

function measureLabel(text: string): TextMetrics {
  const width = text.length * 7
  return {
    width, actualBoundingBoxLeft: 0, actualBoundingBoxRight: width,
    actualBoundingBoxAscent: 8, actualBoundingBoxDescent: 2,
    fontBoundingBoxAscent: 8, fontBoundingBoxDescent: 2, emHeightAscent: 8, emHeightDescent: 2,
    alphabeticBaseline: 0, hangingBaseline: 0, ideographicBaseline: 0,
  }
}

function recordingContext() {
  const strokes: string[] = []
  const labels: { text: string; x: number; y: number; color: string }[] = []
  const backgrounds: string[] = []
  const ctx = {
    fillStyle: '',
    strokeStyle: '',
    setTransform: vi.fn(), save: vi.fn(), restore: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), fill: vi.fn(),
    stroke() { strokes.push(ctx.strokeStyle) },
    measureText: measureLabel,
    fillText(text: string, x: number, y: number) { labels.push({ text, x, y, color: ctx.fillStyle }) },
    fillRect() { backgrounds.push(ctx.fillStyle) },
  }
  const canvasContext: Partial<CanvasRenderingContext2D> = ctx
  return { ctx: canvasContext as CanvasRenderingContext2D, strokes, labels, backgrounds }
}

it('repaints both comparison canvases when the presented theme changes', async () => {
  const theme = await workbenchTheme()
  const presenter = new ThemePresenter()
  const primary = recordingContext()
  const secondary = recordingContext()
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('Path2D', class { moveTo() {} lineTo() {} })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function (this: HTMLCanvasElement) {
    return this.getAttribute('aria-label') === en.map ? primary.ctx : secondary.ctx
  })
  // jsdom does not compute inherited custom properties on the canvas.
  const getComputedStyle = window.getComputedStyle
  const style = vi.spyOn(window, 'getComputedStyle').mockImplementation((element, pseudo) =>
    getComputedStyle(element instanceof HTMLCanvasElement ? document.body : element, pseudo))

  const feature = { id: 'road', properties: {}, shapes: [{ kind: 'line' as const, paths: [[[0, 0], [1, 1]]] }] }
  const bounds = { west: 0, south: 0, east: 1, north: 1 }
  const layers: MapLayerSpec[] = [
    { id: 'a', label: 'Roads A', features: [feature], visible: true, opacity: 1, palette: 'teal', bounds },
    { id: 'b', label: 'Roads B', features: [feature], visible: true, opacity: 1, palette: 'coral', bounds },
  ]
  onTestFinished(() => {
    presenter.dispose()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  theme.setTheme('light')
  presenter.apply(theme.getTheme())
  const ui = render(<MapView crs="EPSG:4326" layers={layers} baseBounds={bounds} selectedFid={feature.id}
    highlightedFeature={null} highlightedBounds={null} focusBounds={null} focusNonce={0}
    compareMode="side-by-side" swipePos={50} t={key => en[key]} />)
  onTestFinished(() => {
    ui.unmount()
  })

  const read = () => theme.getTheme().active.tokens
  const light = read()
  expect(primary.backgrounds.at(-1)).toBe(light['--dsw-alias-bg-layer-3'])
  expect(secondary.backgrounds.at(-1)).toBe(light['--dsw-alias-bg-layer-3'])
  const canvases = ui.container.querySelectorAll('canvas')
  for (const recorded of [primary, secondary]) {
    recorded.labels.length = 0
    recorded.strokes.length = 0
  }

  await act(async () => {
    theme.setTheme('dark')
    presenter.apply(theme.getTheme())
  })
  const dark = read()
  await waitFor(() => {
    expect(primary.backgrounds.at(-1)).toBe(dark['--dsw-alias-bg-layer-3'])
    expect(secondary.backgrounds.at(-1)).toBe(dark['--dsw-alias-bg-layer-3'])
  })
  expect(ui.container.querySelectorAll('canvas')[0]).toBe(canvases[0])
  expect(ui.container.querySelectorAll('canvas')[1]).toBe(canvases[1])
  for (const [recorded, dataStroke] of [[primary, 'rgba(15, 118, 110, 1.000)'], [secondary, 'rgba(194, 65, 12, 1.000)']] as const) {
    expect(recorded.labels.map(label => label.color)).toContain(dark['--dsw-alias-label-secondary'])
    expect(recorded.strokes).toEqual(expect.arrayContaining([
      dataStroke, dark['--dsw-alias-border-l2'], dark['--dsw-alias-bg-overlay'], dark['--dsw-alias-state-warn-label'],
    ]))
  }
  for (const [scheme, tokens] of [['light', light], ['dark', dark]] as const) {
    const background = tokens['--dsw-alias-bg-layer-3']!
    const label = contrast(tokens['--dsw-alias-label-secondary']!, background)
    const outline = contrast(tokens['--dsw-alias-state-warn-label']!, tokens['--dsw-alias-bg-overlay']!)
    expect(label).toBeGreaterThanOrEqual(4.5)
    expect(outline).toBeGreaterThanOrEqual(3)
    console.info(`Map ${scheme} contrast | graticule labels ${label.toFixed(2)}:1 · selection outline on halo ${outline.toFixed(2)}:1`)
  }

  ui.unmount()
  style.mockClear()
  document.body.setAttribute('data-ds-dark-theme', 'updated')
  await Promise.resolve()
  expect(style).not.toHaveBeenCalled()
})

it('keeps graticule labels within the canvas and clear of the map controls', () => {
  const width = 244
  const height = 260
  const { ctx, labels } = recordingContext()
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(ctx)
  vi.spyOn(HTMLCanvasElement.prototype, 'clientWidth', 'get').mockReturnValue(width)
  vi.spyOn(HTMLCanvasElement.prototype, 'clientHeight', 'get').mockReturnValue(height)
  onTestFinished(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  // This extent puts grid lines near both side edges and inside both reserved bands.
  const bounds = { west: 104, south: 35, east: 120, north: 43.6 }
  render(<MapView crs="EPSG:4326" layers={[]} baseBounds={bounds} selectedFid={null}
    highlightedFeature={null} highlightedBounds={null} focusBounds={null} focusNonce={0}
    compareMode="overlay" swipePos={50} t={key => en[key]} />)

  expect(labels.map(label => label.text)).toEqual(['110.000°', '40.000°'])
  for (const { text, x, y } of labels) {
    const metrics = measureLabel(text)
    expect(x).toBeGreaterThanOrEqual(6)
    expect(x + metrics.width).toBeLessThanOrEqual(width - 6)
    expect(y - metrics.actualBoundingBoxAscent).toBeGreaterThanOrEqual(0)
    expect(y + metrics.actualBoundingBoxDescent).toBeLessThanOrEqual(height)
  }
})

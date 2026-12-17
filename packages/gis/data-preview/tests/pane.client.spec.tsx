// @vitest-environment jsdom
import { act, render } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { ComponentProps } from 'react'
import { Pane, type ReadPreview } from '../src/client/Pane.tsx'
import { en } from '../src/client/locales.ts'

it('settles a PNG once, refreshes by revision and cancels obsolete navigation', async () => {
  const signals: AbortSignal[] = []
  const read = vi.fn<ReadPreview>(async (sessionId, path, signal) => {
    signals.push(signal)
    if (signals.length > 4) return new Promise(() => {})
    if (path === 'pending.png') await new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => { resolve() }, { once: true })
    })
    return { ok: true, value: {
      name: path, path, sha256: 'a'.repeat(64), format: 'PNG', image: 'data:image/png;base64,AA==', layers: [],
      source: { sessionId, verified: false, callId: null, qc: null, recordedHash: null },
    } }
  })
  const tab = new AbortController()
  const view = (path: string, revision = 1) => {
    const navigation = { address: 'dsh-resource://file/session/s1/' + path, revision }
    const useTabInfo = () => ({ tab: { navigation, signal: tab.signal } })
    return <Pane useTabInfo={useTabInfo as unknown as ComponentProps<typeof Pane>['useTabInfo']}
      usePanelInfo={vi.fn()} useContextMenu={vi.fn()} read={read} t={key => en[key]} inspect={vi.fn()} viewer3d={vi.fn()} />
  }
  const ui = render(view('one.png'))
  try {
    await ui.findByTestId('gis-thumbnail')
    ui.rerender(view('one.png'))
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 60)) })
    expect(read).toHaveBeenCalledTimes(1)
    expect(ui.queryByRole('status')).toBeNull()
    expect(ui.getByTestId('gis-thumbnail').getAttribute('src')).toContain('data:image/png')
    ui.rerender(view('one.png', 2))
    await ui.findByTestId('gis-thumbnail')
    expect(signals[0]?.aborted).toBe(true)
    expect(read).toHaveBeenCalledTimes(2)
    ui.rerender(view('pending.png'))
    ui.rerender(view('two.png'))
    await ui.findByText('two.png', { selector: 'h3' })
    expect(signals[2]?.aborted).toBe(true)
    expect(read).toHaveBeenCalledTimes(4)
    tab.abort()
    expect(signals[3]?.aborted).toBe(true)
  } finally { ui.unmount() }
})

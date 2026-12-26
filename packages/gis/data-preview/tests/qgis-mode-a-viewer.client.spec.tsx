// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { QgisModeAViewer, parseQgisModeAFrame, type RequestQgisModeA } from '../src/client/QgisModeAViewer.tsx'
import { en, zh } from '../src/client/locales.ts'

const timestamp = 1_798_324_800_123
const digest = 'ab'.repeat(32)
const desktop = { projectId: 'qgis-project', desktopGeneration: 9 }
const viewer = { sandbox: 'allow-scripts', referrerPolicy: 'no-referrer', headers: {} }
const endpoint = '/api/gis/qgis-studio/desktop?sessionId=gis-session&projectId=qgis-project&leaseGeneration=9'
const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0qkAAAAASUVORK5CYII='),
  character => character.charCodeAt(0))

function frame(seq: number) {
  const data = new ArrayBuffer(56 + png.length)
  const header = new DataView(data)
  header.setUint32(0, 0x51474631)
  header.setUint32(4, seq)
  header.setUint32(8, 1)
  header.setUint32(12, 1)
  header.setBigUint64(16, BigInt(timestamp))
  new Uint8Array(data, 24, 32).fill(0xab)
  new Uint8Array(data, 56).set(png)
  return data
}

function ticket(expiresAt = Date.now() + 15_000) {
  return { backend: 'xpra' as const, url: endpoint, protocols: ['binary', 'qgis.one_use'], expiresAt, viewer }
}

const sockets: MockSocket[] = []

class MockSocket {
  binaryType = 'blob'
  protocol = 'binary'
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onclose: (() => void) | null = null
  send = vi.fn()
  close = vi.fn()

  constructor(readonly url: URL, readonly protocols: string[]) { sockets.push(this) }

  receive(data: unknown) { this.onmessage?.({ data }) }
}

const createUrl = vi.fn<(blob: Blob) => string>()
const revokeUrl = vi.fn()

beforeEach(() => {
  sockets.length = 0
  createUrl.mockReset()
  createUrl.mockImplementation(() => 'blob:qgis-' + String(createUrl.mock.calls.length))
  revokeUrl.mockClear()
  vi.stubGlobal('WebSocket', MockSocket)
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL = createUrl
    static override revokeObjectURL = revokeUrl
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function connectedRequest() {
  return vi.fn<RequestQgisModeA>(async action => action === 'mode_a_ticket' ? { ok: true, ticket: ticket() } : { ok: true })
}

function mount(request = connectedRequest(), messages = en) {
  const signal = new AbortController()
  const onFrame = vi.fn()
  const ui = render(<QgisModeAViewer desktop={desktop} signal={signal.signal} request={request} onFrame={onFrame}
    t={key => messages[key]} />)
  const click = (name: string) => fireEvent.click(ui.getByRole('button', { name }))
  return { ...ui, click, onFrame, signal }
}

async function socketAt(index = 0) {
  return waitFor(() => {
    const socket = sockets[index]
    if (!socket) throw new Error('Viewer has not opened a socket')
    return socket
  })
}

it('parses the big-endian QGF1 header and rejects malformed, duplicate and descending frames', () => {
  const valid = frame(300)
  expect(parseQgisModeAFrame(valid, 299)).toEqual({
    frame: { seq: 300, width: 1, height: 1, timestamp, frameDigest: digest }, png,
  })
  expect(parseQgisModeAFrame(valid, 300)).toBeUndefined()
  expect(parseQgisModeAFrame(valid, 301)).toBeUndefined()
  expect(parseQgisModeAFrame(valid.slice(0, 56), 0)).toBeUndefined()
  expect(parseQgisModeAFrame('QGF1', 0)).toBeUndefined()
  for (const offset of [0, 8, 56, 68]) {
    const invalid = valid.slice(0)
    new DataView(invalid).setUint8(offset, 0xff)
    expect(parseQgisModeAFrame(invalid, 0)).toBeUndefined()
  }
})

it('renders increasing PNG frames, reports displayed metadata and releases the previous image and socket', async () => {
  const request = connectedRequest()
  const ui = mount(request)
  ui.click(en.modeAStart)
  const socket = await socketAt()
  socket.onopen?.()
  expect(request.mock.calls.map(([action]) => action)).toEqual(['mode_a_start', 'mode_a_ticket'])
  expect(request).toHaveBeenLastCalledWith('mode_a_ticket', desktop, expect.any(AbortSignal))
  expect(socket.url.pathname + socket.url.search).toBe(endpoint)
  expect(socket.url.protocol).toBe('ws:')
  expect(socket.protocols).toEqual(['binary', 'qgis.one_use'])
  expect(socket.binaryType).toBe('arraybuffer')

  act(() => { socket.receive(frame(4)) })
  const first = ui.getByRole('img', { name: en.modeAFrameAlt })
  expect(first.getAttribute('src')).toBe('blob:qgis-1')
  expect(createUrl.mock.calls[0]?.[0].type).toBe('image/png')
  expect(createUrl.mock.calls[0]?.[0].size).toBe(png.length)
  expect(ui.onFrame).not.toHaveBeenCalled()
  fireEvent.load(first)
  expect(ui.getByRole('status').textContent).toBe(en.modeALive)
  expect(ui.getByText(en.modeAFrameSeq + ' 4')).toBeTruthy()
  expect(ui.getByText(digest)).toBeTruthy()
  expect(ui.onFrame).toHaveBeenCalledExactlyOnceWith({ seq: 4, width: 1, height: 1, timestamp, frameDigest: digest })
  fireEvent.pointerDown(first, { clientX: 10, clientY: 20 })
  fireEvent.keyDown(first, { key: 'Enter' })
  act(() => {
    socket.receive(frame(4))
    socket.receive(frame(3))
    socket.receive('not a binary message')
  })
  expect(createUrl).toHaveBeenCalledTimes(1)

  act(() => { socket.receive(frame(7)) })
  const next = ui.getByRole('img')
  expect(next.getAttribute('src')).toBe('blob:qgis-2')
  expect(revokeUrl).toHaveBeenCalledExactlyOnceWith('blob:qgis-1')
  fireEvent.load(next)
  expect(ui.onFrame).toHaveBeenLastCalledWith({ seq: 7, width: 1, height: 1, timestamp, frameDigest: digest })
  expect(socket.send).not.toHaveBeenCalled()

  ui.unmount()
  expect(revokeUrl.mock.calls).toEqual([['blob:qgis-1'], ['blob:qgis-2']])
  expect(socket.close).toHaveBeenCalledTimes(1)
})

it.each([
  [en, 'Beta', 'Isolated read-only display'],
  [zh, '测试版', '隔离只读显示'],
] as const)('shows the localized beta and isolated display badges', (messages, beta, readOnly) => {
  const ui = mount(connectedRequest(), messages)
  expect(ui.getByText(beta)).toBeTruthy()
  expect(ui.getByText(readOnly)).toBeTruthy()
})

it.each([
  ['ISOLATION_UNAVAILABLE', en.modeAIsolationUnavailable],
  ['MISSING_HELPERS', zh.modeAMissingHelpers],
  ['BUSY', en.modeAOtherTab],
  ['REVOKED', zh.modeARevoked],
] as const)('reports the typed %s recovery state without opening a socket', async (code, notice) => {
  const messages = code === 'MISSING_HELPERS' || code === 'REVOKED' ? zh : en
  const ui = mount(vi.fn<RequestQgisModeA>().mockResolvedValue({ ok: false, code }), messages)
  ui.click(messages.modeAStart)
  expect((await ui.findByRole('alert')).textContent).toBe(notice)
  expect(sockets).toHaveLength(0)
})

it('reconnects with a fresh ticket after expiry and guides the user to close a competing tab', async () => {
  const request = connectedRequest().mockResolvedValueOnce({ ok: true, ticket: ticket(Date.now() - 1) })
  const ui = mount(request)
  ui.click(en.modeAReconnect)
  expect((await ui.findByRole('alert')).textContent).toBe(en.modeATicketExpired)
  expect(sockets).toHaveLength(0)

  ui.click(en.modeAReconnect)
  const socket = await socketAt()
  act(() => { socket.onclose?.() })
  expect(ui.getByRole('alert').textContent).toBe(en.modeAConnectionFailed)
  expect(socket.send).not.toHaveBeenCalled()
  expect(request.mock.calls.map(([action]) => action)).toEqual(['mode_a_ticket', 'mode_a_ticket'])
})

it('keeps an admitted stream open after the consumed ticket expires', async () => {
  vi.useFakeTimers()
  try {
    const ui = mount(connectedRequest().mockResolvedValueOnce({ ok: true, ticket: ticket(Date.now() + 100) }))
    await act(async () => { ui.click(en.modeAReconnect) })
    const socket = sockets[0]
    if (!socket) throw new Error('Viewer has not opened a socket')
    act(() => {
      socket.onopen?.()
      vi.advanceTimersByTime(101)
      socket.receive(frame(1))
    })
    fireEvent.load(ui.getByRole('img'))
    expect(ui.queryByRole('alert')).toBeNull()
    expect(ui.getByRole('status').textContent).toBe(en.modeALive)
    expect(socket.send).not.toHaveBeenCalled()
    expect(socket.close).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})

it('clears the old frame on revocation and keeps the sequence floor on reconnect', async () => {
  const ui = mount()
  ui.click(en.modeAReconnect)
  const first = await socketAt()
  act(() => { first.receive(frame(10)) })
  fireEvent.load(ui.getByRole('img'))
  act(() => { first.onclose?.() })
  expect(ui.getByRole('alert').textContent).toBe(en.modeAConnectionLost)
  expect(ui.queryByRole('img')).toBeNull()
  expect(revokeUrl).toHaveBeenCalledWith('blob:qgis-1')

  ui.click(en.modeAReconnect)
  const second = await socketAt(1)
  act(() => { second.receive(frame(10)) })
  expect(ui.queryByRole('img')).toBeNull()
  act(() => { second.receive(frame(11)) })
  fireEvent.load(ui.getByRole('img'))
  expect(ui.onFrame).toHaveBeenLastCalledWith(expect.objectContaining({ seq: 11 }))
  ui.click(en.modeAStop)
  expect((await ui.findByRole('alert')).textContent).toBe(en.modeARevoked)
  expect(ui.queryByRole('img')).toBeNull()
  expect(second.close).toHaveBeenCalledTimes(1)
  expect(second.send).not.toHaveBeenCalled()
})

it('discards a ticket that arrives after the tab lifetime ends', async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<RequestQgisModeA>>>()
  const request = connectedRequest().mockReturnValueOnce(pending.promise)
  const ui = mount(request)
  ui.click(en.modeAReconnect)
  expect(request).toHaveBeenCalledTimes(1)
  act(() => { ui.signal.abort() })
  expect(request.mock.calls[0]?.[2].aborted).toBe(true)
  await act(async () => { pending.resolve({ ok: true, ticket: ticket() }) })
  expect(sockets).toHaveLength(0)
  expect(ui.queryByRole('img')).toBeNull()
})

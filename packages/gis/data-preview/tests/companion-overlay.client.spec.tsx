// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ComputerUseAudit, ComputerUsePending, ComputerUseResult, ComputerUseStatus } from '../src/types.ts'
import { CompanionOverlay, type RequestCompanion } from '../src/client/CompanionOverlay.tsx'
import { en, zh, type GisKey } from '../src/client/locales.ts'

const session = SessionId('gis-session')
const desktop = { projectId: 'a'.repeat(64), desktopGeneration: 9 }
const idle: ComputerUseStatus = {
  desktop, held: false, leaseGeneration: null, revokedGeneration: 0, emergencyStopped: false, executing: false, pending: null,
}
const controlled = { ...idle, held: true, leaseGeneration: 12 }
const stopped = { ...idle, desktop: null, revokedGeneration: 12, emergencyStopped: true }
const nonce = 'b'.repeat(64)
const frameDigest = 'c'.repeat(64)
const targetSpecDigest = 'd'.repeat(64)

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

function proposal(preview: ComputerUsePending['preview'] = { actionCategory: 'click', x: 81, y: 24 }) {
  return { nonce, frameDigest, targetSpecDigest, expiresAt: Date.now() + 15_000, preview }
}

function host(initial = idle, entries: ComputerUseAudit[] = []) {
  let status = initial
  const request = vi.fn<RequestCompanion>(async (_session, method) => {
    if (method === 'acquireLease') status = controlled
    if (method === 'releaseLease') status = { ...idle, revokedGeneration: 12 }
    if (method === 'approveAction' || method === 'rejectAction') status = { ...status, pending: null }
    if (method === 'emergencyStop') status = stopped
    return method === 'getAuditLog' ? { ok: true, status, entries } : { ok: true, status }
  })
  return { request, update: (value: ComputerUseStatus) => { status = value } }
}

function mount(request: RequestCompanion, messages: Record<GisKey, string> = en) {
  const t = (key: GisKey, params?: Record<string, unknown>) =>
    messages[key].replace(/\{(\w+)\}/gu, (match: string, name: string) => {
      const value = params?.[name]
      return typeof value === 'number' || typeof value === 'string' ? String(value) : match
    })
  const ui = render(<CompanionOverlay sessionId={session} request={request} t={t} />)
  const toggle = () => ui.getByRole('button', { name: new RegExp(messages.companionTitle, 'u') })
  async function open() {
    fireEvent.click(await waitFor(toggle))
    await waitFor(() => { expect(ui.getByRole('dialog', { name: messages.companionDrawer })).toBeTruthy() })
    return within(ui.getByRole('dialog'))
  }
  return { ...ui, open, toggle, t }
}

it('renders nothing during discovery, failed probes and confirmed absence, then discovers a new desktop', async () => {
  vi.useFakeTimers()
  const { request, update } = host({ ...idle, desktop: null })
  request.mockRejectedValueOnce(new Error('Method not found'))
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce({ ok: false, code: 'UNAVAILABLE' })
    .mockResolvedValueOnce({ ok: false, code: 'STALE_LEASE' })
    .mockResolvedValueOnce({ ok: false, code: 'DENIED' })
  const ui = mount(request)
  expect(ui.container.firstChild).toBeNull()
  await act(async () => {})
  expect(ui.container.firstChild).toBeNull()
  for (let i = 0; i < 5; i++) {
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(ui.container.firstChild).toBeNull()
  }
  expect(request).toHaveBeenCalledTimes(6)
  update(idle)
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
  expect(ui.getByText(en.companionIdle)).toBeTruthy()
  update({ ...idle, desktop: null })
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
  expect(ui.container.firstChild).toBeNull()
  request.mockResolvedValueOnce({ ok: false, code: 'UNAVAILABLE' })
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
  expect(ui.container.firstChild).toBeNull()
})

it('keeps only Emergency Stop available when lock loss makes pending lease reads unavailable', async () => {
  vi.useFakeTimers()
  const { request } = host({ ...controlled, pending: proposal() })
  const ui = mount(request)
  await act(async () => {})
  fireEvent.click(ui.toggle())
  await act(async () => {})
  expect(ui.getByRole('button', { name: en.companionApprove })).toBeTruthy()
  request.mockResolvedValueOnce({ ok: false, code: 'UNAVAILABLE' }).mockRejectedValueOnce(new Error('transport'))
  await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
  expect(ui.getByRole('alert').textContent).toBe(en.companionRequestFailed)
  expect(ui.getByRole('status').textContent).toBe(en.companionUnavailable)
  expect(ui.queryByRole('button', { name: en.companionApprove })).toBeNull()
  expect(ui.queryByRole('button', { name: en.companionRelease })).toHaveProperty('disabled', true)
  fireEvent.click(within(ui.getByRole('dialog')).getByRole('button', { name: en.companionStop }))
  await act(async () => {})
  expect(request).toHaveBeenCalledWith(session, 'emergencyStop', desktop, expect.any(AbortSignal))
  expect(ui.getByText(en.companionStopped)).toBeTruthy()
  request.mockResolvedValueOnce({ ok: false, code: 'UNAVAILABLE' })
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
  expect(ui.getByRole('alert').textContent).toBe(en.companionRequestFailed)
  expect(ui.getByRole('status').textContent).toBe(en.companionUnavailable)
  expect(within(ui.getByRole('dialog')).getByRole('button', { name: en.companionStop })).toHaveProperty('disabled', true)
})

it.each([['en', 'Beta', en], ['zh', '测试版', zh]] as const)('renders the %s pill and its %s drawer badge', async (_locale, badge, messages) => {
  const { request } = host()
  const ui = mount(request, messages)
  await ui.findByText(messages.companionIdle)
  expect(within(ui.toggle()).getByText(badge)).toBeTruthy()
  expect(ui.toggle().getAttribute('aria-expanded')).toBe('false')
  expect(ui.getByRole('button', { name: messages.companionStop })).toHaveProperty('disabled', false)
  const drawer = await ui.open()
  expect(drawer.getByText(badge)).toBeTruthy()
  expect(drawer.getByText(messages.companionScope).textContent).toContain('CLI')
  expect(drawer.getByText(messages.companionScope).textContent).toContain('API')
  expect(drawer.getByText(messages.companionScope).textContent).toContain('MCP')
})

it('toggles the drawer and dismisses it with Escape or a click outside', async () => {
  const { request } = host()
  const ui = mount(request)
  const drawer = await ui.open()
  expect(ui.toggle().getAttribute('aria-expanded')).toBe('true')
  expect(document.activeElement).toBe(drawer.getByRole('button', { name: en.close }))
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  expect(ui.queryByRole('dialog')).toBeNull()
  expect(document.activeElement).toBe(ui.toggle())
  await ui.open()
  fireEvent.pointerDown(document.body)
  expect(ui.queryByRole('dialog')).toBeNull()
  await ui.open()
  fireEvent.click(ui.toggle())
  expect(ui.toggle().getAttribute('aria-expanded')).toBe('false')
})

it('uses one private UUID v4 for status, acquisition, audit and generation-bound release', async () => {
  const { request } = host()
  const ui = mount(request)
  await ui.findByText(en.companionIdle)
  const controller = request.mock.calls[0]?.[2] as { controllerInstanceId: string }
  expect(controller.controllerInstanceId).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/u)
  const drawer = await ui.open()
  expect(drawer.getByText('Desktop generation 9')).toBeTruthy()
  expect(drawer.getByText(desktop.projectId)).toBeTruthy()
  expect(request).toHaveBeenCalledWith(session, 'getAuditLog', controller, expect.any(AbortSignal))
  fireEvent.click(drawer.getByRole('button', { name: en.companionAcquire }))
  await ui.findByText(en.companionActive)
  expect(request).toHaveBeenCalledWith(session, 'acquireLease', { ...controller, ...desktop }, expect.any(AbortSignal))
  expect(drawer.getByText('Lease generation 12')).toBeTruthy()
  fireEvent.click(drawer.getByRole('button', { name: en.companionRelease }))
  await ui.findByText(en.companionIdle)
  expect(request).toHaveBeenCalledWith(session, 'releaseLease', { ...controller, leaseGeneration: 12 }, expect.any(AbortSignal))
  expect(document.body.innerHTML).not.toContain(controller.controllerInstanceId)
})

it.each([
  ['approveAction', en.companionApprove], ['rejectAction', en.companionReject],
] as const)('shows the proposed action diff and calls %s for exactly that nonce', async (method, button) => {
  const pending = proposal()
  const { request } = host({ ...controlled, pending })
  const ui = mount(request)
  await ui.findByText(en.companionOnePending)
  const drawer = await ui.open()
  expect(drawer.getByText(en.companionActionCategory)).toBeTruthy()
  expect(drawer.getByText(en.companionClick)).toBeTruthy()
  expect(drawer.getByText('Desktop pixel X 81, Y 24')).toBeTruthy()
  expect(drawer.getByText(frameDigest)).toBeTruthy()
  expect(drawer.getByText(targetSpecDigest)).toBeTruthy()
  expect(drawer.getByText(en.companionExpires).nextElementSibling?.querySelector('time')?.dateTime)
    .toBe(new Date(pending.expiresAt).toISOString())
  expect(document.body.innerHTML).not.toContain(nonce)
  fireEvent.click(drawer.getByRole('button', { name: button }))
  await drawer.findByText(en.companionNoPending)
  expect(request).toHaveBeenCalledWith(session, method,
    { ...request.mock.calls[0]?.[2], leaseGeneration: 12, nonce }, expect.any(AbortSignal))
  expect(request.mock.calls.filter(([, name]) => name === method)).toHaveLength(1)
  expect(ui.queryByText(en.companionOnePending)).toBeNull()
})

it('renders only redacted text length and whitelisted audit fields in newest-first order', async () => {
  const preview = { actionCategory: 'type' as const, length: 14, text: 'private target' }
  const latest = { timestamp: Date.now(), leaseGeneration: 12, event: 'proposed' as const,
    actionCategory: 'type' as const, ownerId: 'private owner', nonce, frameDigest, screenshot: 'private frame' }
  const first = { timestamp: latest.timestamp - 1, leaseGeneration: 12, event: 'acquired' as const, actionCategory: null }
  const { request } = host({ ...controlled, pending: proposal(preview) }, [first, latest])
  const drawer = await mount(request).open()
  expect(await drawer.findByText('Text redacted (14 UTF-16 code units)')).toBeTruthy()
  const log = await drawer.findByRole('list', { name: en.companionAudit })
  const [newest, oldest] = within(log).getAllByRole('listitem')
  expect(newest?.textContent).toContain(`${en.companionAuditProposed} · ${en.companionType} · Lease generation 12`)
  expect(oldest?.textContent).toContain(en.companionAuditAcquired)
  expect(newest?.querySelector('time')?.dateTime).toBe(new Date(latest.timestamp).toISOString())
  for (const value of [preview.text, latest.ownerId, latest.screenshot, nonce]) expect(document.body.innerHTML).not.toContain(value)
  expect(log.textContent).not.toContain(frameDigest)
})

it('keeps another holder’s proposal private and permits a one-click stop from the collapsed pill', async () => {
  const { request } = host({ ...controlled, leaseGeneration: null, pending: proposal() })
  const ui = mount(request)
  await ui.findByText(en.companionActive)
  expect(ui.queryByText(en.companionOnePending)).toBeNull()
  const drawer = await ui.open()
  expect(drawer.getByText(en.companionOtherHolder)).toBeTruthy()
  expect(drawer.queryByRole('button', { name: en.companionApprove })).toBeNull()
  expect(drawer.getByRole('button', { name: en.companionAcquire })).toHaveProperty('disabled', true)
  expect(drawer.getByRole('button', { name: en.companionRelease })).toHaveProperty('disabled', true)
  fireEvent.click(ui.toggle())
  fireEvent.click(ui.getByRole('button', { name: en.companionStop }))
  await ui.findByText(en.companionStopped)
  expect(request).toHaveBeenCalledWith(session, 'emergencyStop', desktop, expect.any(AbortSignal))
  expect(ui.getByRole('button', { name: en.companionStop })).toHaveProperty('disabled', true)
  expect(request.mock.calls.filter(([, method]) => method === 'emergencyStop')).toHaveLength(1)
})

it('can stop in the drawer while approval is in flight and ignores the superseded outcome', async () => {
  const { request } = host({ ...controlled, pending: proposal() })
  const ui = mount(request)
  const drawer = await ui.open()
  const approve = await drawer.findByRole('button', { name: en.companionApprove })
  const approval = Promise.withResolvers<ComputerUseResult>()
  request.mockImplementationOnce(() => approval.promise)
  fireEvent.click(approve)
  fireEvent.click(drawer.getByRole('button', { name: en.companionStop }))
  await ui.findByText(en.companionStopped)
  await act(async () => { approval.resolve({ ok: false, code: 'OUTCOME_UNKNOWN' }) })
  expect(request).toHaveBeenCalledWith(session, 'emergencyStop', desktop, expect.any(AbortSignal))
  expect(ui.getByText(en.companionStopped)).toBeTruthy()
  expect(ui.queryByRole('alert')).toBeNull()
  expect(drawer.queryByRole('button', { name: en.companionApprove })).toBeNull()
})

it('polls when collapsed and drops pending controls when the latest generation is revoked', async () => {
  vi.useFakeTimers()
  const { request, update } = host({ ...controlled, pending: proposal() })
  const ui = mount(request)
  await act(async () => {})
  expect(ui.getByText(en.companionOnePending)).toBeTruthy()
  update({ ...controlled, pending: proposal(), revokedGeneration: 12, executing: true })
  await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
  expect(within(ui.toggle()).getByText(en.companionExecuting)).toBeTruthy()
  expect(ui.queryByText(en.companionOnePending)).toBeNull()
  fireEvent.click(ui.toggle())
  await act(async () => {})
  expect(ui.getByRole('button', { name: en.companionRelease })).toHaveProperty('disabled', true)
  expect(ui.queryByRole('button', { name: en.companionApprove })).toBeNull()
})

it('removes decision controls on local expiry even before the Host sends an update', async () => {
  vi.useFakeTimers()
  const pending = { ...proposal({ actionCategory: 'hotkey', key: 'Escape' }), expiresAt: Date.now() + 200 }
  const { request } = host({ ...controlled, pending })
  const ui = mount(request)
  await act(async () => {})
  fireEvent.click(ui.toggle())
  await act(async () => {})
  expect(ui.getByText('Escape')).toBeTruthy()
  expect(ui.getByRole('button', { name: en.companionApprove })).toBeTruthy()
  await act(async () => { await vi.advanceTimersByTimeAsync(200) })
  expect(ui.getByText(en.companionAuditExpired)).toBeTruthy()
  expect(ui.queryByText(en.companionOnePending)).toBeNull()
  expect(ui.queryByRole('button', { name: en.companionApprove })).toBeNull()
})

it('clears prior authority on a denied status and keeps command buttons inactive', async () => {
  const { request } = host({ ...controlled, pending: proposal() })
  const ui = mount(request)
  await ui.findByText(en.companionOnePending)
  request.mockResolvedValue({ ok: false, code: 'DENIED' })
  const drawer = await ui.open()
  expect((await ui.findByRole('alert')).textContent).toBe(en.companionDenied)
  expect(drawer.queryByRole('button', { name: en.companionApprove })).toBeNull()
  for (const name of [en.companionAcquire, en.companionRelease, en.companionStop]) {
    expect(drawer.getByRole('button', { name })).toHaveProperty('disabled', true)
  }
})

it('reports an uncertain approval without presenting the attempted nonce again', async () => {
  const { request } = host({ ...controlled, pending: proposal() })
  const ui = mount(request)
  const drawer = await ui.open()
  const approve = await drawer.findByRole('button', { name: en.companionApprove })
  request.mockRejectedValueOnce(new Error('private transport error'))
  fireEvent.click(approve)
  expect((await ui.findByRole('alert')).textContent).toBe(en.companionOutcomeUnknown)
  expect(document.body.innerHTML).not.toContain('private transport error')
  expect(drawer.queryByRole('button', { name: en.companionApprove })).toBeNull()
  expect(drawer.queryByRole('button', { name: en.companionReject })).toBeNull()
  expect(request.mock.calls.filter(([, method]) => method === 'approveAction')).toHaveLength(1)
})

it('reports an unconfirmed Emergency Stop even if the Host records the stop fence', async () => {
  const { request, update } = host(controlled)
  const ui = mount(request)
  await ui.findByText(en.companionActive)
  request.mockImplementationOnce(async () => {
    update(stopped)
    return { ok: false, code: 'OUTCOME_UNKNOWN' }
  })
  fireEvent.click(ui.getByRole('button', { name: en.companionStop }))
  await ui.findByText(en.companionStopped)
  expect(ui.getByRole('alert').textContent).toBe(en.companionStopUnknown)
  expect(request.mock.calls.filter(([, method]) => method === 'emergencyStop')).toHaveLength(1)
})

it('drops the previous Session’s in-flight status, even when the carrier resolves after cancellation', async () => {
  const { request } = host()
  const old = Promise.withResolvers<ComputerUseResult>()
  request.mockImplementationOnce(() => old.promise)
  const ui = mount(request)
  ui.rerender(<CompanionOverlay sessionId={SessionId('another-session')} request={request} t={ui.t} />)
  await ui.findByText(en.companionIdle)
  expect(request.mock.calls[0]?.[3].aborted).toBe(true)
  await act(async () => { old.resolve({ ok: true, status: { ...controlled, pending: proposal() } }) })
  expect(ui.queryByText(en.companionOnePending)).toBeNull()
  expect(ui.getByText(en.companionIdle)).toBeTruthy()
})

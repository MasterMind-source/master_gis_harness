// @vitest-environment jsdom
import { act, fireEvent, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { createTrainingRemote, metrics, readExperiment, snapshot, trainingSetting, type TrainingRemote } from '../src/training-data.ts'
import { attachTraining } from '../src/training-panel.tsx'

it.each(['{"epoch":1,"loss":1e999,"mAP":0}', '{"epoch":1,"loss":1,"mAP":2}',
  '{"epoch":1,"loss":1,"mAP":0,"note":"restart"}', '{"epoch":1,"loss":1,"mAP":0,"loss":2}'])(
  'rejects malformed training history %#', (line) => { expect(() => metrics(line)).toThrow() })

it('projects validated YOLO rows onto the training curves', () => {
  const point = { epoch: 1, loss: 1, mAP: 0.2 }
  const row = { ...point, mAP50: 0.5, mAP50_95: 0.2, box_loss: 0.2, cls_loss: 0.3, dfl_loss: 0.5,
    vram_mib: 512, timestamp: 1797627702000 }
  const { vram_mib: _vram, timestamp: _time, ...curves } = row
  expect(metrics(JSON.stringify(row))).toEqual([curves])
  for (const bad of [{ extra: 0 }, { mAP50_95: 1 }, { timestamp: -1 }, { timestamp: undefined }, { box_loss: 'bad' }]) {
    expect(() => metrics(JSON.stringify({ ...row, ...bad }))).toThrow()
  }
})

const regression = [
  { epoch: 1, loss: 273.189, batch_size: 1, tile_size: 256, val_loss: 232.486, val_rmse: 238.474, val_ubrmse: 50.867 },
  { epoch: 2, loss: 273.172, batch_size: 1, tile_size: 256, val_loss: 232.472, val_rmse: 238.461, val_ubrmse: 50.867 },
]
const lines = (rows: object[]) => rows.map(row => JSON.stringify(row)).join('\n')

const yolo = { epoch: 1, loss: 1, mAP: 0.3, mAP50: 0.6, mAP50_95: 0.3, recall: 0.7,
  box_loss: 0.2, cls_loss: 0.3, dfl_loss: 0.5 }
const segmentation = { epoch: 1, loss: 1, mAP: 0.6, miou: 0.5, dice: 0.7, foreground_fraction: 0.2 }
const change = { epoch: 1, loss: 1, mAP: 0.4, f1: 0.6, iou: 0.5, false_alarm_rate: 0.1, no_change_fraction: 0.7 }

it('polls all four driver histories without confusing foreground AP with detection', async () => {
  const rows = [{ ...yolo, batch_size: 1 }, { ...segmentation, batch_size: 2, tile_size: 512 }, change, regression[0]]
  const directory: Pick<FileSystemDirectoryHandle, 'getFileHandle' | 'getDirectoryHandle'> = {
    async getFileHandle(name = 'metrics.jsonl') {
      expect(name).toBe('metrics.jsonl')
      const text = JSON.stringify(rows.shift())
      const file = new File([text], name)
      file.text = async () => text
      return { getFile: async () => file } as FileSystemFileHandle
    },
    async getDirectoryHandle(): Promise<FileSystemDirectoryHandle> { throw new DOMException('Missing preview', 'NotFoundError') },
  }
  for (const point of [yolo, segmentation, change, metrics(lines(regression))[0]]) {
    expect(await readExperiment(directory as FileSystemDirectoryHandle)).toEqual({ points: [point] })
  }
})

it('plots additional reported scores and rejects missing, mixed or out-of-range fields', () => {
  for (const row of [{ ...yolo, precision: 0.8 }, { ...segmentation, pixel_accuracy: 0.9, f1: 0.7, val_loss: 1 },
    { ...change, precision: 0.8, recall: 0.5, val_loss: 1 }, { epoch: 1, loss: 1, r2: -2, huber: 1, mae: 2, rmse: 3 }]) {
    expect(metrics(JSON.stringify(row))).toEqual([row])
  }
  for (const row of [{ ...yolo, dfl_loss: undefined }, { ...yolo, recall: 2 }, { ...yolo, precision: null },
    { ...segmentation, dice: undefined }, { ...segmentation, foreground_fraction: -1 }, { ...segmentation, iou: 0.4 },
    { ...change, f1: undefined }, { ...change, iou: 1.1 }, { ...change, val_loss: '0' },
    { epoch: 1, loss: -1 }, { epoch: 1, loss: 1, r2: 1.01 }, { step: 0, name: '../loss', value: 2 },
    { step: 1, name: 'loss', value: 2, extra: 0 }]) {
    expect(() => metrics(JSON.stringify(row))).toThrow()
  }
  expect(() => metrics(lines([segmentation, { ...change, epoch: 2 }]))).toThrow()
})

it('accepts continuous errors with or without trainer size metadata', () => {
  expect(metrics(lines(regression))).toEqual(regression.map(({ batch_size: _batch, tile_size: _tile, ...point }) => point))
  for (const loss of ['l1', 'mse', 'huber']) {
    const row = { epoch: 1, loss: 10, [loss]: 10, rmse: 27, mae: 12 }
    expect(metrics(JSON.stringify(row))).toEqual([row])
  }
  for (const row of [{ ...regression[0], val_rmse: -1 }, { ...regression[0], batch_size: 0 }, { ...regression[0], mAP: 0.3 }]) {
    expect(() => metrics(JSON.stringify(row))).toThrow()
  }
  const first = regression[0]
  if (!first) throw new Error('Missing regression fixture')
  expect(() => metrics(lines([first, { epoch: 2, loss: 1, mAP: 0.3 }]))).toThrow()
})

function mountTraining(remote?: TrainingRemote) {
  const shell = document.createElement('main')
  shell.innerHTML = '<aside data-sidebar-right-open data-sidebar-right-session="training-session">' +
    '<section data-testid="gis-preview"><header></header></section></aside>'
  document.body.append(shell)
  const view = within(shell)
  let release: (() => void) | undefined
  act(() => { release = attachTraining(shell, remote) })
  return {
    shell, view,
    open() { fireEvent.click(view.getByText('Training monitor')) },
    fileInput() {
      const input = shell.querySelector('input[type="file"]')
      if (!input) throw new Error('Missing file input')
      return input
    },
    close() {
      act(() => { release?.() })
      shell.remove()
    },
  }
}

it('renders both curves only in an open GIS preview and releases the pane on hide', async () => {
  const panel = mountTraining()
  const { shell, view } = panel
  try {
    panel.open()
    const file = { name: 'metrics.jsonl', size: 68, text: async () => '{"epoch":1,"loss":1.25,"mAP":0.4}' }
    const input = panel.fileInput()
    fireEvent.change(input, { target: { files: [file] } })
    expect(await view.findByText('Epoch 1')).toBeTruthy()
    expect(view.getAllByRole('img')).toHaveLength(2)
    expect(view.getByText('1.250')).toBeTruthy()
    fireEvent.change(input, { target: { files: [] } })
    fireEvent.change(input, { target: { files: [{ ...file, text: async () => 'bad' }] } })
    expect(await view.findByRole('alert')).toBeTruthy()
    expect(view.getByText('0.400')).toBeTruthy()
    fireEvent.change(input, { target: { files: [{ ...file, text: async () => lines(regression) }] } })
    expect(await view.findByText('Epoch 2')).toBeTruthy()
    expect(view.getAllByRole('img').map(chart => chart.getAttribute('aria-label')))
      .toEqual(['Loss', 'Validation loss', 'Validation RMSE', 'Validation ubRMSE'])
    expect(view.getByText('238.461')).toBeTruthy()
    expect(view.queryByRole('alert')).toBeNull()
    for (const [row, label] of [[yolo, 'mAP50–95'], [segmentation, 'mIoU'], [change, 'IoU'],
      [{ epoch: 1, loss: 1, r2: -2 }, 'R²']] as const) {
      fireEvent.change(input, { target: { files: [{ ...file, text: async () => JSON.stringify(row) }] } })
      expect(await view.findByRole('img', { name: label })).toBeTruthy()
      if (row === yolo) expect(view.queryByRole('img', { name: 'mAP' })).toBeNull()
    }
    expect(shell.querySelector('.gis-r2 circle')?.getAttribute('cy')).toBe('74')
    await act(async () => { shell.hidden = true })
    expect(shell.querySelector('.gis-training')).toBeNull()
  } finally {
    panel.close()
  }
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const hostPath = '/private/host/experiment/metrics.jsonl'
const completed = { runId: 'completed-run', kind: 'gpu', model: 'yolo11', status: 'completed', startedAt: 1, finishedAt: 10 }
const active = { runId: 'active-run', kind: 'cpu', model: 'reviewed_cpu', status: 'active', startedAt: 2 }
const loss = (step: number, value = 1) => ({ step, name: 'loss', value })
const page = (cursor: string, rows: Record<string, unknown>[], more = false, reset = false) => ({ cursor, rows, more, reset })

interface WireRequest {
  rpcId: string
  method: string
  payload: { args: { sessionId: string; runId?: string; cursor?: string } }
}

function rpcFixture(reply: (request: WireRequest) => unknown) {
  const fetch = vi.fn(async (input: string, init: RequestInit) => {
    if (typeof init.body !== 'string') throw new Error('Missing request body')
    const request = JSON.parse(init.body) as WireRequest
    expect(input).toBe('api/' + request.method)
    expect(init.method).toBe('POST')
    const value = reply(request)
    return Response.json({ type: 'server-response', rpcId: request.rpcId, result: { ok: true, value } })
  })
  return createTrainingRemote(() => ({ fetch }))
}

it('discovers the active Session run, drains pages and replaces history after a reset', async () => {
  vi.useFakeTimers()
  const pages = [
    page('a:1', [loss(1)], true, true),
    page('a:2', [loss(2, 0.8)]),
    page('a:3', [loss(3, 0.5)]),
    page('b:1', [loss(8, -0.3), { step: 8, name: hostPath, value: 1 }], true, true),
    page('b:2', [loss(9, -0.4)]),
  ]
  const reads: WireRequest['payload']['args'][] = []
  const remote = rpcFixture(({ method, payload: { args } }) => {
    if (method === 'session/listTrainingRuns') {
      expect(args).toEqual({ sessionId: 'training-session' })
      return { metricsMiB: 12, runs: [completed, { ...active, metricsPath: hostPath }] }
    }
    expect(method).toBe('session/readTrainingMetrics')
    reads.push(args)
    return pages.shift()
  })
  const panel = mountTraining(remote)
  try {
    await act(async () => { panel.open() })
    const { shell, view } = panel
    expect(view.getByRole<HTMLSelectElement>('combobox', { name: 'Session run' }).selectedOptions[0]?.textContent)
      .toContain('reviewed_cpu')
    expect(view.getByRole<HTMLInputElement>('spinbutton', { name: 'Metrics capacity (MiB)' })).toMatchObject({
      value: '12', disabled: true,
    })
    expect(reads).toEqual([
      { sessionId: 'training-session', runId: active.runId },
      { sessionId: 'training-session', runId: active.runId, cursor: 'a:1' },
    ])
    expect(view.getByText('Step 2')).toBeTruthy()
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    expect(view.getByText('Step 3')).toBeTruthy()
    expect(shell.querySelector('polyline')?.getAttribute('points')?.split(' ')).toHaveLength(3)
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    expect(view.getByText('Step 9')).toBeTruthy()
    expect(view.getByText('-0.400')).toBeTruthy()
    expect(shell.querySelector('polyline')?.getAttribute('points')?.split(' ')).toHaveLength(2)
    expect(reads.slice(2).map(args => args.cursor)).toEqual(['a:2', 'a:3', 'b:1'])
    expect(shell.innerHTML).not.toContain(hostPath)
    expect(shell.innerHTML).not.toContain(active.runId)
  } finally {
    panel.close()
  }
})

it('defaults to the most recently completed run and uses the new preview owner after a Session switch', async () => {
  vi.useFakeTimers()
  const reads: WireRequest['payload']['args'][] = []
  const remote = rpcFixture(({ method, payload: { args } }) => {
    if (method === 'session/listTrainingRuns') {
      const runs = args.sessionId === 'training-session'
        ? [{ ...completed, runId: 'older', startedAt: 5, finishedAt: 9 }, completed] : [active]
      return { metricsMiB: 80, runs }
    }
    reads.push(args)
    return page('cursor', args.sessionId === 'training-session' ? [{ epoch: 7, loss: 1 }] : [loss(1)])
  })
  const panel = mountTraining(remote)
  try {
    const { shell, view } = panel
    await act(async () => { panel.open() })
    expect(view.getByText('Epoch 7')).toBeTruthy()
    expect(view.getByRole<HTMLInputElement>('spinbutton', { name: 'Metrics capacity (MiB)' }).value).toBe('64')
    await act(async () => { shell.querySelector('aside')?.setAttribute('data-sidebar-right-session', 'other-session') })
    expect(view.queryByText('Epoch 7')).toBeNull()
    await act(async () => { panel.open() })
    expect(view.getByText('Step 1')).toBeTruthy()
    expect(reads).toEqual([
      { sessionId: 'training-session', runId: completed.runId },
      { sessionId: 'other-session', runId: active.runId },
    ])
  } finally {
    panel.close()
  }
})

it.each([
  { rows: [{ epoch: 0, loss: 1 }, { epoch: 1, loss: 0.25 }], header: 'Epoch 1', label: 'Loss', value: '0.250' },
  { rows: [loss(0), { step: 2, name: 'score.test', value: -0.5 }], header: 'Step 2', label: 'score.test', value: '-0.500' },
])('renders CPU $header through both manual pickers', async ({ rows, header, label, value }) => {
  const text = lines(rows)
  const file = { name: 'metrics.jsonl', size: text.length, text: async () => text }
  vi.stubGlobal('showDirectoryPicker', async () => ({
    getFileHandle: async () => ({ getFile: async () => file }),
    getDirectoryHandle: async () => { throw new DOMException('No sample', 'NotFoundError') },
  }))
  const panel = mountTraining()
  try {
    panel.open()
    for (const mode of ['Snapshot', 'Live']) {
      if (mode === 'Snapshot') fireEvent.change(panel.fileInput(), { target: { files: [file] } })
      else fireEvent.click(panel.view.getByText('Open experiment'))
      expect(await panel.view.findByText(mode)).toBeTruthy()
      expect(await panel.view.findByText(header)).toBeTruthy()
      expect(panel.view.getByRole('img', { name: label })).toBeTruthy()
      expect(panel.view.getByText(value)).toBeTruthy()
    }
  } finally {
    panel.close()
  }
})

it('uses manual files and a read-only directory if Session runs are empty or unavailable', async () => {
  vi.useFakeTimers()
  const listTrainingRuns = vi.fn<TrainingRemote['listTrainingRuns']>()
    .mockResolvedValueOnce({ metricsMiB: 4, runs: [] })
    .mockRejectedValue(new Error(hostPath))
  const readTrainingMetrics = vi.fn<TrainingRemote['readTrainingMetrics']>()
  let epoch = 1
  const getFileHandle = vi.fn(async (name: string) => ({
    getFile: async () => ({ name, size: 50, text: async () => lines([{ epoch: epoch++, loss: 1, mAP: 0.3 }]) }),
  }))
  const showDirectoryPicker = vi.fn(async () => ({
    getFileHandle,
    getDirectoryHandle: async () => { throw new DOMException('No sample', 'NotFoundError') },
  }))
  vi.stubGlobal('showDirectoryPicker', showDirectoryPicker)
  const panel = mountTraining({ listTrainingRuns, readTrainingMetrics })
  try {
    const { view, shell } = panel
    await act(async () => { panel.open() })
    expect(view.getByText(/Select an experiment folder/)).toBeTruthy()
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    expect(view.getByRole('alert').textContent).toMatch(/Cannot refresh session metrics/)
    expect(shell.innerHTML).not.toContain(hostPath)
    const file = { name: 'metrics.jsonl', size: 50, text: async () => lines([yolo]) }
    await act(async () => { fireEvent.change(panel.fileInput(), { target: { files: [file] } }) })
    expect(view.getByText('Snapshot')).toBeTruthy()
    await act(async () => { fireEvent.click(view.getByText('Open experiment')) })
    expect(view.getByText('Live')).toBeTruthy()
    expect(showDirectoryPicker).toHaveBeenCalledExactlyOnceWith({ mode: 'read' })
    expect(view.getByText('Epoch 1')).toBeTruthy()
    await act(async () => { await vi.advanceTimersByTimeAsync(2000) })
    expect(view.getByText('Epoch 2')).toBeTruthy()
    expect(listTrainingRuns).toHaveBeenCalledTimes(2)
    expect(readTrainingMetrics).not.toHaveBeenCalled()
    expect(getFileHandle.mock.calls).toEqual([['metrics.jsonl'], ['metrics.jsonl']])
  } finally {
    panel.close()
  }
})

it.each([
  ['metricsMiB', 1, 64, 4],
  ['pointLimit', 100, 2000, 500],
  ['pollSeconds', 1, 30, 2],
] as const)('clamps %s and restores its default on invalid input', (setting, min, max, fallback) => {
  expect(trainingSetting(setting, -5)).toBe(min)
  expect(trainingSetting(setting, 9999)).toBe(max)
  expect(trainingSetting(setting, min + 1)).toBe(min + 1)
  for (const invalid of [undefined, '', '14', NaN, Infinity, 1.25]) expect(trainingSetting(setting, invalid)).toBe(fallback)
})

it('applies the chart point limit and keeps the first and last points', async () => {
  const panel = mountTraining()
  try {
    const { view, shell } = panel
    panel.open()
    const limit = view.getByRole('spinbutton', { name: 'Chart points' })
    const text = lines(Array.from({ length: 2100 }, (_, epoch) => ({ epoch, loss: epoch, mAP: 0.5 })))
    fireEvent.change(panel.fileInput(), { target: { files: [{ name: 'metrics.jsonl', size: text.length, text: async () => text }] } })
    expect(await view.findByText('Epoch 2099')).toBeTruthy()
    for (const [input, output] of [['500', 500], ['20', 100], ['9000', 2000]] as const) {
      fireEvent.change(limit, { target: { value: input } })
      fireEvent.blur(limit)
      const points = shell.querySelector('polyline')?.getAttribute('points')?.split(' ')
      expect(points).toHaveLength(output)
      expect(points?.[0]).toBe('4,74')
      expect(points?.at(-1)).toBe('316,6')
    }
  } finally {
    panel.close()
  }
})

it('applies the clamped polling interval to Session reads without restarting the history', async () => {
  vi.useFakeTimers()
  const listTrainingRuns = vi.fn<TrainingRemote['listTrainingRuns']>().mockImplementation(async () => ({
    runs: [{ ...active, kind: 'cpu', status: 'active' }], metricsMiB: 4,
  }))
  const readTrainingMetrics = vi.fn<TrainingRemote['readTrainingMetrics']>().mockResolvedValue(page('cursor', []))
  const panel = mountTraining({ listTrainingRuns, readTrainingMetrics })
  try {
    await act(async () => { panel.open() })
    const interval = panel.view.getByRole<HTMLInputElement>('spinbutton', { name: 'Refresh interval (s)' })
    await act(async () => {
      fireEvent.change(interval, { target: { value: '40' } })
      fireEvent.blur(interval)
    })
    expect(interval.value).toBe('30')
    const requests = readTrainingMetrics.mock.calls.length
    await act(async () => { await vi.advanceTimersByTimeAsync(29_999) })
    expect(readTrainingMetrics).toHaveBeenCalledTimes(requests)
    await act(async () => { await vi.advanceTimersByTimeAsync(1) })
    expect(readTrainingMetrics).toHaveBeenCalledTimes(requests + 1)
    expect(readTrainingMetrics.mock.calls.at(-1)?.[3]).toBe('cursor')
  } finally {
    panel.close()
  }
})

it('admits larger metrics with the 4 MiB default and keeps PNG and JSON caps independent', async () => {
  const MiB = 1024 * 1024
  const text = lines([yolo])
  const file = new File([text], 'metrics.jsonl')
  const history = Object.assign(file, { text: async () => text })
  Object.defineProperty(history, 'size', { value: 2 * MiB })
  await expect(snapshot([history])).resolves.toEqual({ points: [yolo] })
  await expect(snapshot([history], 1)).rejects.toThrow('Invalid metrics file')
  const image = new File([], 'sample.png')
  const labels = new File([], 'sample.json')
  Object.defineProperty(image, 'size', { value: 4 * MiB + 1 })
  await expect(snapshot([history, image, labels], 64)).rejects.toThrow('Invalid sample files')
  const header = new DataView(new ArrayBuffer(24))
  header.setUint32(0, 0x89504e47)
  header.setUint32(4, 0x0d0a1a0a)
  header.setUint32(16, 4097)
  header.setUint32(20, 4096)
  const largePng = new File([header.buffer], 'sample.png')
  vi.spyOn(largePng, 'slice').mockReturnValue(Object.assign(new Blob(), { arrayBuffer: async () => header.buffer }))
  await expect(snapshot([history, largePng, labels], 64)).rejects.toThrow('Invalid PNG')
  Object.defineProperty(labels, 'size', { value: 64 * 1024 + 1 })
  await expect(snapshot([history, largePng, labels], 64)).rejects.toThrow('Invalid sample files')
})

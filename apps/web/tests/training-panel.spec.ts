// @vitest-environment jsdom
import { act, fireEvent, within } from '@testing-library/react'
import { expect, it } from 'vitest'
import { metrics, readExperiment } from '../src/training-data.ts'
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
    { epoch: 1, loss: 1 }, { epoch: 1, loss: 1, r2: 1.01 }]) {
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
  expect(() => metrics(lines([regression[0]!, { epoch: 2, loss: 1, mAP: 0.3 }]))).toThrow()
})

it('renders both curves only in an open GIS preview and releases the pane on hide', async () => {
  const shell = document.createElement('main')
  shell.innerHTML = '<aside data-sidebar-right-open><section data-testid="gis-preview"><header></header></section></aside>'
  document.body.append(shell)
  const view = within(shell)
  let release!: () => void
  act(() => { release = attachTraining(shell) })
  try {
    fireEvent.click(view.getByText('Training monitor'))
    const file = { name: 'metrics.jsonl', size: 68, text: async () => '{"epoch":1,"loss":1.25,"mAP":0.4}' }
    const input = shell.querySelector('input')!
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
    act(() => { release() })
    shell.remove()
  }
})

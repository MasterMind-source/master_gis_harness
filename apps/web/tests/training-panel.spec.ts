// @vitest-environment jsdom
import { act, fireEvent, within } from '@testing-library/react'
import { expect, it } from 'vitest'
import { metrics } from '../src/training-data.ts'
import { attachTraining } from '../src/training-panel.tsx'

it.each(['{"epoch":1,"loss":1e999,"mAP":0}', '{"epoch":1,"loss":1,"mAP":2}',
  '{"epoch":1,"loss":1,"mAP":0,"note":"restart"}', '{"epoch":1,"loss":1,"mAP":0,"loss":2}'])(
  'rejects malformed training history %#', (line) => { expect(() => metrics(line)).toThrow() })

it('projects validated YOLO rows onto the training curves', () => {
  const point = { epoch: 1, loss: 1, mAP: 0.2 }
  const row = { ...point, mAP50: 0.5, mAP50_95: 0.2, box_loss: 0.2, cls_loss: 0.3, dfl_loss: 0.5,
    vram_mib: 512, timestamp: 1797627702000 }
  expect(metrics(JSON.stringify(row))).toEqual([point])
  for (const bad of [{ extra: 0 }, { mAP50_95: 1 }, { timestamp: -1 }, { box_loss: 'bad' }]) {
    expect(() => metrics(JSON.stringify({ ...row, ...bad }))).toThrow()
  }
})

const regression = [
  { epoch: 1, loss: 273.189, batch_size: 1, tile_size: 256, val_loss: 232.486, val_rmse: 238.474, val_ubrmse: 50.867 },
  { epoch: 2, loss: 273.172, batch_size: 1, tile_size: 256, val_loss: 232.472, val_rmse: 238.461, val_ubrmse: 50.867 },
]
const lines = (rows: object[]) => rows.map(row => JSON.stringify(row)).join('\n')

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
    await act(async () => { shell.hidden = true })
    expect(shell.querySelector('.gis-training')).toBeNull()
  } finally {
    act(() => { release() })
    shell.remove()
  }
})

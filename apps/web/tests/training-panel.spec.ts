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
    await act(async () => { shell.hidden = true })
    expect(shell.querySelector('.gis-training')).toBeNull()
  } finally {
    act(() => { release() })
    shell.remove()
  }
})

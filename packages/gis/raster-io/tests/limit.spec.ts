/** Cell counts cross the worker JSON boundary without carrying raster metadata. */
import { expect, it } from 'vitest'
import { ToolLimitError } from '@deepseek-ai/dsh-tools'
import { cellLimitError } from '../src/runner.ts'

const counts = { width: 1100, height: 1000, cellCount: 1100000, maxCells: 1000000 }

it('reports only measured cell counts for oversized rasters', () => {
  const error = cellLimitError({ ...counts, path: 'private', stderr: 'ABORT_BATCH' }, counts.maxCells)
  expect(error).toBeInstanceOf(ToolLimitError)
  expect(error).toMatchObject({ code: 'INPUT_SIZE' })
  expect(error).toHaveProperty('metrics', counts)
})

it.each([{ width: '1100' }, { height: -1 }, { cellCount: 1100001 }, { maxCells: 1 }, { width: NaN }])(
  'rejects inconsistent measurements %o', (invalid) => {
    expect(cellLimitError({ ...counts, ...invalid }, counts.maxCells)).toMatchObject({ code: 'CONTRACT' })
  },
)

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { csvTableRecords } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { exportWorkflowCsv, projectWorkflowCsvDraft } from '../src/workflow-csv.ts'
import { compileWorkflowBatch } from '../src/workflow-batch.ts'
import { reportWorkflowValidation, WorkflowCsvDraftError } from '../src/workflow-diagnostics.ts'

const columns = { region: 'string', year: 'integer', file: 'path' }
const draft = (csv = 'region,year,file\nNorth,2025,one.tif') => ({
  keyFields: ['region', 'year'],
  sources: { scenes: { columns, inputs: { image: 'file' }, csv } },
  outputs: { image: '{region}-{year}.tif' },
})

function refuses(work, code, verify = () => {}) {
  assert.throws(work, error => {
    assert.ok(error instanceof WorkflowCsvDraftError)
    assert.equal(error.report.code, code)
    verify(error.report)
    return true
  })
}

test('CSV draft projects approved headers and source declarations into a detached manifest', () => {
  const input = draft('\uFEFFfile,discarded,year, region \r\n"north,1.tif","extra\r\nline",02025,North')
  input.sources.scenes.discovery = 'private-marker'
  input.metadata = 'private-marker'
  const { manifest, locate } = projectWorkflowCsvDraft('files', input)
  assert.deepEqual(manifest, {
    keyFields: ['region', 'year'],
    sources: { scenes: { columns, inputs: { image: 'file' }, rows: [{ region: 'North', year: '02025', file: 'north,1.tif' }] } },
    outputs: { image: '{region}-{year}.tif' },
  })
  assert.deepEqual(locate('scenes', 1, 'file'), { file: 'scenes', row: 2, column: 1, field: 'file' })
  assert.notEqual(manifest.sources.scenes.columns, columns)
  const batch = compileWorkflowBatch({ nodeId: 'files', kind: 'input', params: { dataType: 'scene[]', batch: manifest } }, 5, new Map())
  assert.deepEqual(batch.samples[0].fields.scenes, { region: 'North', year: 2025, file: 'north,1.tif' })
  assert.deepEqual(batch.samples[0].inputs, { image: 'north,1.tif' })
})

test('digest claims on the CSV draft or source are rejected without echoing them', () => {
  const content = [{ path: 'one.tif', sha256: 'a'.repeat(64) }]
  const input = draft()
  for (const rejected of [{ ...input, content }, { ...input, content: undefined },
    { ...input, sources: { scenes: { ...input.sources.scenes, content } } }]) {
    refuses(() => projectWorkflowCsvDraft('files', rejected), 'UNTRUSTED_BATCH_CONTENT', report => {
      assert.doesNotMatch(JSON.stringify(report), /one\.tif|aaaaaa/u)
      assert.match(report.remediation, /measure the files before approval/u)
    })
  }
})

test('invalid CSV structure reports an original line and an actionable header or quoting check', () => {
  refuses(() => projectWorkflowCsvDraft('files', draft('region,year,private-header\nN,2025,private-cell')),
    'MISSING_BATCH_FIELD', report => {
      assert.deepEqual(report.location, { nodeId: 'files', file: 'scenes', row: 1, field: 'file' })
      assert.match(report.remediation, /Add the declared column/u)
      assert.doesNotMatch(JSON.stringify(report), /private/u)
    })
  refuses(() => projectWorkflowCsvDraft('files', draft('region,year,file\nN,2025,"private-cell')),
    'INVALID_BATCH_CSV', report => {
      assert.deepEqual(report.location, { nodeId: 'files', file: 'scenes', row: 2, field: 'csv' })
      assert.match(report.remediation, /quoted fields/u)
      assert.doesNotMatch(JSON.stringify(report), /private/u)
    })
})

test('Unicode, whitespace and typed numeric equivalents collide at the original CSV lines', () => {
  const { manifest, locate } = projectWorkflowCsvDraft('files',
    draft('region,year,file,ignored\n Café ,+02025,one.tif,"hidden\nline"\nCafe\u0301,2025,two.tif,hidden'))
  const node = { nodeId: 'files', kind: 'input', params: { dataType: 'scene[]', batch: manifest } }
  assert.throws(() => compileWorkflowBatch(node, 5, new Map()), error => {
    const report = reportWorkflowValidation(error, locate)
    assert.equal(report.code, 'DUPLICATE_BATCH_KEY')
    assert.deepEqual(report.location, { nodeId: 'files', file: 'scenes', row: 4, key: 'keyFields' })
    assert.deepEqual(report.conflict, { nodeId: 'files', file: 'scenes', row: 2, key: 'keyFields' })
    assert.doesNotMatch(JSON.stringify(report), /Café|2025|one\.tif|two\.tif/u)
    return true
  })
})

test('auto-pairing rejects every unfinished scan and checks only approved bound paths', () => {
  const entries = [{ path: 'one.tif', type: 'file' }]
  for (const state of [{ nextCursor: null, truncated: true }, { nextCursor: 'private-cursor', truncated: false },
    { nextOffset: 2, truncated: false }, { nextCursor: null, nextOffset: 2, truncated: false },
    { nextCursor: 'private-cursor', nextOffset: null, truncated: false }, { truncated: false }, { nextCursor: null }]) {
    refuses(() => projectWorkflowCsvDraft('files', draft(), { entries, ...state }), 'INCOMPLETE_WORKSPACE_SCAN', report => {
      assert.match(report.remediation, /remaining pages.*narrow the folder.*explicitly/u)
      assert.doesNotMatch(JSON.stringify(report), /private-cursor/u)
    })
  }
  assert.doesNotThrow(() => projectWorkflowCsvDraft('files',
    draft('region,year,file,ignored\nNorth,2025,one.tif,absent.tif'), { entries, nextCursor: null, truncated: false }))
  assert.doesNotThrow(() => projectWorkflowCsvDraft('files',
    draft('region,year,file\nNorth,2025,grid.zarr'), {
      entries: [{ path: 'grid.zarr', type: 'directory' }], nextOffset: null, truncated: false,
    }))
  refuses(() => projectWorkflowCsvDraft('files', draft(), { entries: [], nextOffset: null, truncated: false }),
    'MISSING_WORKSPACE_FILE', report => {
      assert.deepEqual(report.location, { nodeId: 'files', file: 'scenes', row: 2, column: 3, field: 'file' })
      assert.doesNotMatch(JSON.stringify(report), /one\.tif/u)
      assert.match(report.remediation, /workspace-relative path/u)
    })
})

test('CSV export neutralizes formulas, Unicode whitespace prefixes and control characters in every cell', () => {
  const dangerous = ['=x', '+x', '-x', '@x', '  =x', '\t+x', '\r-x', '\n@x', '\u2003=x', '\u0085+x',
    '\u202f-x', '\uFEFF=x', '\u001b@x', ' \u0000=x', '\u007fplain', '\tplain', 'prefix\u0001text', -2]
  const ordinary = ['label', ' A-2 ', 'a"b,c', 'a=x', 2025]
  const rows = [dangerous, dangerous]
  assert.deepEqual([...csvTableRecords(exportWorkflowCsv(rows))].map(record => record.cells),
    rows.map(row => row.map(value => "'" + value)))
  assert.deepEqual([...csvTableRecords(exportWorkflowCsv([ordinary]))][0].cells, ordinary.map(String))
})

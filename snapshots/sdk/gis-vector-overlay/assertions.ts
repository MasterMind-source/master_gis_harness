/** Exact Session receipts and D0 outputs; comparison copies stabilize only SQLite counters and dates. */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { expect } from 'vitest'
import type { WorkspaceSnapshotEntry } from '@deepseek-ai/dsh-session-snapshot'

const stamp = '2000-01-01T00:00:00.000Z'
const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')
interface Receipt {
  inputs: { path: string; sha256: string }[]
  output: { path: string; sha256: string; count: number }
  execution: { started: string; completed: string }
}
interface Row {
  type: string
  id?: string
  data?: {
    name?: string
    callId?: string
    message?: { isError?: boolean; content: { type: string; text?: string }[] }
    header?: { tools: { name: string }[] }
  }
}
/**
 * Validate untouched output files, then stabilize comparison copies without changing real Session files.
 * @param logs - Harvested Session logs after SDK shutdown.
 * @param entries - Complete workspace after SDK shutdown.
 * @param cwd - Private SDK workspace.
 * @returns Complete workspace with only output metadata dates and SQLite change counters stabilized.
 */
export async function assertOverlaySession(logs: { content: string }[], entries: WorkspaceSnapshotEntry[], cwd: string): Promise<WorkspaceSnapshotEntry[]> {
  expect(logs).toHaveLength(1)
  const log = logs[0]!
  const rows = log.content.trimEnd().split('\n').map(line => JSON.parse(line) as Row)
  const calls = rows.filter(row => row.type === 'tool/call')
  expect(calls.map(row => row.data?.name)).toEqual(['vector.overlay.intersection', 'vector.overlay.union'])
  const header = rows.find(row => row.type === 'request/header')?.data?.header
  const names = header?.tools.map(tool => tool.name).filter(name => name.startsWith('vector.'))
  expect(names?.sort()).toEqual(['difference', 'erase', 'intersection', 'union'].map(op => 'vector.overlay.' + op))
  const results = rows.filter(row => row.type === 'tool/result')
  expect(results).toHaveLength(2)
  const stableBytes = new Map<string, Buffer>()
  for (const [index, result] of results.entries()) {
    const message = result.data?.message
    expect(message?.isError).toBe(false)
    expect(message?.content).toHaveLength(1)
    const block = message!.content[0]!
    expect(block.type).toBe('text')
    const receipt = JSON.parse(block.text!) as Receipt
    const operation = index === 0 ? 'intersection' : 'union'
    expect(receipt).toMatchObject({ success: true, operation, tool: 'vector.overlay.' + operation,
      callId: calls[index]?.data?.callId, sessionId: rows[0]?.id,
      output: { path: operation + '.gpkg', count: index === 0 ? 1 : 3 },
      execution: { state: 'completed', exitCode: 0, childExitConfirmed: true }, cleanupWarnings: [],
      scientificStatus: 'UNVERIFIED', businessStatus: 'UNVERIFIED',
      qc: { readbackPassed: true, attributesPreserved: true, geometryValid: true, operationCheck: true, inputHashesUnchanged: true },
    })
    expect(receipt.inputs.map(input => input.path)).toEqual(['a.gpkg', 'b.gpkg'])
    for (const input of receipt.inputs) expect(input.sha256).toBe(sha(await readFile(join(cwd, input.path))))
    const outputPath = join(cwd, receipt.output.path)
    const bytes = await readFile(outputPath)
    expect(receipt.output.sha256).toBe(sha(bytes))
    const started = Date.parse(receipt.execution.started), completed = Date.parse(receipt.execution.completed)
    expect(Number.isFinite(started) && completed >= started).toBe(true)
    const database = new DatabaseSync(outputPath, { readOnly: true })
    let date: string
    try {
      expect(database.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }])
      date = String(database.prepare('SELECT last_change FROM gpkg_contents WHERE table_name=?').get('overlay')?.last_change)
    }
    finally { database.close() }
    expect(date).toHaveLength(stamp.length)
    expect(Number.isFinite(Date.parse(date))).toBe(true)
    const original = Buffer.from(date), offset = bytes.indexOf(original)
    expect(offset).toBeGreaterThanOrEqual(0)
    expect(bytes.indexOf(original, offset + original.length)).toBe(-1)
    const stable = Buffer.from(bytes)
    stable.set(Buffer.from(stamp), offset)
    // GDAL may flush gpkg_contents in an extra transaction when its clock advances.
    // SQLite stores this nonsemantic transaction count at offsets 24 and 92.
    expect(bytes.subarray(0, 16).toString()).toBe('SQLite format 3\0')
    expect(bytes.readUInt32BE(24)).toBe(bytes.readUInt32BE(92))
    expect(bytes.readUInt32BE(24)).toBeGreaterThan(0)
    stable.writeUInt32BE(1, 24)
    stable.writeUInt32BE(1, 92)
    stableBytes.set(receipt.output.path, stable)
    receipt.output.sha256 = sha(stable)
    receipt.execution.started = stamp
    receipt.execution.completed = stamp
    block.text = JSON.stringify(receipt)
  }
  const oracle = fileURLToPath(new URL('../../../packages/gis/vector-overlay/tests/session-oracle.py', import.meta.url))
  expect(JSON.parse(execFileSync('/usr/bin/python3', ['-I', '-B', oracle, 'verify', cwd], {
    encoding: 'utf8', timeout: 30_000, maxBuffer: 65536,
  }))).toEqual({ intersection: { count: 1, areas: [4], attributesAndLineage: true }, union: { count: 3, areas: [4, 12, 6], attributesAndLineage: true } })
  log.content = rows.map(row => JSON.stringify(row)).join('\n') + '\n'
  return entries.map(entry => {
    const bytes = stableBytes.get(entry.path)
    return bytes === undefined ? entry : { path: entry.path, kind: 'binary', base64: bytes.toString('base64') }
  })
}

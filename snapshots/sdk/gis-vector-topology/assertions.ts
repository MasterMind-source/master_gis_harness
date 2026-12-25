/** Validate native topology Session receipts before stabilizing only receipt wall clocks. */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect } from 'vitest'
import type { WorkspaceSnapshotEntry } from '@deepseek-ai/dsh-session-snapshot'

interface Receipt {
  sources: { input: Source; domain: Source | null }
  timing: { started: string; completed: string }
  callId: string
  sessionId: string
  engine: { helperSha256: string }
}
interface Source { path: string; beforeSha256: string; afterSha256: string }
interface Row {
  type: string
  id?: string
  data?: {
    name?: string
    callId?: string
    message?: { toolCallId?: string; isError?: boolean; content: { type: string; text?: string }[] }
    header?: { tools: { name: string }[] }
  }
}
const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex')
/**
 * Assert real identities, immutable pinned inputs and known arithmetic through the shipped SDK profile.
 * @param logs - Persisted native Sessions harvested after runtime shutdown.
 * @param entries - Complete final workspace after SDK shutdown.
 * @param cwd - Private SDK workspace containing pinned input files.
 * @returns Completion after checking all receipts and stabilizing their wall clocks in comparison copies.
 */
export async function assertTopologySession(logs: { content: string }[], entries: WorkspaceSnapshotEntry[], cwd: string): Promise<void> {
  expect(logs).toHaveLength(1)
  const log = logs[0]!
  const rows = log.content.trimEnd().split('\n').map(line => JSON.parse(line) as Row)
  const calls = rows.filter(row => row.type === 'tool/call')
  expect(calls.map(row => row.data?.name)).toEqual(Array<string>(4).fill('vector.topology.validate'))
  expect(calls.map(row => row.data?.callId)).toEqual(['topology-positive', 'topology-no-domain', 'topology-coverage', 'topology-capped'])
  const names = rows.find(row => row.type === 'request/header')?.data?.header?.tools.map(tool => tool.name).filter(name => name.startsWith('vector.'))
  expect(names).toEqual(['vector.topology.validate'])
  const results = rows.filter(row => row.type === 'tool/result')
  expect(results).toHaveLength(4)
  const helper = await readFile(fileURLToPath(new URL('../../../packages/gis/vector-topology/src/backend.py', import.meta.url)))
  for (const [index, result] of results.entries()) {
    const message = result.data?.message
    expect(message?.toolCallId).toBe(calls[index]?.data?.callId)
    expect(message?.isError).toBe(index === 1)
    expect(message?.content).toHaveLength(1)
    const block = message!.content[0]!
    expect(block.type).toBe('text')
    if (index === 1) {
      expect(block.text).toBe('Error: [DOMAIN_REQUIRED] Coverage rules require an explicit valid projected polygon domain')
      continue
    }
    const receipt = JSON.parse(block.text!) as Receipt
    expect(receipt).toMatchObject({ success: true, tool: 'vector.topology.validate', ruleSetVersion: 'topology-v1',
      plugin: 'gis-vector-topology', pluginVersion: '0.2.2-rc.1', variant: 'qgis', callId: calls[index]?.data?.callId,
      sessionId: rows[0]?.id, origins: { taskId: 'snapshot-task', runId: 'snapshot-run' }, inputUnchanged: true,
      engine: { qgis: '3.44.12-Solothurn', gdal: '3.11.5', geos: '3.14.1', helperSha256: sha(helper) },
      execution: { featureScanComplete: true, scanComplete: index !== 3 },
      policy: { dimension: 'XY only', tolerance: 0, snapping: false, reprojection: false },
      qc: { fullReadCountMatches: true, science: 'known-answer fixture evidence only; dataset applicability unverified' },
      limitations: ['No repair or output layer', 'No scientific certification', 'No independent runtime engine comparison; OGR QC shares GEOS', 'Null/empty locations unavailable; missing XY is never invented'],
    })
    expect(receipt.sessionId).toBeTruthy()
    for (const source of [receipt.sources.input, receipt.sources.domain]) {
      if (source === null) continue
      const bytes = await readFile(join(cwd, source.path))
      expect(source.beforeSha256).toBe(sha(bytes))
      expect(source.afterSha256).toBe(source.beforeSha256)
    }
    if (index === 0) expect(receipt).toMatchObject({ validationStatus: 'passed', domain: null,
      rules: { geometry_validity: { state: 'complete', applicableFeatures: 1 } }, issues: [],
      execution: { checkedFeatures: 1, domainFeatures: 0, checkedPairs: 0, checkedVertices: 5, pairScanStatus: 'not_requested' },
      summary: { issueTotal: 0, returned: 0, truncated: false, invalidFeatures: 0, byRule: { geometry_validity: 0 } },
    })
    if (index === 2) expect(receipt).toMatchObject({ validationStatus: 'failed',
      rules: { must_not_overlap: { state: 'complete', applicableFeatures: 2 }, must_not_have_gaps: { state: 'complete', applicableFeatures: 2 } },
      execution: { checkedFeatures: 2, domainFeatures: 1, checkedPairs: 1, checkedVertices: 15, pairScanStatus: 'complete' },
      issues: [{ ruleId: 'must_not_overlap', ruleSetVersion: 'topology-v1', featureFids: ['21', '22'], area: 3, areaUnit: 'metre^2' },
        { ruleId: 'must_not_have_gaps', ruleSetVersion: 'topology-v1', featureFids: [], area: 29, areaUnit: 'metre^2' }],
      summary: { issueTotal: 2, returned: 2, truncated: false, invalidFeatures: 0, byRule: { must_not_overlap: 1, must_not_have_gaps: 1 } },
    })
    if (index === 3) expect(receipt).toMatchObject({ validationStatus: 'incomplete',
      rules: { geometry_validity: { state: 'complete', applicableFeatures: 1 }, self_intersection: { state: 'complete', applicableFeatures: 1, notApplicableFeatures: 0, unassessedFeatures: 0 } },
      execution: { checkedFeatures: 1, domainFeatures: 0, checkedPairs: 0, checkedVertices: 5 },
      issues: [{ ruleId: 'geometry_validity', ruleSetVersion: 'topology-v1', featureFids: ['11'], location: { type: 'Point', coordinates: [1, 1] } }],
      summary: { issueTotal: 2, returned: 1, truncated: true, invalidFeatures: 1, byRule: { geometry_validity: 1, self_intersection: 1 } },
    })
    const started = Date.parse(receipt.timing.started), completed = Date.parse(receipt.timing.completed)
    expect(Number.isFinite(started) && completed >= started).toBe(true)
    receipt.timing.started = receipt.timing.completed = '2000-01-01T00:00:00.000Z'
    block.text = JSON.stringify(receipt)
  }
  expect(entries.map(entry => entry.path).sort()).toEqual(['bowtie.gpkg', 'coverage.gpkg', 'domain.gpkg', 'valid.gpkg'])
  const oracle = fileURLToPath(new URL('../../../packages/gis/vector-topology/tests/session-fixture.py', import.meta.url))
  const facts = JSON.parse(execFileSync('/usr/bin/python3', ['-I', '-B', oracle, 'verify', cwd], { encoding: 'utf8', timeout: 30_000 })) as { overlapArea: number; gapArea: number }
  expect(facts).toMatchObject({ overlapArea: 3, gapArea: 29 })
  log.content = rows.map(row => JSON.stringify(row)).join('\n') + '\n'
}

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { artifacts, bundle, matchesReadback, resourceBudget, typedMember, workflowContract } from '../src/bundle.ts'

const sha = data => createHash('sha256').update(data).digest('hex')
const data = ['fixture vector', 'fixture map', 'second map']
const entries = data.map((text, index) => {
  const kind = index ? 'png' : 'gpkg'
  const { mediaType } = artifacts[kind]
  return {
    ...typedMember(kind, index, 'EPSG:4326', mediaType), mediaType, path: `sub/file-${index}.${kind}`,
    sizeBytes: Buffer.byteLength(text), sha256: sha(text),
    source: { sessionId: 'session', callId: 'call-' + index, version: '1', schema: 1,
      tool: index ? 'map.produce' : 'vector.buffer', producerQc: { status: 'PASSED', readbackPassed: true } },
  }
})

function run(plan) {
  const input = JSON.stringify({
    ...plan, entries: plan.expected.slice(0, data.length), data, used: 0, limit: 65536,
  })
  return JSON.parse(execFileSync('python3', ['-I', '-B', '-c', `
import json, runpy, sys, tempfile
from pathlib import Path
worker = runpy.run_path('src/zip-worker.py')
job = json.load(sys.stdin)
with tempfile.TemporaryDirectory() as temp:
    root = Path(temp)
    for index, text in enumerate(job.pop('data')):
        (root / f'member-{index}').write_text(text)
    archive = root / 'archive.zip'
    built = worker['build'](job, lambda: None, root, archive)
    checked = worker['readback'](job, lambda: None, archive)
    print(json.dumps(dict(built=built, checked=checked)))
`], { input, cwd: new URL('../', import.meta.url), encoding: 'utf8' }))
}

test('typed delivery reopens each member and binds the report, CRS and manifest to exact producer bytes', () => {
  const plan = bundle(entries, 'typed')
  const { built, checked } = run(plan)
  const archive = { sha256: built.sha256, bytes: built.size }
  assert(matchesReadback(checked, plan, archive))
  assert.equal(run(bundle(entries, 'typed')).checked.sha256, archive.sha256)
  assert.equal(plan.manifestEntry.sha256, sha(plan.manifest))
  assert.equal(plan.artifacts.at(-1).sha256, sha(plan.report))
  assert.deepEqual(plan.artifacts.map(e => e.role), ['spatial-data', 'map-image', 'map-image', 'generated-report'])
  for (const [i, entry] of entries.entries()) {
    assert.equal(plan.artifacts[i].source.sha256, entry.sha256)
    assert.equal(plan.artifacts[i].crs, entry.crs)
    assert.equal(plan.artifacts[i].source.recordedPath, entry.path)
  }
  for (const [index] of checked.members.entries()) {
    for (const patch of [{ sha256: '0'.repeat(64) }, { sizeBytes: 0 }, { packagePath: '../x' }]) {
      const bad = structuredClone(checked)
      Object.assign(bad.members[index], patch)
      assert(!matchesReadback(bad, plan, archive))
    }
  }
  assert(!matchesReadback(checked, plan, { ...archive, bytes: built.size + 1 }))
  assert.equal(workflowContract.sideEffects, 'workspace_write')
  assert.equal(resourceBudget.cpuThreads, 1)
})

test('source metadata has to declare a supported CRS and matching media type', () => {
  for (const crs of [null, undefined, 'UNKNOWN', 'EPSG:0', 'EPSG:4326\n', 'PROJCS[' + 'a'.repeat(4096) + ']'])
    assert.equal(typedMember('gpkg', 0, crs, undefined), undefined)
  assert.equal(typedMember('png', 0, 'EPSG:4326', 'application/json'), undefined)
  assert.equal(typedMember('gpkg', 0, 'EPSG:4326', undefined).packagePath, 'data/layer-0.gpkg')
})

test('legacy single and mixed manifests retain version, identifiers and member names', () => {
  const sources = entries.slice(0, 2).map((entry, i) => ({
    ...entry, ...artifacts[i ? 'png' : 'gpkg'], role: 'recorded-artifact',
  }))
  const single = bundle(sources.slice(0, 1), 'legacy')
  assert.equal(single.version, 'single-v1')
  assert(JSON.parse(single.manifest).deliveryId)
  assert.equal(single.manifestEntry.packagePath, 'manifest.json')
  const mixed = bundle(sources, 'mixed')
  assert.equal(mixed.version, 'bundle-mixed-v1')
  assert.deepEqual(mixed.expected.map(e => e.packagePath),
    ['data/source.gpkg', 'map/map.png', 'report.json', 'MANIFEST_SHA256.json'])
})

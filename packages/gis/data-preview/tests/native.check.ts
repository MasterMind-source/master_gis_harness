/** Packaged renderer output, deadlines, output caps and cancellation. */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { previewRunner } from '../src/runner.ts'

const root = await mkdtemp(join(tmpdir(), 'preview-native-'))
try {
  const file = join(root, 'points.geojson')
  await writeFile(file, JSON.stringify({ type: 'FeatureCollection', features: [
    { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [0, 0] } },
  ] }))
  const args = ['dataset', file, 'GeoJSON', JSON.stringify({ kind: 'metadata' })]
  const runner = previewRunner()
  const options = { signal: new AbortController().signal, timeoutMs: 5000 }
  assert.equal((JSON.parse(await runner.run(args, options)) as { kind: string }).kind, 'metadata')
  await assert.rejects(runner.run(args, { ...options, timeoutMs: 1 }), { code: 'TIMEOUT' })
  const controller = new AbortController()
  const pending = runner.run(args, { ...options, signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, { code: 'CANCELLED' })
  await assert.rejects(runner.run(args, { ...options, maxBytes: 4 }), { code: 'RENDER_FAILED' })
  console.log('Packaged preview, timeout, cancellation and stdout cap passed')
} finally { await rm(root, { recursive: true, force: true }) }

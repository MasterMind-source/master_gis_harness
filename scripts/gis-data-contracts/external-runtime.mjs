import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import * as Colmap from '../../packages/gis/ext-colmap/lib/index.js'
import * as OpenDroneMap from '../../packages/gis/ext-opendronemap/lib/index.js'
import * as Rtklib from '../../packages/gis/ext-rtklib/lib/index.js'
import { nativeHost } from './native-host.mjs'

const evidenceRoot = resolve(process.env.GIS_HANDOFF_EVIDENCE_DIR)
const images = [1, 2, 3].map(id => ({ path: 'assets/photo-' + id + '.jpg', sha256: String(id).repeat(64) }))
const dataset = { id: 'control', source: 'Synthetic deployment control', license: 'CC0-1.0', images }

for (const { plugin, executable, tool, config } of [
  {
    plugin: Colmap, executable: 'colmap', tool: 'ext.colmap.match_database',
    config: runtimeRoot => ({ runtimeRoot, datasets: [{ ...dataset,
      camera: { width: 640, height: 480, fx: 800, fy: 800, cx: 320, cy: 240 },
    }] }),
  },
  {
    plugin: OpenDroneMap, executable: 'odm', tool: 'ext.opendronemap.inspect_dataset',
    config: runtimeRoot => ({ runtimeRoot, datasets: [dataset], timeoutMs: 5000 }),
  },
  {
    plugin: Rtklib, executable: 'rnx2rtkp', tool: 'ext.rtklib.submit',
    config: runtimeRoot => ({ backendPath: join(runtimeRoot, 'rnx2rtkp'),
      datasets: [{ id: 'control', station: 'AB02', source: 'Synthetic deployment control',
        sourceVersion: '1', terms: 'CC0-1.0',
        observation: { path: 'assets/ab020270.21o', sha256: '1'.repeat(64) },
        navigation: { path: 'assets/ab020270.21n', sha256: '2'.repeat(64) },
      }],
    }),
  },
]) {
  test(tool + ' refuses registration with an unprovisioned local runtime', async t => {
    const lookup = spawnSync('/usr/bin/which', [executable], { encoding: 'utf8' })
    assert.equal(lookup.error, undefined)
    assert.equal(lookup.status, 1, lookup.stdout)
    const root = await mkdtemp(join(evidenceRoot, 'external-'))
    const workspaceRoot = join(root, 'workspace')
    const runtimeRoot = join(root, 'runtime')
    await mkdir(join(workspaceRoot, 'runs'), { recursive: true })
    await mkdir(runtimeRoot)
    // Call the real plugin initializer with the same services as Cordis gives
    // it, so the preflight error remains observable before tool registration.
    const ctx = await nativeHost(t, workspaceRoot)
    await assert.rejects(plugin.apply(ctx, { workspaceRoot, ...config(runtimeRoot) }), /BACKEND_UNAVAILABLE/)
    assert.equal(ctx.tools.schemas().some(schema => schema.name === tool), false)
    assert.deepEqual(await readdir(join(workspaceRoot, 'runs')), [])
    console.log(tool, 'EXTERNAL_BINARY_ABSENT / REJECTION_BOUNDARY_PASS')
  })
}

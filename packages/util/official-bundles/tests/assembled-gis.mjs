/** Keyless GIS profile composition with the real profile loader and compaction backend. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runProfile } from '../../../../apps/cli/lib/profile-boot.js'
import { loadLayeredEnv } from '../../../boot/app-boot/lib/index.js'

const root = await mkdtemp(join(tmpdir(), 'official-gis-compaction-'))
const modelPolicies = [{ provider: 'deepseek', model: 'deepseek-chat',
  headroomTokens: 0, maxTokens: 512, thresholdRatio: 0.8, retainTokens: 32 }]
const compiler = fileURLToPath(new URL('../../../gis/bundle-manifest/compile.mjs', import.meta.url))

try {
  const settings = join(root, 'config.json')
  const patch = join(root, 'compaction.yml')
  const launcher = process.argv[2] === 'launcher'
  if (launcher) {
    await writeFile(settings, JSON.stringify({ 'compaction-basic': { modelPolicies } }))
    await writeFile(patch, execFileSync(process.execPath, [compiler, '--patch'], {
      env: { ...process.env, GIS_PACK_CONFIG: settings },
    }))
  }
  for (const profile of ['gis-core', 'web']) {
    process.env.DSH_HOME = join(root, profile)
    process.env.GIS_WORKSPACE_ROOT = root
    process.env.GIS_RESOURCE_BROKER_DB = join(root, profile + '-broker.sqlite')
    const { ctx } = await runProfile({ environment: loadLayeredEnv('dsh', root), profile, patchFiles: launcher ? [patch] : [],
      args: ['--host', '127.0.0.1', '--port', '0', '--no-open'] })
    try {
      const entries = new Map([...ctx.loader.entries()].map(row => [row.options.id, row]))
      assert.ok(entries.get('compaction-basic')?.fiber?.uid != null)
      assert.ok(entries.get('command-compact')?.fiber?.uid != null)
      assert.equal(entries.get('tool-result-pruner')?.disabled, true)
      assert.equal(ctx.get('toolResultPruner'), undefined)
      assert.equal(ctx.get('compaction')?.config.auto, true)
      if (launcher) assert.deepEqual(ctx.get('compaction')?.config.modelPolicies, modelPolicies)
    } finally {
      await ctx.fiber.dispose()
    }
  }
} finally {
  await rm(root, { recursive: true, force: true })
}

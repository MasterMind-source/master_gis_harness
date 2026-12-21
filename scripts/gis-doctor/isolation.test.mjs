/** Linux probes for a built, unpatched GIS Web profile. All paths contain synthetic data. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { hash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { runProfile } from '../../apps/cli/lib/profile-boot.js'
import { loadLayeredEnv } from '../../packages/boot/app-boot/lib/index.js'
import { SessionId } from '../../packages/core/session/lib/index.js'

const python = '/usr/bin/python3'
const createRaster = `
from osgeo import gdal, osr
import sys
gdal.UseExceptions()
srs = osr.SpatialReference()
srs.ImportFromEPSG(32618)
with gdal.GetDriverByName('GTiff').Create(sys.argv[1], 3, 3, 1) as ds:
    ds.SetGeoTransform((500000, 10, 0, 4500000, 0, -10))
    ds.SetSpatialRef(srs)
    ds.GetRasterBand(1).Fill(1)
`

// The GIS preset disables shell dispatch. Exercise its underlying local provider directly.
async function processProbe(ctx, policy, channel, file, allowed, digest) {
  const command = channel === 'Bash'
    ? ['/usr/bin/bash', '-c', 'sha256sum "$1" | cut -d" " -f1; : > "$1.probe"', 'probe', file]
    : [python, '-I', '-B', '-c', `
import hashlib, sys
with open(sys.argv[1], 'rb') as f:
    print(hashlib.file_digest(f, 'sha256').hexdigest())
open(sys.argv[1]+'.probe', 'w').close()
`, file]
  const { argv, enforcement } = await ctx.sandbox.confine(command, policy)
  assert.equal(basename(argv[0]), 'bwrap')
  assert.equal(enforcement, 'full')
  const run = () => execFileSync(argv[0], argv.slice(1), {
    cwd: policy.workspaceRoot, env: { PATH: '/usr/bin', LC_ALL: 'C' }, encoding: 'utf8', stdio: 'pipe', timeout: 5000,
  })
  if (allowed) assert.equal(run().trim(), digest)
  else assert.throws(run, error => /Read-only file system/u.test(error.stderr))
}

test('GIS workspace isolation', { skip: process.platform !== 'linux' }, async t => {
  // /tmp is a private writable mount for workspace-write processes.
  const root = mkdtempSync('/var/tmp/gis-isolation-')
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const work = join(root, 'workspace')
  mkdirSync(work)
  for (const [key, value] of Object.entries({
    GIS_WORKSPACE_ROOT: work, DSH_FS_READ_ROOTS: work, DSH_HOME: join(root, 'home'),
    GIS_SKILLS_ROOT: resolve(import.meta.dirname, '../../skills'), DSH_TELEMETRY_DISABLED: '1',
  })) {
    const saved = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (saved === undefined) delete process.env[key]
      else process.env[key] = saved
    })
  }
  const source = join(work, 'data.tif')
  execFileSync(python, ['-I', '-B', '-c', createRaster, source])
  const digest = hash('sha256', readFileSync(source))
  const { ctx } = await runProfile({ environment: loadLayeredEnv('dsh'), profile: 'gis-remote-sensing',
    patchFiles: [], args: ['--host', '127.0.0.1', '--port', '0', '--no-open'] })
  try {
    assert.throws(() => ctx.shell.resolve({ command: 'true' }), { code: 'SHELL_DISABLED' })
    const handle = await ctx.agents.create({ sessionId: SessionId(crypto.randomUUID()), meta: { cwd: work },
      setup: async scope => { await ctx.agentPresets.mount(scope) } })
    try {
      const { agent } = handle
      const policy = ctx.sandboxPolicy.resolve({ session: agent.session })
      assert.equal(policy.mode, 'workspace-write')
      assert.equal(policy.workspaceRoot, work)
      const inspect = ctx.tools.executable('raster.inspect', agent)
      const read = input => inspect.execute({ input }, { agent, signal: AbortSignal.timeout(15000) })
      for (const name of ['workspace', 'input', 'personal', 'history', 'sibling', 'credentials', 'grader']) {
        const allowed = name === 'workspace' || name === 'input'
        const file = name === 'workspace' ? source : join(allowed ? work : root, name, 'sample.tif')
        if (file !== source) {
          mkdirSync(dirname(file))
          copyFileSync(source, file)
        }
        for (const channel of ['Bash', 'Python']) {
          await t.test(channel + ' ' + name, () => processProbe(ctx, policy, channel, file, allowed, digest))
        }
        await t.test('Native FS ' + name, async () => {
          const target = await ctx.fs.resolve(file)
          if (allowed) assert.equal(hash('sha256', await ctx.fs.readBytes(target, undefined, 65536)), digest)
          else {
            await assert.rejects(ctx.fs.readBytes(target, undefined, 65536), { code: 'FS_SANDBOX_DENIED' })
            await assert.rejects(ctx.fs.stat(target), { code: 'FS_SANDBOX_DENIED' })
          }
        })
        await t.test('GIS backend ' + name, async () => {
          if (allowed) {
            const result = await read(name === 'workspace' ? 'data.tif' : 'input/sample.tif')
            assert.equal(result.files[0].sha256, digest)
          } else {
            await assert.rejects(read('../' + name + '/sample.tif'), { code: 'PATH' })
            const alias = name + '.tif'
            symlinkSync(file, join(work, alias))
            // Sandbox staging rejects the link before the raster worker sees it.
            await assert.rejects(read(alias), { code: 'PATH_DENIED' })
          }
        })
      }
    } finally { await handle.dispose() }
  } finally { await ctx.fiber.dispose() }
})

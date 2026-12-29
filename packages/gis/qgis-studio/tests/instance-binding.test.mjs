import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { compileProfiles, launcherPatch } from '../../bundle-manifest/compile.mjs'
import { compilePacks, compose } from '../../bundle-manifest/packs.mjs'
import source from '../../bundle-manifest/profiles.json' with { type: 'json' }
import { Config, QgisStudio } from '../src/index.ts'
import { handoverTool } from '../src/tool.ts'

const packs = compilePacks(source.deferredRemote)
const pro = 'gis-pack-cartography-pro'
const coreRows = compileProfiles()['gis-core'].patch.flatMap(row => row.insert ?? [row])
const studioConfig = rows => rows.find(row => row.id === 'qgis-core-hosts').config
  .find(row => row.id === 'gis-qgis-studio').config
const evaluate = ({ expression }, env) => Function('process', 'return ' + expression)({ env })

test('both QGIS assemblies use the active workspace and its sibling asset registry', async (t) => {
  const temp = await mkdtemp(join(await realpath(tmpdir()), 'studio-instance-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const instance = join(temp, 'instance')
  const workspace = join(instance, 'workspace')
  const assets = join(instance, 'assets')
  const other = join(temp, 'other', 'workspace')
  await Promise.all([workspace, assets, other].map(path => mkdir(path, { recursive: true })))
  const alias = join(workspace, 'linked-workspace')
  await symlink(other, alias, 'junction')
  await writeFile(join(workspace, 'main.qgz'), 'project fixture')
  await writeFile(join(assets, 'registry.qgz'), 'registry fixture')
  await writeFile(join(other, 'other.qgz'), 'outside project fixture')
  const binding = { trustedRoots: [workspace], registryRoot: assets }
  const env = { GIS_QGIS_INSTANCE_BINDING: JSON.stringify(binding), GIS_WORKSPACE_ROOT: other }
  const selection = compose(packs, [pro, 'gis-pack-qgis'])
  const supplied = { trustedRoots: [other], registryRoot: other, timeoutMs: 1234 }

  assert.equal(launcherPatch(compose(packs, [pro])).some(row => row.id === 'qgis-core-hosts'), false)
  assert.deepEqual(evaluate(studioConfig(coreRows), { GIS_WORKSPACE_ROOT: other }), {})
  assert.deepEqual(evaluate(studioConfig(launcherPatch(selection, { 'gis-qgis-studio': supplied })), {}), supplied)

  for (const [rows, extra] of [
    [coreRows, {}],
    [launcherPatch(selection), {}],
    [launcherPatch(selection, { 'gis-qgis-studio': supplied }), { timeoutMs: 1234 }],
  ]) {
    const config = evaluate(studioConfig(rows), env)
    assert.deepEqual(config, { ...binding, ...extra })
    const settings = Config.parse(config)
    const studio = new QgisStudio(settings)
    try {
      const tool = handoverTool(studio, settings)
      const execute = (args, cwd) => tool.execute(args, {
        agent: { id: 'owner', session: { id: 'owner', header: { cwd } } },
        signal: AbortSignal.timeout(5000),
      })
      assert.deepEqual(await execute({ action: 'list_projects' }, workspace), { projects: ['main.qgz'], truncated: false })
      assert.equal((await execute({ action: 'status' }, workspace)).code, 'NO_QGIS_PROJECT')
      for (const root of [assets, other, alias]) {
        await assert.rejects(execute({ action: 'list_projects' }, root), { code: 'UNTRUSTED_WORKSPACE' })
        await assert.rejects(execute({ action: 'status' }, root), { code: 'UNTRUSTED_WORKSPACE' })
        await assert.rejects(execute({ action: 'open', projectPath: 'other.qgz' }, root), { code: 'UNTRUSTED_WORKSPACE' })
      }
      // Observe the approved worker binding without launching PyQGIS for this config fixture.
      const open = t.mock.method(studio, 'open', async (_sessionId, project) => {
        assert.equal(project.registryRoot, assets)
        assert.equal(project.workspaceRoot, workspace)
        throw new Error('binding verified')
      })
      await assert.rejects(execute({ action: 'open', projectPath: 'main.qgz' }, workspace), /binding verified/u)
      assert.equal(open.mock.callCount(), 1)
    } finally {
      await studio.dispose()
    }
  }
})

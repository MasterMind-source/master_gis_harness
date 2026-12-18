/** Built-profile acceptance with a local provider and the actual Web boot graph. */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { runProfile } from '../../apps/cli/lib/profile-boot.js'
import { loadLayeredEnv } from '../../packages/boot/app-boot/lib/index.js'
import { SessionId } from '../../packages/core/session/lib/index.js'
import { LlmAdapter, createUserMessage } from '../../packages/llm/llm/lib/index.js'
import { loadTasks } from '../gis-pack/tasks.mjs'
import { compileProfiles } from '../../packages/gis/bundle-manifest/compile.mjs'

const prefix = '@deepseek-ai/dsh-'
const profiles = compileProfiles()
const cli = resolve(import.meta.dirname, '../../apps/cli')
const common = ['gis_discover_capabilities', 'skill', 'working_directory']
const evidence = profiles['gis-core'].preset.plugins.find(row => row.id.endsWith('-evidence'))
const evidenceQuery = evidence.id.replace(/-evidence$/u, '-query').replaceAll('-', '.')
const workspace = [...common, 'gis.delivery.export', evidenceQuery, 'gis_metadata_index.query',
  'project.associate', 'project.create', 'project.query', 'project.session', 'project.update',
  'vector.reproject', 'workspace.discover', 'workspace.initializeDirectory', 'workspace.reference', 'workspace.resolve']
const raster = [...workspace, 'gis_ext_gdal_ogr.run', 'raster.band_statistics', 'raster.inspect', 'raster.sample_points', 'raster.zonal_statistics']
const maps = ['map.compliance_check', 'map.produce']
const tools = {
  'gis-core': [...workspace, ...maps, 'dataset.attributes.clean', 'dataset.schema_validate', 'spatial.relate',
    'vector.buffer', 'vector.geometry.measure', 'vector.geometry.repair', 'vector.geometry.simplify',
    'vector.overlay.difference', 'vector.overlay.erase', 'vector.overlay.intersection', 'vector.overlay.union', 'vector.topology.validate'],
  'gis-terrain-hydro': [...raster, ...maps, 'hydro.flood_scenario', 'spatial.interpolate', 'terrain.derive',
    'terrain.surface_model', 'terrain.visibility'],
  'gis-remote-sensing': raster,
  'gis-3d-survey': workspace,
  'gis-dev-authoring': [...common, 'gis_author_trial'],
}

function closure(bundles) {
  const names = new Set()
  function visit(parent, name) {
    if (names.has(name) || !name.startsWith(prefix)) return
    const manifest = join(parent, 'node_modules', name, 'package.json')
    const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
    assert.equal(pkg.name, name)
    names.add(name)
    for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies })) {
      visit(dirname(manifest), dep)
    }
  }
  for (const bundle of bundles) visit(cli, bundle)
  return names
}

test('Layer 1: dependency closure separates GIS additions from shared installed tools', (t) => {
  assert.deepEqual(Object.keys(profiles).sort(), Object.keys(tools).sort())
  const shared = closure([prefix + 'base', prefix + 'web-app'])
  for (const [id, { packProfile, preset }] of Object.entries(profiles)) {
    const additions = closure([prefix + id, prefix + 'gis-data-preview'])
    assert.deepEqual(packProfile.bundles, ['base', 'web-app', 'gis-data-preview', id].map(name => prefix + name))
    const full = closure(packProfile.bundles)
    assert.deepEqual(full, new Set([...shared, ...additions]))
    t.diagnostic(id + ' packages: ' + full.size + ' complete, ' + shared.size + ' shared, ' + additions.size + ' in GIS closure')
    for (const row of preset.plugins) assert.ok(additions.has(row.name), row.name)
    for (const name of ['tool-lsp', 'lsp', 'lsp-stdio', 'browser-use', 'computer-use', 'cua', 'cua-bundle', 'tool-terminal']) {
      assert.ok(!full.has(prefix + name), name)
    }
    for (const name of ['ptc-runtime-node', 'tool-bash', 'tool-pwsh', 'tool-fs', 'tool-fs-search', 'tool-workflow', 'tool-cordis']) {
      assert.ok(shared.has(prefix + name), name)
      assert.ok(!additions.has(prefix + name), name)
    }
    assert.deepEqual([...additions].filter(name => name.startsWith(prefix + 'tool-')), [prefix + 'tool-skill'])
    assert.deepEqual([...additions].filter(name => /dsh-(?:ptc-|workflow|bash-|pwsh-|terminal-)/u.test(name)), [])
  }
})

class OfflineModel extends LlmAdapter {
  requests = []

  async resolveModel(provider, id) {
    return { provider, id, name: id, context: { contextWindow: 100000 } }
  }

  async *stream(request) {
    if (request.purpose !== 'session-title') this.requests.push(request.tools.map(tool => tool.name).sort())
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Offline.' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

for (const profile of ['web', ...Object.keys(profiles)]) {
  test(profile, async t => {
    const root = await mkdtemp(join(tmpdir(), 'wp13-gis-'))
    const env = { DSH_HOME: join(root, 'home'), GIS_WORKSPACE_ROOT: root, GIS_SKILLS_ROOT: resolve(cli, '../../skills'),
      DSH_TELEMETRY_DISABLED: '1' }
    for (const [key, value] of Object.entries(env)) {
      const saved = process.env[key]
      t.after(() => {
        if (saved === undefined) delete process.env[key]
        else process.env[key] = saved
      })
      process.env[key] = value
    }
    t.after(() => rm(root, { recursive: true, force: true }))
    const { ctx } = await runProfile({ environment: loadLayeredEnv('dsh'), profile, patchFiles: [],
      args: ['--port', '0', '--host', '127.0.0.1', '--no-open'] })
    try {
      const gis = profile !== 'web'
      await t.test('Layer 2: runtime mounts', async () => {
        const entries = [...ctx.loader.entries()].filter(entry => entry.fiber && !entry.disabled)
        const active = new Set(entries.map(entry => entry.options.id))
        assert.equal(Boolean(ctx.get('ptcRuntime')), !gis)
        assert.equal(active.has('ptc-runtime'), !gis)
        assert.equal(active.has('bash-sandbox'), !gis && process.platform !== 'win32')
        assert.equal(active.has('pwsh-sandbox'), !gis && process.platform === 'win32')
        assert.deepEqual([...active].filter(id => id.startsWith('preset-')).sort(), gis
          ? ['preset-' + profile] : ['preset-cordis', 'preset-minimal', 'preset-ptc', 'preset-standard'])
        for (const id of ['permission', 'workspace-files', 'fs-sandbox', 'tool-executor-native']) assert.ok(active.has(id), id)
        if (!gis) return
        assert.ok(ctx.get('permissionPresets'))
        assert.throws(() => ctx.shell.resolve({ command: 'unused' }), { code: 'SHELL_DISABLED' })
        await assert.rejects(ctx.shell.execute({}), { code: 'SHELL_DISABLED' })
        for (const id of ['desktop-product-telemetry', 'product-analytics', 'ui-sidebar-browser', 'terminal-controller',
          'cordis-host-runner', 'cordis-client-runner', 'cordis-inspect-providers', 'harness-dev-context']) {
          assert.ok(!active.has(id), id)
        }
        assert.deepEqual(entries.map(entry => entry.options.name).filter(name =>
          /dsh-(?:ptc-|tool-(?:bash|pwsh|fs|workflow|executor-ptc|cordis|terminal)|workflow-|lsp|computer-use|browser-use|cua|api-terminal-controller)/u.test(name)), [])
      })
      await t.test('Layer 4: Web plugin roster and sidebar dependencies', () => {
        const graph = ctx.clientModules.graph().entries
        const ids = new Set(graph.map(entry => entry.id))
        for (const name of ['client-ui-sidebar-terminal', 'client-ui-workflow-run', 'client-ui-cordis',
          'client-ui-agent-preset', 'client-ui-settings-shell', 'client-ui-settings-plugin-inventory',
          'client-ui-entry-customization', 'client-ui-plugin-manager', 'client-ui-settings-plugins',
          'client-ui-settings-agent-loop', 'client-ui-settings-subagent', 'client-ui-settings-web-search',
          'client-ui-subagent', 'client-ui-jobs', 'client-ui-schedule', 'client-ui-goal', 'client-ui-plan']) {
          assert.equal(ids.has(prefix + name), !gis, name)
        }
        assert.equal(ids.has(prefix + 'gis-data-preview'), gis)
        assert.deepEqual([...ids].filter(id => id.includes('ui-sidebar')).sort(),
          ['sidebar', 'sidebar-right', 'sidebar-files', 'sidebar-documentpreview', ...gis ? [] : ['sidebar-terminal']]
            .map(name => prefix + 'client-ui-' + name).sort())
        if (gis) assert.deepEqual([...ids].filter(name => /-(?:ptc|browser-use|computer-use|lsp)\b/u.test(name)), [])
        for (const { id, inject } of graph) {
          for (const dependency of inject ?? []) {
            if (['client-ui-primitives', 'client-ui-slots'].some(name => dependency === prefix + name)) continue
            assert.ok(ids.has(dependency), id + ' needs ' + dependency)
          }
        }
      })
      if (gis) await t.test('Layer 3: exact model request tools', async () => {
        const adapter = new OfflineModel()
        const provider = 'offline-workbench'
        ctx.effect(() => ctx.llm.registerAdapter([provider], adapter))
        const handle = await ctx.agents.create({ sessionId: SessionId(crypto.randomUUID()), meta: { cwd: root },
          agentOptions: { provider, model: provider }, setup: async scope => { await ctx.agentPresets.mount(scope) } })
        try {
          const { agent } = handle
          assert.ok(ctx.permissionPresets.current(agent.session))
          for (const task of loadTasks().filter(item => item.profile === profile)) {
            const { skills } = await ctx.skills.snapshot({ cwd: root, scope: agent })
            for (const name of task.skills) assert.ok(skills.some(skill => skill.name === name), name)
            for (const { tool } of task.steps) assert.ok(ctx.tools.executable(tool, agent), tool)
            t.diagnostic(task.title + ' resolved on ' + profile)
          }
          if (profile === 'gis-dev-authoring') {
            const invoke = async id => {
              const args = { id, kind: 'ts', requirement: '统计点数并计算包围盒' }
              const batch = await ctx.tools.execute({ agent, signal: AbortSignal.timeout(60000), calls: [
                { type: 'tool-call', name: 'gis_author_trial', id: crypto.randomUUID(), arguments: JSON.stringify(args) },
              ] })
              const result = batch.results[0].result
              assert.equal(result.isError, false, JSON.stringify(result))
              t.diagnostic(JSON.stringify(result.value))
              return result.value
            }
            assert.equal((await invoke('gis-vector-analysis')).reason, 'RESERVED_ID')
            const receipt = await invoke('user-box')
            assert.equal(receipt.status, 'PASS')
            assert.deepEqual(receipt.readback.results[0].value.bbox, [-2, 1, 4, 7])
            assert.equal(receipt.uninstall.references, 0)
          }
          agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'List datasets.' }] }))
          await agent.whenIdle()
          assert.deepEqual(adapter.requests, [[...tools[profile]].sort()])
          t.diagnostic(profile + ' model tools: ' + tools[profile].length)
          for (const name of ['ptc', 'bash', 'read', 'edit', 'write', 'workflow', 'run_code']) {
            assert.equal(ctx.tools.executable(name, agent), undefined, name)
          }
        } finally { await handle.dispose() }
      })
    } finally { await ctx.fiber.dispose() }
  })
}

/** The Web profile mounts GIS tools and rejects legacy compositions before use. */
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { createRuntimeResolution, initProfile, loadProfile, PluginPackages } from '@deepseek-ai/dsh-app-boot'
import { provideCmdline } from '@deepseek-ai/dsh-cmdline'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-session-projection'
import type {} from '@deepseek-ai/dsh-token-meter'

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const { boot } = createRequire(import.meta.url)(join(REPO_ROOT, 'packages/boot/app-boot/lib/index.js')) as typeof import('@deepseek-ai/dsh-app-boot')
const INSTALL_ANCHOR = join(REPO_ROOT, 'apps/cli/package.json')
const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-gis-data-preview', '@deepseek-ai/dsh-gis-core']
const WEB_PATCHES = ['bundle/web-app', 'gis/data-preview', 'bundle/gis-core']
  .map(path => join(REPO_ROOT, 'packages', path, 'cordis.patch.yml'))

async function bootWeb(profileHome: string): Promise<Context> {
  const storageRoot = join(profileHome, 'storages')
  const overrides: PatchOptions[] = [
    // storage-json's root is anchored to the real $DSH_HOME. Unpinned, this
    // file writes the developer's own `~/.dsh/storages/` — and then reads it
    // back on the next run, so a stored document from any other build decides
    // this test's boot.
    { id: 'storage-json', config: { root: storageRoot } },
    // Fixed Session IDs must stay inside this boot's temporary profile root.
    { id: 'session-persistence-jsonl', config: { root: join(profileHome, 'sessions') } },
    { id: 'attachment-local', config: { dshHome: profileHome } },
    // Host rows with side effects outside this process: a bound port, a served
    // asset tree, a telemetry exporter. `api-gateway` and `directory-picker`
    // stay ENABLED on purpose — the api-proxy is the host row that injects
    // `subagents`, `workspace`, and the rest of the agent plane, so disabling
    // it would hide exactly the breakage this file exists to catch: a service
    // moved into the presets that a host row still waits for. The boot audit
    // is that assertion.
    { id: 'webserver', disabled: true },
    // This composition has no application readiness or file-watching lifecycle.
    { id: 'hmr', disabled: true },
    // The web bundle's runtime row injects `webServer`, so it cannot
    // activate without the bound port disabled above. It owns dist serving
    // and the URL prompt line — surface glue, not anything that decides an
    // agent's capabilities, which is all this file asserts.
    { id: 'web-runtime', disabled: true },
    { id: 'session-telemetry-otel', disabled: true },
    { id: 'desktop-product-telemetry', disabled: true },
    { id: 'product-analytics', disabled: true },
    { id: 'modules', disabled: true },
    // The physical Connection row owns the disabled HTTP server. bootWeb
    // supplies only its in-process registries so Host services still prove
    // their shipped dependency graph without binding a port.
    { id: 'connection', disabled: true },
    // Export owns a Connection Fetch route, so this Host-only composition
    // disables it with the transport service above.
    { id: 'session-log-download', disabled: true },
    // The open-in-app host routes wait for the webserver and connection
    // rows disabled above (connection's trust fence guards every route).
    { id: 'open-in-app', disabled: true },
    // The always-on reload chain waits for the browser roster and bound port
    // disabled above.
    { id: 'client-hmr', disabled: true },
    // The shipped `-auto` chooser resolves its interaction from a running
    // host and so waits for the webserver disabled above; the browse variant
    // supplies `directoryPicker` without one.
    { id: 'directory-picker', disabled: true },
    { insert: [
      { id: 'directory-picker-browse', name: '@deepseek-ai/dsh-host-directory-picker-browse' },
      { id: 'ui-directory-picker-browse', name: '@deepseek-ai/dsh-client-ui-directory-picker-browse' },
    ] },
  ]
  const surface = 'web'
  const home = profileHome
  const profileDir = join(home, 'profiles', surface)
  await mkdir(profileDir, { recursive: true })
  initProfile(profileDir, bundles)
  const profile = loadProfile('dsh-test', surface, INSTALL_ANCHOR, home, { userLayer: false })
  const bundlePatches = profile.layers.flatMap(layer => layer.patches)
  const resolution = await createRuntimeResolution({ installAnchor: INSTALL_ANCHOR, home, profile })
  const rootConfig = join(profileDir, 'cordis.yml')
  await writeFile(rootConfig, '[]\n')
  return await boot('dsh-test', rootConfig, [...bundlePatches, ...overrides], async (bootCtx) => {
    bootCtx.provide('profileContext', { name: surface, dir: profileDir, patchPath: profile.patchPath,
      installAnchor: INSTALL_ANCHOR, home, cwd: home,
      startedBundles: bundles,
      overlays: [], telemetryDisabledEnv: '1' })
    await bootCtx.plugin(PluginPackages, { resolution })
    bootCtx.provide('connection', {
      fetch: { register: () => () => {} },
      rpc: { intercept: () => () => {} },
    } as never)
    provideCmdline(bootCtx, { args: [], exit: () => {} })
  })
}

const toolNames = (ctx: Context, agent?: Agent): string[] =>
  ctx.tools.schemas(agent).map(schema => schema.name).sort()

let ctx: Context
let root: string
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-web-presets-'))
  vi.stubEnv('GIS_WORKSPACE_ROOT', root)
  vi.stubEnv('GIS_SKILLS_ROOT', join(REPO_ROOT, 'skills'))
  ctx = await bootWeb(root)
}, 120_000)

afterAll(async () => {
  try {
    await ctx?.fiber.dispose()
  } finally {
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  }
})

describe('the shipped Web composition', () => {
  it('keeps the token meter and its context-meter projections on the host plane', async () => {
    expect(ctx.get('tokenMeter')).toBeDefined()
    const projections = ctx.get('sessionProjections')
    if (projections === undefined) throw new Error('the Web composition must compose a projection registry')
    const handle = await ctx.agents.create({
      sessionId: SessionId('preset-gis-meter'),
      setup: agentCtx => ctx.agentPresets.mount(agentCtx).then(() => undefined),
    })
    try {
      // A subset assertion: `tasks`, `goal`, and the rest register into the
      // same process-wide table, and this is about the meter's three units.
      expect(Object.keys(projections.snapshot(handle.agent.session).values))
        .toEqual(expect.arrayContaining(['contextBreakdown', 'contextPressure', 'tokenUsage']))
    } finally {
      await handle.dispose()
    }
  })

  it('offers only gis-core by default', async () => {
    const listed = await ctx.agentPresets.list()
    expect(listed.map(preset => preset.id)).toEqual(['gis-core'])
    expect(ctx.agentPresets.defaultId).toBe('gis-core')
    expect(await ctx.agentPresets.resolve()).toEqual({ id: 'gis-core' })
  })

  const migrationMessage: unknown = expect.stringContaining('migrate')

  it.each(['standard', 'minimal', 'ptc', 'cordis'])('refuses legacy preset %s', async (id) => {
    await expect(ctx.agentPresets.resolve(id)).rejects.toMatchObject({
      code: 'agent-preset/not-found', details: { agentPreset: id }, message: migrationMessage,
    })
  })

  it('keeps GIS tools scoped to their session across teardown', async () => {
    const create = (id: string) => ctx.agents.create({
      sessionId: SessionId(id), meta: { cwd: root },
      setup: async (scope) => { await ctx.agentPresets.mount(scope) },
    })
    const first = await create('gis-first')
    try {
      const second = await create('gis-second')
      try {
        const names = toolNames(ctx, first.agent)
        expect(names).toEqual(expect.arrayContaining(['vector.buffer', 'map.produce', 'skill', 'working_directory']))
        expect(toolNames(ctx)).not.toContain('vector.buffer')
        for (const name of ['bash', 'pwsh', 'plugin_manager', 'run_code']) expect(names).not.toContain(name)
        expect(toolNames(ctx, second.agent)).toEqual(names)
      } finally {
        await second.dispose()
      }
      expect(toolNames(ctx, first.agent)).toContain('vector.buffer')
    } finally {
      await first.dispose()
    }
  })

  it('never rewrites the shipped profile patch when an Agent is disposed', async () => {
    // The Loader persists a tree whose plugin self-disposed, and tearing an
    // agent down disposes its whole subtree. Inherited, that rewrote the
    // shipped composition — truncating it to `[]` the first time a session
    // ended — so `PresetTree` refuses to write at all.
    const before = await Promise.all(WEB_PATCHES.map(file => readFile(file, 'utf8')))

    const handle = await ctx.agents.create({
      sessionId: SessionId('preset-readonly'),
      setup: agentCtx => ctx.agentPresets.mount(agentCtx).then(() => undefined),
    })
    await handle.dispose()
    // Slack, not a race the number has to win. The write is driven by the
    // Loader's fiber-unload listener, which fires as the subtree's fibers
    // settle rather than when `dispose()` resolves, and the Loader exposes no
    // flush to await. A regression writes synchronously inside that listener,
    // so any wait past settlement fails; a longer one only slows the test.
    await new Promise(resolve => setTimeout(resolve, 50))

    expect(await Promise.all(WEB_PATCHES.map(file => readFile(file, 'utf8')))).toEqual(before)
  })
})

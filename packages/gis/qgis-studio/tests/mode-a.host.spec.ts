/** Authenticated WebSocket upgrades over a real Host and a real single-writer project handover. */
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { Duplex } from 'node:stream'
import { pathToFileURL } from 'node:url'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import TypertGateway from '@deepseek-ai/dsh-api-gateway'
import { WorkspaceFiles } from '@deepseek-ai/dsh-api-workspace-files'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { createSessionTestController } from '../../../api/session-controller/tests/test-remote.ts'
import GisDataPreview, { type QgisDesktopResult, type QgisFrameResult, type SelectionIntent } from '../../data-preview/src/index.ts'
import { Context } from '@deepseek-ai/cordis'
import WebServer from '@deepseek-ai/dsh-host-webserver'
import { apply as connect, inject } from '@deepseek-ai/dsh-client-connection'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as plugin from '../src/index.ts'

const python = process.env.GIS_BACKEND_PYTHON ?? '/usr/bin/python3'
const missing = '/no-such-studio-helper'

async function fixture(native = false) {
  const workspaceRoot = await mkdtemp(join(tmpdir(), 'studio-stream-'))
  const ctx = new Context()
  onTestFinished(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await ctx.fiber.dispose()
    await rm(workspaceRoot, { recursive: true, force: true })
  })
  const helper = join(workspaceRoot, 'bin', 'helper')
  const html = join(workspaceRoot, 'share', 'xpra', 'www')
  await mkdir(dirname(helper))
  await mkdir(join(html, 'js'), { recursive: true })
  await writeFile(join(html, 'index.html'), '<title>Xpra fixture</title>')
  await writeFile(join(html, 'js', 'Client.js'), '// Xpra fixture')
  await copyFile(join(import.meta.dirname, 'stream-helper.py'), helper)
  await chmod(helper, 0o700)
  const cwd = join(workspaceRoot, 'maps')
  await mkdir(cwd, { mode: 0o700 })
  const projectPath = 'maps/map.qgz'
  execFileSync(python, ['-I', '-B', join(import.meta.dirname, 'project.py'), '..'], {
    cwd, env: { PATH: '/usr/bin:/bin', HOME: cwd, TMPDIR: cwd, QT_QPA_PLATFORM: 'offscreen',
      XDG_CONFIG_HOME: cwd, XDG_CACHE_HOME: cwd, XDG_DATA_HOME: cwd,
      XDG_RUNTIME_DIR: cwd, QGIS_CUSTOM_CONFIG_PATH: join(cwd, 'profile') },
  })
  if (!native) ctx.provide('tools', { register: () => () => undefined } as never)
  const binding = { workspaceRoot, projectPath, python, timeoutMs: 15000, initialRevision: 1 }
  return { ctx, helper, binding }
}

async function browser(ctx: Context) {
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  const records = new Map<unknown, unknown>()
  ctx.provide('credentials', {
    async modifyRecord(key: unknown, mutate: (old: unknown) => Promise<unknown>) {
      const next = await mutate(records.get(key))
      if (next !== undefined) records.set(key, next)
      return records.get(key)
    },
  } as never)
  await ctx.plugin({ inject, apply: connect })
  const origin = ctx.webServer.getOrigin()
  const url = new URL(ctx.connection.authenticatedUrl(origin))
  let cookie = ''
  ctx.connection.authorizeIndex({ method: 'GET', url: url.pathname + url.search, headers: { host: url.host } }, {
    writeHead(_status, headers) { cookie = headers?.['set-cookie']?.split(';')[0] ?? '' },
    end() {},
  })
  const auth = ctx.connection.admit({ headers: { host: url.host, cookie, origin } })
  if ('rejection' in auth) throw new Error('Browser admission failed')
  return { peer: auth.peer, headers: { cookie, origin } }
}

async function web() {
  const { ctx, helper, binding } = await fixture()
  const helpers = { xpra: helper, qgis: helper }
  const { peer, headers } = await browser(ctx)
  const fiber = await ctx.plugin(plugin, { helpers })
  const studio = ctx.gisQgisStudio
  const worker = await studio.open('owner', binding)
  const lease = await studio.beginModeAHandover('owner')
  const path = lease.privateCopyPath
  if (!path) throw new Error('Missing project copy')
  vi.stubEnv('STUDIO_TEST_SECRET', 'absent-in-desktop')
  expect(await studio.modeA.probe()).toMatchObject({ available: true, backend: 'xpra', display: 'xvfb', xpraVersion: '6.3.1' })
  expect(await studio.modeA.start(lease)).toEqual({ backend: 'xpra' })
  const marker = path.replace(/\.qgz$/u, '.json')
  await vi.waitFor(async () => { await stat(marker) }, { timeout: 3000 })
  const [pid, profile] = JSON.parse(await readFile(marker, 'utf8')) as [number, string]
  const xpra = join(profile, 'runtime', 'xpra.pid')
  await vi.waitFor(async () => { await stat(xpra) }, { timeout: 3000 })
  const xpraPid = Number(await readFile(xpra, 'utf8'))
  const mint = () => studio.modeA.gateway.mint(lease, peer)
  return { ctx, fiber, studio, binding, worker, lease, path, pid, xpraPid, profile, mint, peer, headers }
}

interface Ticket {
  url: string
  protocols: string[]
}

function upgrade(origin: string, ticket: Ticket, headers: Record<string, string>) {
  return new Promise<number | Duplex>((resolve, reject) => {
    const req = request(origin + ticket.url, {
      agent: false, headers: {
        ...headers, Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': randomBytes(16).toString('base64'), 'Sec-WebSocket-Protocol': ticket.protocols.join(', '),
      },
    })
    req.on('error', reject)
    req.on('response', (response) => {
      response.resume()
      resolve(response.statusCode ?? 0)
    })
    req.on('upgrade', (response, socket) => {
      if (response.headers['set-cookie'] || response.headers['sec-websocket-protocol'] !== 'binary') {
        socket.destroy()
        reject(new Error('Unexpected handshake'))
      } else resolve(socket)
    })
    req.end()
  })
}

it('reports the real host capability without interrupting the preview', async () => {
  const { ctx, binding } = await fixture()
  await ctx.plugin(plugin)
  const studio = ctx.gisQgisStudio
  const worker = await studio.open('owner', binding)
  const host = await studio.modeA.probe()
  expect(host).toMatchObject({ backend: 'xpra', display: 'xvfb' })
  if (spawnSync('/bin/sh', ['-c', 'command -v xpra'], { stdio: 'ignore' }).status === 1) {
    const guidance: unknown = expect.any(String)
    expect(host).toMatchObject({ available: false, xpraVersion: null, missingHelpers: ['xpra'],
      reason: { code: 'MISSING_HELPERS', guidance }, fallbackMode: 'mode-b' })
  }
  expect((await worker.inspect()).layers).toHaveLength(1)
  vi.stubEnv('PATH', binding.workspaceRoot)
  const result = await studio.modeA.probe()
  expect(result).toMatchObject({ available: false, backend: 'xpra', display: null, reason: { code: 'MISSING_HELPERS' },
    missingHelpers: ['Xvfb', 'qgis', 'xpra'], fallbackMode: 'mode-b' })
  expect(JSON.stringify(result)).not.toContain(binding.workspaceRoot)
  const lease = await studio.beginModeAHandover('owner')
  await expect(studio.modeA.start(lease)).rejects.toMatchObject({ code: 'MODE_A_UNAVAILABLE', cause: result })
  await studio.abortModeAHandover(lease)
  expect((await worker.inspect()).layers).toHaveLength(1)
}, 30000)

it('bounds the version check and rejects executables that do not identify as Xpra', async () => {
  const root = await mkdtemp(join(tmpdir(), 'studio-probe-'))
  onTestFinished(async () => rm(root, { recursive: true, force: true }))
  const helper = join(root, 'xpra')
  const wrong = await plugin.probeModeA({ helpers: { xpra: python } })
  expect(wrong).toMatchObject({ available: false, reason: { code: 'XPRA_VERSION_CHECK_FAILED' }, fallbackMode: 'mode-b' })
  await writeFile(helper, '#!/bin/sh\nexec sleep 60\n', { mode: 0o600 })
  const invalid = await plugin.probeModeA({ helpers: { xpra: helper } })
  expect(invalid).toMatchObject({ available: false, missingHelpers: ['xpra'], reason: { code: 'MISSING_HELPERS' } })
  await chmod(helper, 0o700)
  const start = performance.now()
  const hung = await plugin.probeModeA({ helpers: { xpra: helper } })
  expect(performance.now() - start).toBeLessThan(4000)
  expect(hung).toEqual(wrong)
})

it('reports Mode B fallback when Xpra identifies itself but its HTML5 client is unavailable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'studio-no-html-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const xpra = join(root, 'bin', 'xpra')
  const html = join(root, 'share', 'xpra', 'www')
  await mkdir(dirname(xpra))
  await mkdir(html, { recursive: true })
  await writeFile(xpra, '#!/bin/sh\nprintf "xpra v6.3.1\\n"\n', { mode: 0o700 })
  await writeFile(join(html, 'index.html'), '<title>Xpra fixture</title>')
  const status = await plugin.probeModeA({ helpers: { xpra, Xvfb: python, qgis: python } })
  expect(status).toMatchObject({ available: false, fallbackMode: 'mode-b', missingHelpers: [],
    reason: { code: 'XPRA_HTML5_UNAVAILABLE' } })
  expect(JSON.stringify(status)).not.toContain(root)
})

it('rejects alternate desktop backends at the config boundary', async () => {
  expect(plugin.Config.safeParse({ backend: 'vnc' }).success).toBe(false)
  expect(plugin.Config.safeParse({ helpers: { x11vnc: missing, websockify: missing } }).success).toBe(false)
  await expect(plugin.probeModeA({ helpers: { xpra: 'relative/xpra' } })).rejects.toThrow()
})

it('keeps the isolated iframe offline and restricts the embedding document to the same origin', () => {
  const { sandbox, headers } = plugin.modeAViewer
  expect(plugin.modeAViewer).toMatchObject({ client: 'xpra-html5', transport: 'websocket', subprotocol: 'binary' })
  expect(sandbox).toBe('allow-scripts')
  const policy = headers['Content-Security-Policy']
  for (const rule of ["frame-ancestors 'self'", "default-src 'none'", "connect-src 'none'", 'sandbox allow-scripts']) {
    expect(policy).toContain(rule)
  }
  expect(policy).not.toMatch(/unsafe-|allow-same-origin|\*|https?:/u)
})

it('refuses missing credentials, invalid origins, changed tuples, foreign peers, expired and replayed tickets', async () => {
  const { studio, lease, headers, mint, peer, fiber, ctx } = await web()
  const { origin } = headers
  const ticket = mint()
  expect(ticket.url).not.toContain('qgis.')
  for (const changed of [{ sessionId: 'other' }, { projectId: 'other' }, { leaseGeneration: lease.leaseGeneration + 1 }]) {
    expect(() => studio.modeA.gateway.mint({ ...lease, ...changed }, peer)).toThrow()
    const url = new URL(ticket.url, origin)
    for (const [name, value] of Object.entries(changed)) url.searchParams.set(name, String(value))
    expect(await upgrade(origin, { ...ticket, url: url.pathname + url.search }, headers)).toBe(403)
  }
  expect(await upgrade(origin, ticket, { cookie: headers.cookie })).toBe(403)
  expect(await upgrade(origin, ticket, { ...headers, origin: 'https://foreign.invalid' })).toBe(403)
  expect(await upgrade(origin, ticket, { origin })).toBe(401)
  expect(await upgrade(origin, { ...ticket, protocols: ['binary'] }, headers)).toBe(403)
  expect(await upgrade(origin, { ...ticket, protocols: [...ticket.protocols, 'extra'] }, headers)).toBe(403)
  const tampered = ['binary', String(ticket.protocols[1]) + 'x']
  expect(await upgrade(origin, { ...ticket, protocols: tampered }, headers)).toBe(403)
  const expired = vi.spyOn(Date, 'now').mockReturnValue(ticket.expiresAt)
  expect(await upgrade(origin, ticket, headers)).toBe(403)
  expired.mockRestore()
  await expect(studio.modeA.start({ ...lease, leaseGeneration: lease.leaseGeneration + 1 }))
    .rejects.toMatchObject({ code: 'STALE_LEASE' })
  const replaced = mint()
  const foreign = studio.modeA.gateway.mint(lease, { id: 'other', principal: peer.principal, signal: peer.signal })
  expect(await upgrade(origin, replaced, headers)).toBe(403)
  expect(await upgrade(origin, foreign, headers)).toBe(403)
  const valid = mint()
  const socket = await upgrade(origin, valid, headers)
  if (typeof socket === 'number') throw new Error('Upgrade failed')
  expect(await upgrade(origin, valid, headers)).toBe(403)
  const closed = once(socket, 'close')
  await fiber.dispose()
  await closed
  const unregister = ctx.webServer.registerUpgrade({ path: valid.url.split('?')[0] ?? '', handler() {} })
  unregister()
}, 30000)

it.each(['commit', 'abort', 'close', 'stop'] as const)('revokes access and reaps Xpra on %s', async (action) => {
  const { studio, lease, worker, headers, mint, path, pid, xpraPid, profile, binding } = await web()
  const source = join(binding.workspaceRoot, 'points.geojson')
  const copy = join(dirname(path), '../points.geojson')
  expect((await stat(source)).ino).not.toBe((await stat(copy)).ino)
  expect(await readFile(copy)).toEqual(await readFile(source))
  const socket = await upgrade(headers.origin, mint(), headers)
  if (typeof socket === 'number') throw new Error('Upgrade failed')
  const data = once(socket, 'data')
  socket.write(Buffer.from([130, 130, 1, 2, 3, 4, 9, 10]))
  expect((await data)[0]).toEqual(Buffer.from([130, 2, 8, 8]))
  const pending = mint()
  const closed = once(socket, 'close')
  const stop = () => studio.modeA.stop(lease.sessionId)
  const done = action === 'commit' ? studio.commitModeAHandover(lease)
    : action === 'abort' ? studio.abortModeAHandover(lease) : action === 'close' ? studio.close('owner') : stop()
  expect(mint).toThrow()
  expect(await upgrade(headers.origin, pending, headers)).toBe(403)
  await closed
  await done
  expect(() => process.kill(pid, 0)).toThrow()
  expect(() => process.kill(xpraPid, 0)).toThrow()
  await expect(stat(profile)).rejects.toMatchObject({ code: 'ENOENT' })
  if (action === 'stop') await studio.abortModeAHandover(lease)
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  if (action !== 'close') {
    const after = await worker.inspect()
    expect(after.project.revision).toBe(2)
    expect(after.layouts[0]?.name).toBe(action === 'commit' ? 'Desktop sheet' : 'Sheet 1')
  }
}, 30000)

it('cancels a pending launch before removing the private copy and releasing the lock', async () => {
  const { ctx, binding, helper } = await fixture()
  await ctx.plugin(plugin, { helpers: { xpra: helper, qgis: helper } })
  const studio = ctx.gisQgisStudio
  await studio.open('owner', binding)
  const lease = await studio.beginModeAHandover('owner')
  const started = expect(studio.modeA.start(lease)).rejects.toMatchObject({ code: 'MODE_A_FAILED' })
  await studio.close('owner')
  await started
  if (!lease.privateCopyPath) throw new Error('Missing private copy')
  await expect(stat(lease.privateCopyPath)).rejects.toMatchObject({ code: 'ENOENT' })
  await studio.open('next', binding)
  expect(studio.lease('next').leaseGeneration).toBeGreaterThan(lease.leaseGeneration)
}, 30000)

it('rejects an escaping layer reference before the desktop starts and allows an abort', async () => {
  const { ctx, binding, helper } = await fixture()
  await ctx.plugin(plugin, { helpers: { xpra: helper, qgis: helper } })
  const studio = ctx.gisQgisStudio
  const worker = await studio.open('owner', binding)
  const lease = await studio.beginModeAHandover('owner')
  if (!lease.privateCopyPath) throw new Error('Missing project copy')
  execFileSync(python, ['-I', '-B', '-c', `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as archive:
    data = [(key, archive.read(key)) for key in archive.namelist()]
with zipfile.ZipFile(sys.argv[1], 'w') as archive:
    for key, value in data:
        archive.writestr(key, value.replace(b'../points.geojson', b'../../points.geojson'))
`, lease.privateCopyPath])
  await expect(studio.modeA.start(lease)).rejects.toMatchObject({ code: 'MODE_A_FAILED' })
  await studio.abortModeAHandover(lease)
  expect((await worker.inspect()).project.revision).toBe(2)
}, 30000)

it('drives a registered Studio project, preview attachment and owner desktop through the shipped tools', async () => {
  const { ctx, helper, binding } = await fixture(true)
  const { workspaceRoot, projectPath } = binding
  const sessionId = SessionId('studio-owner')
  const signal = AbortSignal.timeout(35000)
  await ctx.plugin(TypertRegistry)
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(LocalSubprocessRuntime)
  await ctx.plugin(SandboxPolicy, { workspaceRoot, mode: 'workspace-write' })
  await ctx.plugin(WorkspaceFiles)
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create(sessionId, {}, { cwd: workspaceRoot })
  await createSessionTestController(ctx, { cwd: workspaceRoot, defaultModelSelection: () => ({ provider: 'offline', model: 'test' }) })
  await ctx.plugin(TypertGateway)
  const { peer, headers } = await browser(ctx)
  ctx.baseUrl = pathToFileURL(workspaceRoot + '/').href
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  ctx.loader.builtins.studio = plugin
  ctx.loader.builtins.preview = GisDataPreview
  const profile = join(workspaceRoot, 'cordis.yml')
  await writeFile(profile, JSON.stringify([
    { id: 'studio', name: 'cordis:studio', config: { trustedRoots: [workspaceRoot], python, helpers: { xpra: helper, qgis: helper } } },
    { id: 'preview', name: 'cordis:preview', config: { workspaceRoot, python } },
  ]))
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(profile).href } })
  await ctx.loader.await()
  for (const entry of ctx.loader.entries()) await entry.fiber?.await()
  const name = 'gis.qgis.handover'
  const call = async (action: string, args: object = {}, refusal = false) => {
    const batch = await ctx.tools.execute({ agent, signal, calls: [{ type: 'tool-call', name,
      id: ToolCallId(randomBytes(10).toString('hex')), arguments: JSON.stringify({ action, ...args }) }] })
    const result = batch.results[0]?.result
    expect(result?.isError, JSON.stringify(result?.content)).toBe(refusal)
    expect(JSON.stringify(result)).not.toContain(workspaceRoot)
    return result?.value
  }
  const remote = (method: string, args: object) => ctx.typertGateway.invoke({ peer, signal,
    namespace: 'gisDataPreview', method, args: { workspaceFileScopeId: sessionId, ...args } })
  await symlink(join(workspaceRoot, projectPath), join(workspaceRoot, 'link.qgz'))
  for (const path of ['../map.qgz', '/map.qgz', 'link.qgz', 'absent.qgz', 'points.geojson']) {
    await call('open', { projectPath: path }, true)
  }
  expect(await call('open', { projectPath })).toMatchObject({ mode: 'mode_b', projectRevision: 1 })
  await call('open', { projectPath }, true)
  const render = await call('render', { projectRevision: 1, view: { width: 160, height: 160, extent: [9, 19, 11, 21] } })
  expect(render).toMatchObject({ projectRevision: 1, width: 160, height: 160 })
  expect(render).toHaveProperty('requestSeq', expect.any(Number))
  const pixel = { x: 80, y: 80 }
  const key = { projectRevision: 1, requestSeq: (render as { requestSeq: number }).requestSeq }
  await call('pick', { ...key, pixel, requestSeq: 0 }, true)
  const hit = await call('pick', { ...key, pixel })
  expect(hit).toMatchObject({ selection: { revision: 1, fid: 42 } })
  const preview = await remote('qgisFrame', { path: projectPath, pixel: null }) as QgisFrameResult
  if (!preview.ok) throw new Error('No Studio frame')
  const { frame } = preview
  expect(frame.png).toMatch(/^iVBORw0KGgo/u)
  expect(hit).toEqual({ selection: frame.selection })
  expect(await remote('qgisFrame', { path: projectPath, pixel: { ...key, ...pixel } })).toEqual(preview)
  // Load the actual client verifier without importing browser declarations into the Host program.
  const channel = await vi.importActual<{
    prepareQgisViewer(id: string, path: string, frame: object): { grant: object }
    nextLoad(grant: object, generation: number): object
    verifiedQgisPick(event: object, source: object, load: object, displayed: object): SelectionIntent | null
  }>('../../data-preview/src/client/viewer-channel.ts')
  const load = channel.nextLoad(channel.prepareQgisViewer(sessionId, projectPath, frame).grant, 1)
  const source = {}
  const data = { ...load, type: 'gis-qgis-pick', requestSeq: key.requestSeq, selection: frame.selection }
  const intent = channel.verifiedQgisPick({ source, origin: 'null', data }, source, load, frame)
  expect(intent).toEqual({ kind: 'qgis', ...frame.selection })
  const grant = await remote('mintSelection', { intent })
  expect(grant).toMatchObject({ ok: true })
  expect(grant).toHaveProperty('nonce', expect.any(String))
  const begin = await call('begin') as { projectId: string; leaseGeneration: number }
  const lease = { projectId: begin.projectId, leaseGeneration: begin.leaseGeneration }
  expect(await remote('mintSelection', { intent })).toEqual({ ok: false, code: 'UNAVAILABLE' })
  expect(await call('mode_a_probe')).toMatchObject({ available: true, backend: 'xpra' })
  const desktop = (action: string, changes = {}) =>
    remote('qgisDesktop', { action, ...lease, ...changes }) as Promise<QgisDesktopResult>
  vi.stubEnv('PATH', workspaceRoot)
  expect(await call('mode_a_probe')).toMatchObject({ available: false, missingHelpers: ['Xvfb'] })
  expect(await desktop('mode_a_start')).toEqual({ ok: false })
  vi.unstubAllEnvs()
  await call('mode_a_start', lease, true)
  await call('mode_a_ticket', lease, true)
  expect(await desktop('mode_a_ticket')).toEqual({ ok: false })
  expect(await desktop('mode_a_start', { leaseGeneration: 0 })).toEqual({ ok: false })
  expect(await desktop('mode_a_start')).toEqual({ ok: true, backend: 'xpra' })
  const result = await desktop('mode_a_ticket')
  if (!result.ok || !result.ticket) throw new Error('No owner ticket')
  expect(result.ticket.viewer).toEqual(plugin.modeAViewer)
  const socket = await upgrade(headers.origin, result.ticket, headers)
  if (typeof socket === 'number') throw new Error('No desktop upgrade')
  const closed = once(socket, 'close')
  expect(await upgrade(headers.origin, result.ticket, headers)).toBe(403)
  const unused = await desktop('mode_a_ticket')
  if (!unused.ok || !unused.ticket) throw new Error('No pending ticket')
  expect(await call('commit', lease)).toMatchObject({ mode: 'mode_b', projectRevision: 2 })
  await closed
  expect(await upgrade(headers.origin, unused.ticket, headers)).toBe(403)
  expect(await desktop('mode_a_ticket')).toEqual({ ok: false })
  expect(await remote('mintSelection', { intent })).toEqual({ ok: false, code: 'STALE' })
  expect(await call('close')).toEqual({ mode: 'closed' })
  expect(await call('open', { projectPath })).toMatchObject({ mode: 'mode_b', projectRevision: 3 })
  await call('close')
}, 40000)

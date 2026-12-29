/** Authenticated WebSocket upgrades over a real Host and a real single-writer project handover. */
import { execFileSync, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { connect as connectTcp } from 'node:net'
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
import { InputDesktop } from '../src/computer-use-executor.ts'
import { ProjectLock } from '../src/lock.ts'
import * as plugin from '../src/index.ts'
import { XpraPackets, type ModeAFrame } from '../src/mode-a-frame-relay.ts'

// Node's WebSocket accepts handshake headers even when the aggregate includes DOM declarations.
declare const WebSocket: {
  new (url: URL, options: { protocols: string[]; headers: { cookie: string; origin: string } }): WebSocket
}

const python = process.env.GIS_BACKEND_PYTHON ?? '/usr/bin/python3'
const missing = '/no-such-studio-helper'

const launcher = join(import.meta.dirname, '../../sandbox-runner/host/desktop_isolation.py')
const launches = vi.hoisted(() => ({
  children: [] as { child: ChildProcess; profile: string }[],
  deny: '',
}))

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return { ...actual, spawn(file: string, args: string[], options: SpawnOptions) {
    if (args[2] !== launcher) {
      if (args.some(arg => arg.endsWith('/mode_a.py'))) throw new Error('Unexpected Host desktop worker')
      return actual.spawn(file, args, options)
    }
    expect(file).toBe('/usr/bin/python3')
    expect(options.env).toEqual({ PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' })
    expect(options.detached).toBe(true)
    const command = launches.deny ? ['-I', '-B', '-c', `
import runpy, sys
sys.argv.pop(0)
sys.path.insert(0, sys.argv[0].rsplit("/", 1)[0])
import runner
original = runner.bwrap_args
runner.bwrap_args = lambda system: [${JSON.stringify(launches.deny)}, *original(system)[1:]]
runpy.run_path(sys.argv[0], run_name="__main__")
`, ...args.slice(2)] : args
    const child = actual.spawn(file, command, options)
    if (typeof options.cwd !== 'string') throw new Error('Missing desktop directory')
    launches.children.push({ child, profile: options.cwd })
    return child
  } }
})

async function fixture(native = false) {
  launches.children.length = 0
  launches.deny = ''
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
  const stub = await readFile(join(import.meta.dirname, 'stream-helper.py'), 'utf8')
  await writeFile(helper, `#!/usr/bin/python3
import fcntl, os, sys
if "--version" not in sys.argv:
    lifetime = open(__file__, "rb")
    fcntl.flock(lifetime, fcntl.LOCK_SH)
if "shadow" in sys.argv:
    assert "--readonly=yes" in sys.argv
    assert not {"WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "AWS_SECRET_ACCESS_KEY"} & os.environ.keys()
    assert os.environ["XAUTHORITY"] == "/work/runtime/Xauthority"
    assert os.environ["HOME"] == "/work"
    for ns in ("net", "pid", "mnt", "ipc"):
        with open("/work/runtime/" + ns, "w") as out:
            out.write(os.readlink("/proc/self/ns/" + ns))
${stub}`)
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

// Both stubs hold a shared lock through their lifetimes, including in a separate PID namespace.
function helpersRunning(helper: string) {
  return execFileSync(python, ['-I', '-B', '-c', `
import fcntl, sys
with open(sys.argv[1], "rb") as helper:
    try:
        fcntl.flock(helper, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("busy")
`, helper], { encoding: 'utf8' }).trim() === 'busy'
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
  for (const name of ['STUDIO_TEST_SECRET', 'DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'XAUTHORITY',
    'AWS_SECRET_ACCESS_KEY']) vi.stubEnv(name, 'absent-in-desktop')
  expect(await studio.modeA.probe()).toMatchObject({ available: true, backend: 'xpra', display: 'xvfb', xpraVersion: '6.3.1' })
  expect(await studio.modeA.start(lease)).toEqual({ backend: 'xpra' })
  const marker = path.replace(/\.qgz$/u, '.json')
  await vi.waitFor(async () => { await stat(marker) }, { timeout: 3000 })
  expect(JSON.parse(await readFile(marker, 'utf8'))).toEqual([expect.any(Number), '/work'])
  const launch = launches.children[0]
  if (!launch?.child.pid) throw new Error('Missing desktop group')
  const { profile, child } = launch
  const pid = launch.child.pid
  await vi.waitFor(async () => { await stat(join(profile, 'runtime', 'xpra.pid')) }, { timeout: 3000 })
  for (const ns of ['net', 'pid', 'mnt', 'ipc']) {
    expect(await readFile(join(profile, 'runtime', ns), 'utf8')).not.toBe(await readlink('/proc/self/ns/' + ns))
  }
  expect(process.kill(-pid, 0)).toBe(true)
  expect(helpersRunning(helper)).toBe(true)
  const mint = () => studio.modeA.gateway.mint(lease, peer)
  return { ctx, fiber, studio, binding, worker, lease, path, pid, child, profile, mint, peer, headers, helper }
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
      } else resolve(socket.resume())
    })
    req.end()
  })
}

it('builds L1_BWRAP with a read-only system, private mounts and an explicit desktop environment', () => {
  execFileSync(python, ['-I', '-B', '-c', `
import sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
import desktop_isolation as desktop
for helpers in (None, ['/usr/bin/Xvfb', '/usr/bin/qgis', '/usr/bin/xpra']):
    argv = desktop.command(Path('/session'), Path('/copy'), 'maps/a.qgz', '/usr/bin/python3', helpers)
    assert argv[0] == '/usr/bin/bwrap'
    assert {'--unshare-all', '--unshare-user', '--disable-userns', '--unshare-net', '--unshare-pid',
            '--unshare-ipc', '--die-with-parent', '--new-session', '--clearenv'} <= set(argv)
    assert argv[argv.index('--cap-drop') + 1] == 'ALL'
    assert argv[argv.index('--remount-ro') + 1] == '/'
    assert argv[argv.index('--tmpfs') + 1] == '/tmp'
    assert '/tmp/.X11-unix' in argv
    assert argv[argv.index('--') + 1:][:4] == ['/usr/bin/python3', '-I', '-B', '/app/mode_a.py']
    mounts = {argv[i+2]: (a, argv[i+1]) for i, a in enumerate(argv) if a in ('--ro-bind', '--bind')}
    assert mounts['/usr'] == ('--ro-bind', '/usr')
    assert mounts['/workspace'] == ('--bind' if helpers else '--ro-bind', '/copy')
    writable = {k: v for k, (flag, v) in mounts.items() if flag == '--bind'}
    assert writable == ({'/work': '/session/home', '/work/runtime': '/session/runtime',
                         '/workspace': '/copy'} if helpers else {})
    env = {argv[i+1]: argv[i+2] for i, a in enumerate(argv) if a == '--setenv'}
    assert env['HOME'] == '/work' and env['XDG_RUNTIME_DIR'] == '/work/runtime'
    assert not {'DISPLAY', 'WAYLAND_DISPLAY', 'DBUS_SESSION_BUS_ADDRESS', 'XAUTHORITY',
                'STUDIO_TEST_SECRET', 'AWS_SECRET_ACCESS_KEY'} & env.keys()
`, dirname(launcher)])
})

it.each([missing, '/usr/bin/false'])('fails closed when bwrap is missing or refuses isolation (%s)', async (binary) => {
  const { ctx, binding, helper } = await fixture()
  launches.deny = binary
  await ctx.plugin(plugin, { helpers: { xpra: helper, qgis: helper } })
  const studio = ctx.gisQgisStudio
  await studio.open('owner', binding)
  const lease = await studio.beginModeAHandover('owner')
  await expect(studio.modeA.start(lease)).rejects.toMatchObject({ code: 'ISOLATION_UNAVAILABLE' })
  expect(launches.children).toHaveLength(1)
  const launch = launches.children[0]
  if (!launch?.child.pid || !lease.privateCopyPath) throw new Error('Missing desktop attempt')
  const pid = launch.child.pid
  expect(() => process.kill(-pid, 0)).toThrow()
  await expect(stat(launch.profile)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(stat(lease.privateCopyPath.replace(/\.qgz$/u, '.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  await studio.abortModeAHandover(lease)
}, 30000)

it.each(['SIGTERM', 'SIGKILL'] as const)('revokes the stream and removes the profile on launcher %s', async (signal) => {
  const { child, profile, pid, mint, studio, lease, helper } = await web()
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
  child.kill(signal)
  await vi.waitFor(async () => {
    expect(mint).toThrow()
    expect(() => process.kill(-pid, 0)).toThrow()
    expect(helpersRunning(helper)).toBe(false)
    await expect(stat(profile)).rejects.toMatchObject({ code: 'ENOENT' })
  }, { timeout: 5000 })
  expect(warning).toHaveBeenCalled()
  await studio.abortModeAHandover(lease)
}, 30000)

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
  const fallbackGuidance: unknown = expect.stringMatching(/\.qgz.*offscreen PyQGIS/u)
  expect(result).toMatchObject({ available: false, backend: 'xpra', display: null, reason: { code: 'MISSING_HELPERS' },
    missingHelpers: ['Xvfb', 'qgis', 'xpra'], code: 'QGIS_VIEWER_UNAVAILABLE', fallbackMode: 'mode-b',
    guidance: fallbackGuidance })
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
  expect(plugin.modeAViewer).toMatchObject({ client: 'png', frameFormat: 'QGF1', transport: 'websocket', subprotocol: 'binary' })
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

it('rejects a masked frame sent in the same write as the HTTP upgrade before opening Xpra', async () => {
  const { headers, mint, profile, studio, lease } = await web()
  const ticket = mint()
  const { hostname, port, host } = new URL(headers.origin)
  const socket = connectTcp(Number(port), hostname)
  onTestFinished(() => { socket.destroy() })
  const response = once(socket, 'data', { signal: AbortSignal.timeout(3000) })
  const key = randomBytes(16).toString('base64')
  const handshake = [
    `GET ${ticket.url} HTTP/1.1`, `Host: ${host}`, `Origin: ${headers.origin}`, `Cookie: ${headers.cookie}`,
    'Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Version: 13', `Sec-WebSocket-Key: ${key}`,
    `Sec-WebSocket-Protocol: ${ticket.protocols.join(', ')}`, '', '',
  ].join('\r\n')
  socket.write(Buffer.concat([Buffer.from(handshake), Buffer.from([130, 130, 1, 2, 3, 4, 9, 10])]))
  const reply: unknown = (await response)[0]
  expect(Buffer.isBuffer(reply) && reply.toString('ascii')).toMatch(/^HTTP\/1.1 403 /u)
  expect(await upgrade(headers.origin, ticket, headers)).toBe(403)
  await expect(stat(join(profile, 'runtime', 'controls.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' })
  await studio.abortModeAHandover(lease)
}, 30000)

it('relays complete frames, acknowledges damage and rejects all browser input without forwarding it', async () => {
  const { studio, lease, headers, mint, profile } = await web()
  const gateway = studio.modeA.gateway
  const { parseModeAFrame, encodePacket, decodeXpraPng } = await vi.importActual<{
    parseModeAFrame: (data: ArrayBuffer, previousSeq: number) => ModeAFrame
    encodePacket: (packet: (string | number)[]) => Buffer
    decodeXpraPng: (python: string, data: Buffer, width: number, height: number) => { decodedSha256: string }
  }>('../../../../scripts/gis-e2e/mode-a-protocol.mjs')
  expect(gateway.getLatestFrame(lease)).toBeUndefined()
  expect(() => gateway.getLatestFrame({ ...lease, projectId: 'another' })).toThrow('STALE_LEASE')
  const inputs = ['keyboard', '{"pointer":[1,2]}', encodePacket(['key-action', 1, 'A']), Buffer.from('command')]
  let seq = 0
  for (const input of inputs) {
    const ticket = mint()
    const socket = new WebSocket(new URL(ticket.url, headers.origin), { protocols: ticket.protocols, headers })
    socket.binaryType = 'arraybuffer'
    const received: ArrayBuffer[] = []
    socket.addEventListener('message', (event) => {
      if (event.data instanceof ArrayBuffer) received.push(event.data)
    })
    await vi.waitFor(() => { expect(received).toHaveLength(2) }, { timeout: 3000 })
    const first = parseModeAFrame(received[0]!, seq)
    const second = parseModeAFrame(received[1]!, first.seq)
    expect([first.seq, second.seq]).toEqual([seq + 1, seq + 2])
    seq = second.seq
    expect(first.frameDigest).not.toBe(second.frameDigest)
    expect(second).toMatchObject({ width: 2, height: 1 })
    expect(gateway.getLatestFrame(lease)).toEqual(second)
    const copy = gateway.getLatestFrame(lease)
    copy?.png.fill(0)
    expect(gateway.getLatestFrame(lease)).toEqual(second)
    if (seq === 2) {
      const pixels = Buffer.from('ff0000ff0000ffff', 'hex')
      expect(decodeXpraPng(python, second.png, 2, 1).decodedSha256)
        .toBe(createHash('sha256').update(pixels).digest('hex'))
      const other = mint()
      expect(await upgrade(headers.origin, other, headers)).toBe(409)
      expect(await upgrade(headers.origin, other, headers)).toBe(403)
      expect(gateway.getLatestFrame(lease)).toEqual(second)
    }
    const closed = once(socket, 'close', { signal: AbortSignal.timeout(3000) })
    socket.send(typeof input === 'string' ? input : Uint8Array.from(input))
    await closed
    expect(gateway.getLatestFrame(lease)).toBeUndefined()
    expect(received).toHaveLength(2)
  }
  const log = join(profile, 'runtime', 'controls.jsonl')
  await vi.waitFor(async () => {
    expect((await readFile(log, 'utf8')).split('null\n')).toHaveLength(inputs.length + 1)
  })
  for (const session of (await readFile(log, 'utf8')).split('null\n').slice(0, -1)) {
    const lines = session.trim().split('\n')
    expect(lines).toHaveLength(10)
    const controls = lines.filter((_, i) => i % 2 === 1).flatMap(line =>
      [...new XpraPackets().push(Buffer.from(JSON.parse(line) as string, 'base64'))])
    expect(controls).toEqual([
      ['hello', expect.objectContaining({ rencodeplus: true, keyboard: false, mouse: false, 'encodings.core': ['png'] })],
      ['map-window', 1, 0, 0, 2, 1, {}, {}],
      ['ping_echo', 12345, 0, 0, 0, -1],
      ['damage-sequence', 81, 1, 2, 1, 0],
      ['damage-sequence', 82, 1, 1, 1, 0],
    ])
  }
  await studio.abortModeAHandover(lease)
}, 30000)

it.each(['commit', 'abort', 'close', 'stop'] as const)('revokes access and reaps Xpra on %s', async (action) => {
  const { studio, lease, worker, headers, mint, path, pid, profile, binding, helper } = await web()
  const source = join(binding.workspaceRoot, 'points.geojson')
  const copy = join(dirname(path), '../points.geojson')
  expect((await stat(source)).ino).not.toBe((await stat(copy)).ino)
  expect(await readFile(copy)).toEqual(await readFile(source))
  const socket = await upgrade(headers.origin, mint(), headers)
  if (typeof socket === 'number') throw new Error('Upgrade failed')
  await vi.waitFor(() => { expect(studio.modeA.gateway.getLatestFrame(lease)?.seq).toBe(2) })
  const pending = mint()
  const closed = once(socket, 'close')
  const stop = () => studio.modeA.stop(lease.sessionId)
  const done = action === 'commit' ? studio.commitModeAHandover(lease)
    : action === 'abort' ? studio.abortModeAHandover(lease) : action === 'close' ? studio.close('owner') : stop()
  expect(mint).toThrow()
  expect(() => studio.modeA.gateway.getLatestFrame(lease)).toThrow('STALE_LEASE')
  expect(await upgrade(headers.origin, pending, headers)).toBe(403)
  await closed
  await done
  expect(() => process.kill(pid, 0)).toThrow()
  expect(() => process.kill(-pid, 0)).toThrow()
  expect(helpersRunning(helper)).toBe(false)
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

async function shipped() {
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
  const control = (method: plugin.ComputerUseCommand['method'], request: object) => ctx.typertGateway.invoke({ peer, signal,
    namespace: 'gisComputerUse', method, args: { workspaceFileScopeId: sessionId, request } }) as Promise<plugin.ComputerUseResult>
  return { ctx, workspaceRoot, projectPath, sessionId, helper, headers, peer, call, remote, control }
}

it('drives a registered Studio project, preview attachment and owner desktop through the shipped tools', async () => {
  const { workspaceRoot, projectPath, sessionId, headers, call, remote } = await shipped()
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

const privateText = 'privateexample'

async function controlled(observeInput = false) {
  const { ctx, workspaceRoot, projectPath, sessionId, helper, headers, peer, control } = await shipped()
  if (observeInput) {
    const source = await readFile(helper, 'utf8')
    await writeFile(helper, source.replace('    time.sleep(60)', `
    from qgis.PyQt.QtWidgets import QApplication, QLineEdit
    app = QApplication([])
    runtime = Path(os.environ["XDG_RUNTIME_DIR"])
    class Field(QLineEdit):
        def mousePressEvent(self, event):
            (runtime / "clicked").touch()
            super().mousePressEvent(event)
    field = Field()
    field.setGeometry(0, 0, 300, 100)
    field.show()
    field.activateWindow()
    field.setFocus()
    def submitted():
        if hashlib.sha256(field.text().encode()).hexdigest() == "${createHash('sha256').update(privateText).digest('hex')}":
            (runtime / "submitted").touch()
    field.returnPressed.connect(submitted)
    app.processEvents()
    (runtime / "field-ready").touch()
    app.exec()`))
  }
  const studio = ctx.gisQgisStudio
  const path = join(workspaceRoot, projectPath)
  await studio.open(sessionId, { workspaceRoot, projectPath, python, timeoutMs: 15000, initialRevision: 1 })
  const lease = await studio.beginModeAHandover(sessionId)
  await studio.modeA.start(lease)
  const launch = launches.children[0]
  if (!launch?.child.pid || !lease.privateCopyPath) throw new Error('Missing isolated desktop')
  const runtime = join(launch.profile, 'runtime')
  const marker = lease.privateCopyPath.replace(/\.qgz$/u, '.json')
  await vi.waitFor(async () => { await stat(marker) }, { timeout: 3000 })
  if (observeInput) await vi.waitFor(async () => { await stat(join(runtime, 'field-ready')) }, { timeout: 5000 })
  const mint = () => studio.modeA.gateway.mint(lease, peer)
  const socket = await upgrade(headers.origin, mint(), headers)
  if (typeof socket === 'number') throw new Error('No desktop upgrade')
  const frame = await vi.waitFor(() => {
    const value = studio.modeA.gateway.getLatestFrame(lease)
    if (value?.seq !== 2) throw new Error('Waiting for the complete frame')
    return value
  }, { timeout: 3000 })
  const controller = { controllerInstanceId: randomUUID() }
  const desktop = { projectId: lease.projectId, desktopGeneration: lease.leaseGeneration }
  const acquired = await control('acquireLease', { ...controller, ...desktop })
  if (!acquired.ok || !acquired.status.leaseGeneration) throw new Error('No controller lease ' + JSON.stringify(acquired))
  const guard = { ...controller, leaseGeneration: acquired.status.leaseGeneration }
  const propose = (target: object) => control('proposeAction', { ...guard, frameDigest: frame.frameDigest, target })
  const pending = async (target: object) => {
    const result = await propose(target)
    if (!result.ok || !result.status.pending) throw new Error('No approval')
    return result.status.pending
  }
  const approve = (nonce: string) => control('approveAction', { ...guard, nonce })
  const stop = () => control('emergencyStop', desktop)
  const audit = () => control('getAuditLog', controller)
  return { studio, lease, guard, headers, helper, socket, mint, pid: launch.child.pid, runtime,
    path, frame, propose, pending, approve, stop, audit }
}

it('delivers only bounded approved input to private Xvfb and keeps frames and text out of the audit', async () => {
  const { studio, lease, propose, pending, approve, audit, frame, runtime } = await controlled(true)
  for (const target of [{ actionCategory: 'click', x: -1, y: 0 }, { actionCategory: 'type', text: 'x'.repeat(513) },
    { actionCategory: 'type', text: 'line\n' }, { actionCategory: 'hotkey', key: 'Ctrl+S' }, { actionCategory: 'shell' }]) {
    expect(await propose(target)).toEqual({ ok: false, code: 'INVALID_INPUT' })
  }
  for (const [x, y] of [[frame.width, 0], [0, frame.height]]) {
    expect(await propose({ actionCategory: 'click', x, y })).toEqual({ ok: false, code: 'STALE_FRAME' })
  }
  for (const target of [{ actionCategory: 'click', x: 1, y: 0 }, { actionCategory: 'type', text: privateText },
    { actionCategory: 'hotkey', key: 'Enter' }]) {
    const proposal = await pending(target)
    if (target.text) expect(proposal.preview).toEqual({ actionCategory: 'type', length: target.text.length })
    expect(await approve(proposal.nonce)).toMatchObject({ ok: true, status: { pending: null, executing: false } })
    expect(await approve(proposal.nonce)).toEqual({ ok: false, code: 'INVALID_APPROVAL' })
  }
  await vi.waitFor(async () => {
    await stat(join(runtime, 'clicked'))
    await stat(join(runtime, 'submitted'))
  })
  const log = await audit()
  if (!log.ok || !log.entries) throw new Error('Missing input audit')
  expect(log.entries.filter(entry => entry.event === 'executed').map(entry => entry.actionCategory))
    .toEqual(['click', 'type', 'hotkey'])
  for (const entry of log.entries) {
    expect(Object.keys(entry).sort()).toEqual(['actionCategory', 'event', 'leaseGeneration', 'timestamp'])
  }
  for (const secret of [privateText, frame.frameDigest, frame.png.toString('base64')]) {
    expect(JSON.stringify(log.entries)).not.toContain(secret)
  }
  await studio.commitModeAHandover(lease)
}, 40000)

it('rechecks the live digest after connecting and quarantines a stale dispatch', async () => {
  const { studio, lease, pending, approve, audit, frame, path } = await controlled()
  const canonical = await readFile(path)
  const target = { actionCategory: 'type', text: privateText }
  const first = await pending(target)
  const latest = vi.spyOn(studio.modeA.gateway, 'getLatestFrame')
  const changed = { ...frame, frameDigest: '0'.repeat(64) }
  latest.mockReturnValueOnce(changed)
  expect(await approve(first.nonce)).toEqual({ ok: false, code: 'STALE_FRAME' })
  const second = await pending(target)
  latest.mockClear().mockReturnValueOnce(frame).mockReturnValue(changed)
  expect(await approve(second.nonce)).toEqual({ ok: false, code: 'OUTCOME_UNKNOWN' })
  expect(latest).toHaveBeenCalledTimes(2)
  latest.mockRestore()
  expect(await approve(second.nonce)).toEqual({ ok: false, code: 'EMERGENCY_STOPPED' })
  expect(JSON.stringify(await audit())).not.toContain(privateText)
  await expect(studio.commitModeAHandover(lease)).rejects.toMatchObject({ code: 'STALE_LEASE' })
  expect(await readFile(path)).toEqual(canonical)
}, 40000)

it('cancels a consumed approval and invalidates its final check before dispatch', async () => {
  const { studio, lease, pending, approve, stop, audit } = await controlled()
  const { nonce } = await pending({ actionCategory: 'hotkey', key: 'Tab' })
  if (!(studio.modeA instanceof InputDesktop)) throw new Error('Missing executor')
  const entered = Promise.withResolvers<plugin.ComputerUseExecution>()
  const resume = Promise.withResolvers<undefined>()
  const dispatch = vi.fn()
  vi.spyOn(studio.modeA, 'execute').mockImplementationOnce(async (execution) => {
    entered.resolve(execution)
    await resume.promise
    execution.check()
    dispatch()
  })
  const approval = approve(nonce)
  const execution = await entered.promise
  try {
    expect(execution.signal.aborted).toBe(false)
    execution.check()
    expect(await stop()).toMatchObject({ ok: true, status: { held: false, pending: null, emergencyStopped: true } })
    expect(execution.signal.aborted).toBe(true)
    expect(() => { execution.check() }).toThrow('STALE_LEASE')
  } finally { resume.resolve(undefined) }
  expect(await approval).toEqual({ ok: false, code: 'OUTCOME_UNKNOWN' })
  expect(dispatch).not.toHaveBeenCalled()
  expect(await audit()).toMatchObject({ status: { executing: false, revokedGeneration: execution.leaseGeneration } })
  await expect(studio.commitModeAHandover(lease)).rejects.toMatchObject({ code: 'STALE_LEASE' })
}, 40000)

it('quarantines a lost confirmation without retrying or admitting a concurrent commit', async () => {
  const { studio, lease, pending, approve, audit, path, pid } = await controlled()
  const canonical = await readFile(path)
  const { nonce } = await pending({ actionCategory: 'type', text: privateText })
  if (!(studio.modeA instanceof InputDesktop)) throw new Error('Missing executor')
  const execute = studio.modeA.execute.bind(studio.modeA)
  let refused: unknown
  const attempts = vi.spyOn(studio.modeA, 'execute').mockImplementationOnce(async (request) => {
    await execute(request)
    try { await studio.commitModeAHandover(lease) } catch (error) { refused = error }
    throw new Error('Confirmation lost')
  })
  expect(await approve(nonce)).toEqual({ ok: false, code: 'OUTCOME_UNKNOWN' })
  expect(await approve(nonce)).toEqual({ ok: false, code: 'EMERGENCY_STOPPED' })
  expect(attempts).toHaveBeenCalledOnce()
  expect(refused).toMatchObject({ code: 'BUSY' })
  const log = await audit()
  expect(log).toMatchObject({ status: { held: false, pending: null, executing: false, emergencyStopped: true } })
  if (!log.ok || !log.entries) throw new Error('Missing input audit')
  expect(log.entries.slice(-2).map(entry => entry.event)).toEqual(['unknown', 'stopped'])
  expect(JSON.stringify(log.entries)).not.toContain(privateText)
  expect(() => process.kill(-pid, 0)).toThrow()
  await expect(studio.commitModeAHandover(lease)).rejects.toMatchObject({ code: 'STALE_LEASE' })
  expect(await readFile(path)).toEqual(canonical)
}, 40000)

it('revokes pending input and tickets, severs the stream and reaps the isolated desktop on Emergency Stop', async () => {
  const { studio, lease, guard, headers, helper, socket, mint, pid, pending, approve, stop } = await controlled()
  const { nonce } = await pending({ actionCategory: 'click', x: 0, y: 0 })
  const ticket = mint()
  const closed = once(socket, 'close')
  expect(await stop()).toMatchObject({ ok: true, status: { held: false, pending: null, executing: false,
    emergencyStopped: true, revokedGeneration: guard.leaseGeneration } })
  await closed
  expect(await approve(nonce)).toEqual({ ok: false, code: 'EMERGENCY_STOPPED' })
  expect(await upgrade(headers.origin, ticket, headers)).toBe(403)
  expect(mint).toThrow('STALE_LEASE')
  expect(() => process.kill(-pid, 0)).toThrow()
  expect(helpersRunning(helper)).toBe(false)
  await expect(studio.modeA.start(lease)).rejects.toMatchObject({ code: 'STALE_LEASE' })
  const next = await studio.abortModeAHandover(lease)
  expect(next.leaseGeneration).toBeGreaterThan(lease.leaseGeneration)
  expect(studio.computerUse.fence(next).emergencyStopped).toBe(false)
}, 40000)

function lostProjectLock(): never { throw new plugin.StudioError('LOCK_LOST') }

it('stops the desktop and clears pending approval after losing the project lock', async () => {
  const { studio, lease, guard, socket, pid, pending, approve, stop } = await controlled()
  const { nonce } = await pending({ actionCategory: 'click', x: 0, y: 0 })
  const closed = once(socket, 'close')
  const teardown = vi.spyOn(studio.modeA, 'stop')
  const lock = vi.spyOn(ProjectLock.prototype, 'check').mockImplementation(lostProjectLock)
  expect(() => studio.lease(lease.sessionId)).toThrow('LOCK_LOST')
  expect(await stop()).toMatchObject({ ok: true, status: { held: false, pending: null,
    emergencyStopped: true, revokedGeneration: guard.leaseGeneration } })
  expect(teardown).toHaveBeenCalledExactlyOnceWith(lease.sessionId)
  await closed
  expect(() => process.kill(-pid, 0)).toThrow()
  lock.mockRestore()
  expect(await approve(nonce)).toEqual({ ok: false, code: 'EMERGENCY_STOPPED' })
}, 40000)

it('quarantines an unknown input outcome even when the project lock fails during execution', async () => {
  const { studio, lease, guard, socket, pid, pending, approve, audit } = await controlled()
  const { nonce } = await pending({ actionCategory: 'hotkey', key: 'Tab' })
  if (!(studio.modeA instanceof InputDesktop)) throw new Error('Missing executor')
  const closed = once(socket, 'close')
  const teardown = vi.spyOn(studio.modeA, 'stop')
  const lock = vi.spyOn(ProjectLock.prototype, 'check')
  vi.spyOn(studio.modeA, 'execute').mockImplementationOnce(async () => {
    lock.mockImplementation(lostProjectLock)
    throw new Error('Confirmation lost')
  })
  expect(await approve(nonce)).toEqual({ ok: false, code: 'OUTCOME_UNKNOWN' })
  expect(() => studio.lease(lease.sessionId)).toThrow('LOCK_LOST')
  expect(studio.computerUse.fence(lease)).toEqual({ emergencyStopped: true, revokedGeneration: guard.leaseGeneration })
  expect(teardown).toHaveBeenCalledExactlyOnceWith(lease.sessionId)
  await closed
  expect(() => process.kill(-pid, 0)).toThrow()
  lock.mockRestore()
  expect(await audit()).toMatchObject({ status: { held: false, executing: false, pending: null } })
  await expect(studio.commitModeAHandover(lease)).rejects.toMatchObject({ code: 'STALE_LEASE' })
}, 40000)

it.each(['stage', 'verifyBase'] as const)('blocks an in-flight commit when Emergency Stop interrupts %s', async (point) => {
  const { studio, lease, path, stop } = await controlled()
  const canonical = await readFile(path)
  const before = await stat(path)
  const publish = vi.spyOn(ProjectLock.prototype, 'publish')
  if (point === 'stage') {
    const stage = vi.spyOn(ProjectLock.prototype, 'stage')
    stage.mockImplementationOnce(async function (this: ProjectLock) {
      stage.mockRestore()
      const staged = await this.stage()
      expect(await stop()).toMatchObject({ ok: true, status: { emergencyStopped: true } })
      return staged
    })
  } else {
    const verify = vi.spyOn(ProjectLock.prototype, 'verifyBase')
    verify.mockImplementationOnce(async function (this: ProjectLock) {
      verify.mockRestore()
      const base = await this.verifyBase()
      expect(JSON.parse(await readFile(path + '.studio.state', 'utf8'))).toMatchObject({ state: 'committing' })
      expect(await stop()).toMatchObject({ ok: true, status: { emergencyStopped: true } })
      return base
    })
  }
  await expect(studio.commitModeAHandover(lease)).rejects.toMatchObject({ code: 'STALE_LEASE' })
  expect(publish).toHaveBeenCalledTimes(point === 'stage' ? 0 : 1)
  expect(studio.computerUse.fence(lease).emergencyStopped).toBe(true)
  expect((await stat(path)).ino).toBe(before.ino)
  expect(await readFile(path)).toEqual(canonical)
  await expect(studio.commitModeAHandover(lease)).rejects.toMatchObject({ code: 'STALE_LEASE' })
  await studio.abortModeAHandover(lease)
}, 40000)

it('blocks a Mode B save at the same publication fence and preserves its draft', async () => {
  const { ctx, workspaceRoot, projectPath, sessionId, control } = await shipped()
  const studio = ctx.gisQgisStudio
  const worker = await studio.open(sessionId, { workspaceRoot, projectPath, python, timeoutMs: 15000, initialRevision: 1 })
  const lease = studio.lease(sessionId)
  const path = join(workspaceRoot, projectPath)
  const before = await readFile(path)
  const { layers } = await worker.inspect()
  await worker.sync(lease.projectRevision, { action: 'visibility', layerId: layers[0]!.layerId, visible: false })
  const publish = vi.spyOn(ProjectLock.prototype, 'publish')
  publish.mockImplementationOnce(async function (this: ProjectLock, ...args) {
    publish.mockRestore()
    expect(await control('emergencyStop', { projectId: lease.projectId, desktopGeneration: lease.leaseGeneration }))
      .toMatchObject({ ok: true, status: { emergencyStopped: true } })
    return this.publish(...args)
  })
  await expect(studio.save(lease)).rejects.toMatchObject({ code: 'STALE_LEASE' })
  expect(await readFile(path)).toEqual(before)
  expect(studio.lease(sessionId).mode).toBe('failed')
  await studio.close(sessionId)
  await studio.open(sessionId, { workspaceRoot, projectPath, python, timeoutMs: 15000, initialRevision: 1 })
  expect((await studio.projectState(sessionId, workspaceRoot)).draftRecovery).toMatchObject({ available: true, stale: false })
}, 40000)

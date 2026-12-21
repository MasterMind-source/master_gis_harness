/**
 * Verify a real Xpra desktop from the repository root.
 * node --import tsx/esm scripts/gis-e2e/verify-mode-a.mjs
 * Exit 2 means the host prerequisites are unavailable. Exit 1 means verification failed.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { lstat, mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { QgisStudio } from '../../packages/gis/qgis-studio/src/index.ts'
import { resolveModeA } from '../../packages/gis/qgis-studio/src/mode-a-probe.ts'
import { decodeXpraPng, firstXpraFrame } from './mode-a-protocol.mjs'

export const ticketTtlMs = 3000

async function get(options) {
  return new Promise((resolve, reject) => {
    const req = request({ agent: false, ...options })
    req.on('error', reject)
    req.on('upgrade', (response, socket) => {
      socket.destroy()
      resolve({ status: response.statusCode })
    })
    req.on('response', async response => {
      try {
        const chunks = []
        let size = 0
        for await (const chunk of response) {
          size += chunk.length
          assert(size <= 2 ** 20, 'Unexpectedly large Xpra HTTP response')
          chunks.push(chunk)
        }
        resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') })
      } catch (error) {
        reject(error)
      }
    })
    req.end()
  })
}

function rejectedUpgrade(origin, ticket, headers, signal) {
  const { host, port, hostname } = new URL(origin)
  return get({ host: hostname, port, path: ticket.url, signal, headers: {
    ...headers, Host: host, Connection: 'Upgrade', Upgrade: 'websocket',
    'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
    'Sec-WebSocket-Protocol': ticket.protocols.join(', '),
  } })
}

function processes() {
  const output = execFileSync('ps', ['-eo', 'pid=,pgid=,args='], {
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL',
  })
  return output.trim().split('\n').map(line => {
    const [, pid, group, args] = /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line) ?? []
    return { pid: Number(pid), group: Number(group), args }
  })
}

async function runningDesktop(scratch, lease, previous) {
  const created = (await readdir(scratch)).filter(name => name.startsWith('qgis-a-') && !previous.includes(name))
  assert.equal(created.length, 1, 'Expected exactly one new private desktop runtime')
  const directory = join(scratch, created[0])
  const endpoint = join(directory, 'runtime', 'desktop.sock')
  assert((await lstat(endpoint)).isSocket(), 'Expected a private Xpra Unix socket')
  const all = processes()
  const supervisor = all.find(({ args }) => args?.includes('/workers/mode_a.py ') && args.includes(lease.privateCopyPath))
  assert(supervisor?.pid && supervisor.group === supervisor.pid, 'Could not find the owned desktop process group')
  const pids = all.filter(({ group }) => group === supervisor.pid).map(({ pid }) => pid)
  assert(pids.length >= 4, 'Expected the supervisor, Xvfb, QGIS and Xpra to be running')
  return { directory, endpoint, pids, group: supervisor.group }
}

async function assertStopped(desktop, lease) {
  assert.throws(() => process.kill(-desktop.group, 0), { code: 'ESRCH' })
  for (const pid of desktop.pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  for (const path of [desktop.endpoint, desktop.directory, lease.privateCopyPath]) {
    await assert.rejects(lstat(path), { code: 'ENOENT' })
  }
  return { processCount: desktop.pids.length, processGroupGone: true, socketRemoved: true, projectCopyRemoved: true }
}

/** Verify gateway admission, a decoded draw, and abort and close on an isolated open project.
 * The caller owns the Studio, the scratch directory used as TMPDIR and the original project.
 * Verification closes the supplied session, including after a failed handshake or interrupted run.
 */
export async function verifyModeADesktop({ studio, sessionId, scratch, python, probe, signal }) {
  assert(probe.available && probe.xpraVersion)
  assert.equal(await realpath(tmpdir()), scratch)
  const peer = { id: 'loopback-owner', principal: { kind: 'owner' }, signal }
  const cookie = 'owner=' + randomBytes(32).toString('base64url')
  const server = createServer()
  const sockets = new Set()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  const unregister = studio.modeA.gateway.register({
    webServer: {
      getOrigin: () => 'http://127.0.0.1:' + server.address().port,
      registerUpgrade({ path, handler }) {
        const upgrade = (req, socket, head) => {
          if (req.url?.split('?')[0] === path) handler(req, socket, head)
          else socket.destroy()
        }
        server.on('upgrade', upgrade)
        return () => server.off('upgrade', upgrade)
      },
    },
    connection: {
      admitConnection(req) {
        return req.headers.cookie === cookie ? { peer, release: async () => {} } : { rejection: 401 }
      },
    },
  })
  try {
    const listening = once(server, 'listening')
    server.listen(0, '127.0.0.1')
    await listening
    const origin = 'http://127.0.0.1:' + server.address().port
    const headers = { origin, cookie }
    const checkUpgrade = async (ticket, expected, requestHeaders = headers) => {
      const response = await rejectedUpgrade(origin, ticket, requestHeaders, AbortSignal.any([signal, AbortSignal.timeout(5000)]))
      assert.equal(response.status, expected, 'Unexpected Mode A ticket admission status')
    }
    const evidence = { xpraVersion: probe.xpraVersion }
    for (const action of ['abort', 'close']) {
      signal.throwIfAborted()
      const previous = await readdir(scratch)
      const lease = await studio.beginModeAHandover(sessionId)
      assert(lease.privateCopyPath)
      assert.deepEqual(await studio.modeA.start(lease), { backend: 'xpra' })
      const desktop = await runningDesktop(scratch, lease, previous)
      const mint = () => studio.modeA.gateway.mint(lease, peer)
      if (action === 'abort') {
        const asset = path => get({ socketPath: desktop.endpoint, path,
          signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) })
        const [page, client] = await Promise.all([asset('/index.html'), asset('/js/Client.js')])
        assert.equal(page.status, 200, 'Xpra did not serve its HTML5 page')
        assert.match(page.body, /xpra/iu)
        assert.equal(client.status, 200, 'Xpra did not serve its HTML5 client script')
        assert.match(client.body, /xpra/iu)
        evidence.html5 = true

        await checkUpgrade(mint(), 401, { origin })
        const expired = mint()
        await delay(Math.max(0, expired.expiresAt - Date.now() + 1), undefined, { signal })
        assert(Date.now() >= expired.expiresAt)
        await checkUpgrade(expired, 403)
      }
      const valid = mint()
      const socket = new WebSocket(new URL(valid.url, origin), { protocols: valid.protocols, headers })
      const closed = new Promise(resolve => socket.addEventListener('close', resolve, { once: true }))
      try {
        await once(socket, 'open', { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) })
        assert.equal(socket.protocol, 'binary')
        if (action === 'abort') {
          await checkUpgrade(valid, 403)
          assert(Date.now() < valid.expiresAt, 'Used ticket expired before replay rejection was observed')
          evidence.firstFrame = await firstXpraFrame(socket, {
            version: probe.xpraVersion, decodeFrame: (bytes, width, height) => decodeXpraPng(python, bytes, width, height),
            signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
          })
        }
        const pending = mint()
        const teardown = action === 'abort' ? studio.abortModeAHandover(lease) : studio.close(sessionId)
        try {
          const [resumed] = await Promise.all([
            teardown,
            (async () => {
              await checkUpgrade(pending, 403)
              assert(Date.now() < pending.expiresAt, 'Revoked ticket expired before rejection was observed')
            })(),
            Promise.race([closed, delay(5000, undefined, { ref: false })
              .then(() => assert.fail('Xpra stream survived teardown'))]),
          ])
          if (action === 'abort') assert.equal(resumed.mode, 'mode_b')
        } finally {
          await teardown
        }
        evidence[action] = await assertStopped(desktop, lease)
      } finally {
        socket.close()
      }
    }
    return { ...evidence, tickets: { ownerRequired: true, expiredRejected: true, replayRejected: true, revokedRejected: true } }
  } finally {
    try {
      await studio.close(sessionId)
    } finally {
      try {
        await unregister()
      } finally {
        const stopped = new Promise(resolve => server.close(() => resolve()))
        for (const socket of sockets) socket.destroy()
        await stopped
      }
    }
  }
}

async function main() {
  const { status: probe } = await resolveModeA()
  if (!probe.available) {
    console.log(JSON.stringify({ outcome: 'pending', probe }))
    process.exitCode = 2
    return
  }
  const controller = new AbortController()
  const abort = () => controller.abort(new Error('Mode A verification interrupted'))
  process.once('SIGINT', abort)
  process.once('SIGTERM', abort)
  const python = process.env.GIS_BACKEND_PYTHON ?? '/usr/bin/python3'
  const root = await mkdtemp(join(await realpath(tmpdir()), 'qgis-verify-'))
  const studio = new QgisStudio({ ticketTtlMs })
  const originalTmp = process.env.TMPDIR
  let evidence
  try {
    const scratch = join(root, 'run')
    const workspace = join(root, 'work')
    const maps = join(workspace, 'maps')
    await mkdir(scratch, { mode: 0o700 })
    await mkdir(maps, { recursive: true, mode: 0o700 })
    process.env.TMPDIR = scratch
    const fixture = fileURLToPath(new URL('../../packages/gis/qgis-studio/tests/project.py', import.meta.url))
    execFileSync(python, ['-I', '-B', fixture, '..'], {
      cwd: maps, timeout: 20_000, killSignal: 'SIGKILL',
      env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: root, TMPDIR: scratch, QT_QPA_PLATFORM: 'offscreen',
        XDG_RUNTIME_DIR: scratch, XDG_CONFIG_HOME: root, XDG_CACHE_HOME: root, XDG_DATA_HOME: root, PROJ_NETWORK: 'OFF' },
    })
    const sessionId = 'verify-xpra'
    await studio.open(sessionId, { workspaceRoot: workspace, projectPath: 'maps/map.qgz', python,
      timeoutMs: 15_000, initialRevision: 1 })
    evidence = await verifyModeADesktop({ studio, sessionId, scratch, python, probe, signal: controller.signal })
  } finally {
    try {
      await studio.dispose()
    } finally {
      if (originalTmp === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = originalTmp
      process.removeListener('SIGINT', abort)
      process.removeListener('SIGTERM', abort)
      await rm(root, { recursive: true, force: true })
    }
  }
  console.log(JSON.stringify({ outcome: 'passed', ...evidence }))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main()
  } catch (error) {
    console.error(error)
    process.exitCode = 1
  }
}

/**
 * Verify an L1_BWRAP QGIS desktop and its read-only QGF1 relay from the repository root.
 * node --import tsx/esm scripts/gis-e2e/verify-mode-a.mjs
 * Exit 2 means the host prerequisites are unavailable. Exit 1 means verification failed.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BrowserAuth } from '../../packages/client/connection/src/browser-auth.ts'
import { QgisStudio } from '../../packages/gis/qgis-studio/src/index.ts'
import { resolveModeA } from '../../packages/gis/qgis-studio/src/mode-a-probe.ts'
import { decodeXpraPng, parseModeAFrame } from './mode-a-protocol.mjs'

export const ticketTtlMs = 3000

function rejectedUpgrade(origin, ticket, headers, signal) {
  const { host, port, hostname } = new URL(origin)
  return new Promise((resolve, reject) => {
    const req = request({ agent: false, host: hostname, port, path: ticket.url, signal, headers: {
      ...headers, Host: host, Connection: 'Upgrade', Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      'Sec-WebSocket-Protocol': ticket.protocols.join(', '),
    } })
    req.on('error', reject)
    req.on('upgrade', (response, socket) => {
      socket.destroy()
      resolve(response.statusCode)
    })
    req.on('response', (response) => {
      response.resume()
      resolve(response.statusCode)
    })
    req.end()
  })
}

async function login(auth, origin, signal) {
  const signedOut = await fetch(origin, { signal })
  await signedOut.body?.cancel()
  assert.equal(signedOut.status, 401, 'The owner page accepted an unauthenticated request')
  const response = await fetch(auth.authenticatedUrl(origin), { signal, redirect: 'manual' })
  await response.body?.cancel()
  assert.equal(response.status, 303, 'Owner login did not redirect')
  assert.equal(response.headers.get('location'), './', 'Login did not remove the token from the URL')
  const cookie = response.headers.get('set-cookie')?.split(';', 1)[0]
  assert(cookie, 'Owner login did not issue a cookie')
  const signedIn = await fetch(origin, { signal, headers: { cookie } })
  await signedIn.body?.cancel()
  assert.equal(signedIn.status, 204, 'The owner cookie did not authorize the page')
  return { origin, cookie }
}

function processes() {
  const output = execFileSync('ps', ['-ww', '-eo', 'pid=,ppid=,pgid=,args='], {
    env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, encoding: 'utf8', timeout: 5000, killSignal: 'SIGKILL',
  })
  return output.trim().split('\n').map((line) => {
    const [, pid, parent, group, args] = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/u.exec(line) ?? []
    return { pid: Number(pid), parent: Number(parent), group: Number(group), args }
  })
}

async function runningDesktop(scratch, lease, previous) {
  const created = (await readdir(scratch)).filter(name => name.startsWith('qgis-a-') && !previous.includes(name))
  assert.equal(created.length, 1, 'Expected exactly one new private desktop runtime')
  const directory = join(scratch, created[0])
  const endpoint = join(directory, 'runtime', 'desktop.sock')
  assert((await lstat(endpoint)).isSocket(), 'Expected a private Xpra Unix socket')
  const all = processes()
  const supervisor = all.find(({ args }) => args?.includes('/desktop_isolation.py ') && args.includes(lease.privateCopyPath))
  assert(supervisor?.pid && supervisor.group === supervisor.pid, 'Could not find the owned desktop process group')
  // Bubblewrap starts a separate session. Include descendants outside the launcher's process group.
  const descendants = [supervisor]
  for (const { pid } of descendants) descendants.push(...all.filter(child => child.parent === pid))
  const worker = descendants.find(({ args }) => /^\/usr\/bin\/python3(?:\.\d+)? -I -B \/app\/mode_a\.py /u.test(args ?? ''))
  const sandbox = descendants.some(({ args }) => args?.startsWith('/usr/bin/bwrap ')
    && ['--unshare-net', '--unshare-pid', '--unshare-ipc', '--clearenv'].every(flag => args.split(' ').includes(flag)))
  assert(worker && sandbox, 'Expected a bubblewrap worker with private namespaces and a cleared environment')
  const status = await readFile('/proc/' + worker.pid + '/status', 'utf8')
  assert.match(status, /^NSpid:\s*\d+[\t ]+\d+/mu, 'The worker did not enter a child PID namespace')
  const helpers = descendants.filter(({ parent }) => parent === worker.pid)
    .flatMap(({ args }) => args?.split(' ').slice(0, 2).map(arg => arg.split('/').at(-1)) ?? [])
  assert(helpers.includes('Xvfb') && (helpers.includes('qgis') || helpers.includes('qgis.bin')) && helpers.includes('xpra'),
    'Expected private Xvfb, QGIS and Xpra processes')
  const pids = descendants.map(({ pid }) => pid)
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

function readFrames(socket, count, signal) {
  let seq = 0
  const frames = []
  const done = Promise.withResolvers()
  const message = ({ data }) => {
    try {
      assert.equal(socket.protocol, 'binary')
      const frame = parseModeAFrame(data, seq)
      seq = frame.seq
      frames.push(frame)
      if (frames.length === count) done.resolve(frames)
    } catch (error) {
      done.reject(error)
    }
  }
  const closed = () => done.reject(new Error('Desktop stream closed before all PNG frames arrived'))
  const aborted = () => done.reject(signal.reason)
  signal.throwIfAborted()
  socket.binaryType = 'arraybuffer'
  socket.addEventListener('message', message)
  socket.addEventListener('close', closed, { once: true })
  socket.addEventListener('error', closed, { once: true })
  signal.addEventListener('abort', aborted, { once: true })
  return done.promise.finally(() => {
    socket.removeEventListener('message', message)
    socket.removeEventListener('close', closed)
    socket.removeEventListener('error', closed)
    signal.removeEventListener('abort', aborted)
  })
}

/** Verify owner login, single-use ticket admission, continuous PNG delivery and teardown.
 * The caller owns the Studio, the scratch directory used as TMPDIR and the original project.
 * Verification closes the supplied session, including after a failed handshake or interrupted run.
 */
export async function verifyModeADesktop({ studio, sessionId, scratch, python, probe, signal }) {
  assert(probe.available && probe.xpraVersion)
  assert.equal(await realpath(tmpdir()), scratch)
  const peer = { id: 'loopback-owner', principal: { kind: 'owner' }, signal }
  const records = new Map()
  const auth = await BrowserAuth.create({}, {
    async modifyRecord(key, mutate) {
      const next = await mutate(records.get(key))
      records.set(key, next)
      return next
    },
  }, 1)
  const server = createServer((req, res) => {
    if (auth.authorizeIndex(req, res)) res.writeHead(204).end()
  })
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
        return auth.isAuthenticated(req) ? { peer, release: async () => {} } : { rejection: 401 }
      },
    },
  })
  try {
    const listening = once(server, 'listening')
    server.listen(0, '127.0.0.1')
    await listening
    const origin = 'http://127.0.0.1:' + server.address().port
    const limit = ms => AbortSignal.any([signal, AbortSignal.timeout(ms)])
    const headers = await login(auth, origin, limit(5000))
    const checkUpgrade = async (ticket, expected, requestHeaders = headers) => {
      const status = await rejectedUpgrade(origin, ticket, requestHeaders, limit(5000))
      assert.equal(status, expected, 'Unexpected Mode A ticket admission status')
    }
    const connect = ticket => new WebSocket(new URL(ticket.url, origin), { protocols: ticket.protocols, headers })
    const evidence = { isolation: 'L1_BWRAP', xpraVersion: probe.xpraVersion, ownerLogin: true }
    for (const action of ['abort', 'close']) {
      signal.throwIfAborted()
      const previous = await readdir(scratch)
      const lease = await studio.beginModeAHandover(sessionId)
      assert(lease.privateCopyPath)
      assert.deepEqual(await studio.modeA.start(lease), { backend: 'xpra' })
      const desktop = await runningDesktop(scratch, lease, previous)
      const mint = () => studio.modeA.gateway.mint(lease, peer)
      if (action === 'abort') await checkUpgrade(mint(), 401, { origin })
      const valid = mint()
      let socket = connect(valid)
      try {
        const checkAdmission = async () => {
          await once(socket, 'open', { signal: limit(5000) })
          assert.equal(socket.protocol, 'binary')
          if (action !== 'abort') return
          await checkUpgrade(valid, 403)
          assert(Date.now() < valid.expiresAt, 'Used ticket expired before replay rejection was observed')
          const secondTab = mint()
          await checkUpgrade(secondTab, 409)
          await checkUpgrade(secondTab, 403)
        }
        // Observe the same stream before and during admission checks. No client messages are sent.
        const [frames] = await Promise.all([readFrames(socket, action === 'abort' ? 2 : 1, limit(25_000)), checkAdmission()])
        const decoded = frames.map(({ png, ...frame }) => ({
          ...frame, ...decodeXpraPng(python, png, frame.width, frame.height),
        }))
        if (action === 'abort') {
          evidence.frames = decoded
          const expired = mint()
          await delay(Math.max(0, expired.expiresAt - Date.now() + 1), undefined, { signal })
          assert(Date.now() >= expired.expiresAt)
          await checkUpgrade(expired, 403)

          assert.equal(socket.readyState, WebSocket.OPEN, 'The first viewer lost its stream while the other ticket expired')
          const relinquished = once(socket, 'close', { signal: limit(5000) })
          socket.close()
          await relinquished
          socket = connect(mint())
          const [replacement] = await readFrames(socket, 1, limit(25_000))
          assert(replacement.seq > frames.at(-1).seq, 'The replacement viewer regressed the desktop sequence')
          evidence.replacementSequence = replacement.seq
        }
        const pending = mint()
        const closed = once(socket, 'close', { signal: limit(5000) })
        const teardown = action === 'abort' ? studio.abortModeAHandover(lease) : studio.close(sessionId)
        try {
          const [resumed] = await Promise.all([
            teardown,
            (async () => {
              await checkUpgrade(pending, 403)
              assert(Date.now() < pending.expiresAt, 'Revoked ticket expired before rejection was observed')
            })(),
            closed,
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
    return { ...evidence, tickets: {
      ownerRequired: true, expiredRejected: true, replayRejected: true, secondTabRejected: true, revokedRejected: true,
    } }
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
    console.log(JSON.stringify({ outcome: 'LIMITED', probe }))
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

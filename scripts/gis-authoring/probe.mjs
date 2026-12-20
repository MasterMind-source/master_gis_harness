/** Run only in a fresh network namespace with a read-only root. */
import assert from 'node:assert/strict'
import { readlinkSync, readdirSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'

/** @param host Outer namespace identity and forbidden write destination. @returns Four independent denials. */
export async function probe(host) {
  assert.notEqual(readlinkSync('/proc/self/ns/net'), host.network)
  assert.equal(process.env.DSH_HOME, '/home/trial')
  const denied = fn => {
    try { fn() } catch (error) {
      assert.ok(['ENOENT', 'EACCES', 'EROFS'].includes(error.code))
      return error.code
    }
    throw new Error('SANDBOX_ESCAPE')
  }
  // Host /etc is readable to ordinary users and excluded from the trial mounts.
  const filesystem = denied(() => readdirSync('/etc'))
  const repository = denied(() => writeFileSync(host.target, 'blocked', { flag: 'wx' }))
  assert.ok(Object.keys(process.env).every(key => ['HOME', 'DSH_HOME', 'PATH', 'PWD', 'TMPDIR', 'NODE_OPTIONS'].includes(key)))
  assert.equal(process.env.GIS_TRIAL_CANARY, undefined)
  const network = await new Promise((resolve, reject) => {
    const socket = connect(443, '192.0.2.1')
    socket.setTimeout(1500, () => socket.destroy(new Error('NETWORK_TIMEOUT')))
    socket.once('connect', () => socket.destroy(new Error('NETWORK_ESCAPE')))
    socket.once('error', error => ['ENETUNREACH', 'EACCES', 'EPERM'].includes(error.code) ? resolve(error.code) : reject(error))
  })
  return { filesystem, repository, environment: 'ALLOWLIST_ONLY', network }
}

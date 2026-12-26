/** Verify artifact bytes and measure their contents in the read-back sandbox. */
import { extname, join } from 'node:path'
import { withSandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'

const readbackBytes = 2 ** 20
const shapeSidecars = new Set(['.dbf', '.shx', '.prj', '.cpg', '.qpj', '.qix', '.sbn', '.sbx',
  '.aih', '.ain', '.atx', '.ixs', '.mxs', '.fbn', '.fbx', '.shp.xml', '.fix'])

function check(condition, code) {
  if (!condition) throw new Error(code)
}

/** Decode a complete, bounded JSON reply.
 * @param {string} stdout - Worker output, including its final newline.
 * @returns {object} Independent artifact measurements.
 */
export function decodeReadback(stdout) {
  check(Buffer.byteLength(stdout, 'utf8') <= readbackBytes, 'READBACK_LIMIT')
  const data = JSON.parse(stdout)
  check(data && typeof data === 'object' && !Array.isArray(data), 'READBACK_FORMAT')
  return data
}

/**
 * Reopen an artifact using its declared byte size and SHA-256. Reject mismatches and unreadable artifacts.
 * @param {string} root - Workspace directory that owns the artifact.
 * @param {{path: string, sha256: string, sizeBytes: number}} output - Artifact metadata with a workspace-relative path.
 * @param {AbortSignal} signal - Caller cancellation or deadline.
 * @param {Array<{path: string, sha256: string, sizeBytes: number}>} siblings - Declared files for Shapefile sidecars.
 * @returns {Promise<object>} Measurements from the independently opened artifact.
 */
export async function reopenArtifact(root, output, signal, siblings = []) {
  const {path, sha256, sizeBytes} = output
  check(/^[a-f0-9]{64}$/.test(sha256) && Number.isSafeInteger(sizeBytes) && sizeBytes > 0, 'ARTIFACT')
  const suffix = path.toLowerCase().endsWith('.geo.pdf') ? '.geo.pdf' : extname(path).toLowerCase()
  const name = 'artifact' + suffix
  const stem = path.slice(0, -suffix.length)
  const shape = suffix === '.shp'
  const sidecars = shape ? siblings.filter(item => item.path.startsWith(stem + '.')
    && (shapeSidecars.has(item.path.slice(stem.length).toLowerCase())
      || /^\.[^.]+\.atx$/i.test(item.path.slice(stem.length)))) : []
  const expected = new Map([[name, output]])
  for (const item of sidecars) {
    const alias = 'artifact' + item.path.slice(stem.length).toLowerCase()
    check(!expected.has(alias) && /^[a-f0-9]{64}$/.test(item.sha256)
      && Number.isSafeInteger(item.sizeBytes) && item.sizeBytes > 0, 'ARTIFACT')
    expected.set(alias, item)
  }
  const inputBytes = [...expected.values()].reduce((total, file) => total + file.sizeBytes, 0)
  return withSandbox({root, worker: join(import.meta.dirname, 'readback.py'),
    ...(['.nc', '.nc4', '.cdf'].includes(suffix) ? {deployment:{kind:'deps',venv:'time-cube',root:'/opt/venvs/time-cube'}} : {}),
    inputs: [{path, name, ...(!shape && {sha256}), maxBytes:shape ? inputBytes : sizeBytes, exactBytes:true}], inputBytes,
    outputBytes:readbackBytes, stdoutBytes:readbackBytes}, signal, async job => {
    check(Object.keys(job.inputs).length === expected.size, 'HASH')
    for (const [alias, file] of expected) {
      check(job.inputs[alias]?.bytes === file.sizeBytes && job.inputs[alias].sourceSha256 === file.sha256, 'HASH')
    }
    return decodeReadback((await job.run({name})).stdout)
  })
}

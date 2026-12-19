/** Verify the signed W2 release and compile only reviewed pack choices. */
import { execFileSync } from 'node:child_process'
import { createHash, createPublicKey, verify } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hostEnv, record, Refusal } from './common.ts'

/** The deployment operator supplies a pinned key separately from releases and a trusted built checkout. */
export interface Release {
  checkout: string
  directory: string
  publicKey: string
}

const inspect = `import sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from business import verify_balanced
verify_balanced(Path(sys.argv[2]))`

const compiler = 'packages/gis/bundle-manifest/compile.mjs'
const opts = { timeout: 30_000, windowsHide: true, stdio: 'pipe', encoding: 'utf8' } as const

/** Selectable pack metadata returned by the launcher list command. */
export type PackOption = {
  id: string
  kind: 'core' | 'extension' | 'flagship' | 'scenario' | 'alias'
  requiresSeparateAuthorization: boolean
}

/**
 * Load selectable packs from the trusted checkout's validated pack definitions.
 * @param checkout - Configured checkout or the checkout containing this launcher.
 * @returns Pack options in compiler order.
 */
export function packOptions(checkout = fileURLToPath(new URL('../../../../', import.meta.url))): PackOption[] {
  try {
    const value: unknown = JSON.parse(execFileSync(process.execPath, [join(checkout, compiler), '--pack-options'],
      { ...opts, env: hostEnv() }))
    if (!Array.isArray(value) || value.length === 0) throw new Refusal('PACK_SET_INVALID')
    const seen = new Set<string>()
    return value.map((item: unknown) => {
      const { id, kind, requiresSeparateAuthorization } = record(item)
      if (typeof id !== 'string' || !/^gis-pack-[a-z0-9-]{1,80}$/u.test(id) || seen.has(id)
        || (kind !== 'core' && kind !== 'extension' && kind !== 'flagship' && kind !== 'scenario' && kind !== 'alias')
        || typeof requiresSeparateAuthorization !== 'boolean'
        || (kind === 'alias' && (id !== 'gis-pack-cartography' || requiresSeparateAuthorization))) {
        throw new Refusal('PACK_SET_INVALID')
      }
      seen.add(id)
      return { id, kind, requiresSeparateAuthorization }
    })
  } catch (error) {
    if (error instanceof Refusal) throw error
    throw new Refusal('CHECK_SBOM_AND_COMPILER')
  }
}

/** Validate the same bytes at both layers, including inner tarball coordinates and ownership.
 * @param release - Local archive directory and independent trust anchor.
 * @param choices - Validated W2 pack identifiers.
 * @param authorize - One launch only.
 * @returns YAML patch and the signed index digest for the audit log.
 */
export function compose(release: Release, choices: string[], authorize: boolean): { patch: string; digest: string } {
  if (choices.includes('gis-pack-geoai-dev') && (!authorize || choices.includes('gis-pack-workbench-all'))) {
    throw new Refusal('DEVELOPER_GRANT_REQUIRED')
  }
  const { directory, checkout } = release
  const key = createPublicKey(readFileSync(release.publicKey))
  const bytes = readFileSync(join(directory, 'sha256.json'))
  if (key.asymmetricKeyType !== 'ed25519' || !verify(null, bytes, key, readFileSync(join(directory, 'sha256.json.sig')))) {
    throw new Refusal('SIGNATURE_INVALID')
  }
  const index = record(JSON.parse(bytes.toString('utf8')))
  const files = readdirSync(directory).filter(file => file.endsWith('.dspack'))
  if (!files.length || files.length !== Object.keys(index).length || choices.some(id => !Object.hasOwn(index, id))) {
    throw new Refusal('PACK_SET_INVALID')
  }
  const snapshot = mkdtempSync(join(tmpdir(), 'gis-verify-'))
  const childOptions = { ...opts, env: hostEnv() }
  try {
    writeFileSync(join(snapshot, 'sha256.json'), bytes)
    for (const file of files) {
      const raw = readFileSync(join(directory, file))
      if (!/^gis-pack-[a-z0-9-]+\.dspack$/u.test(file)
        || createHash('sha256').update(raw).digest('hex') !== index[file.slice(0, -7)]) throw new Refusal('HASH_INVALID')
      writeFileSync(join(snapshot, file), raw, { flag: 'wx' })
    }
    execFileSync(process.platform === 'win32' ? 'python.exe' : 'python3',
      ['-I', '-B', '-c', inspect, join(checkout, 'scripts/gis-pack'), snapshot], childOptions)
    const patch = execFileSync(process.execPath, [join(checkout, compiler),
      '--patch', ...choices, ...authorize ? ['--authorize-geoai-dev'] : []], childOptions)
    return { patch, digest: createHash('sha256').update(bytes).digest('hex') }
  } catch (error) {
    if (error instanceof Refusal) throw error
    throw new Refusal('CHECK_SBOM_AND_COMPILER')
  } finally { rmSync(snapshot, { recursive: true, force: true }) }
}

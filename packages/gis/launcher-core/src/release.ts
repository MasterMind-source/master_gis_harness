/** Offline installer and verifier. Ship this module with the trusted launcher, separately from its input. */
import { execFileSync } from 'node:child_process'
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync,
  realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createPrivateFile, hostEnv, pinWindowsPath, privateDir, privatePrincipal, record, Refusal, trustedPython } from './common.ts'
import { fingerprint, publisher } from './release-pin.ts'

export { trustedPython } from './common.ts'

/** Only a separately selected test entry may use the public fixture key. */
export type Domain = 'release' | 'dev-test'

const fixture = 'MCowBQYDK2VwAyEAj//dWlRcPzxt2z5xEUS4ZtO+8SxqL9PXHfjKUuWtjJ8='

/** Recognize the pinned public keys for installed packs.
 * @param spki - Canonical base64 DER encoding of an Ed25519 public key.
 * @returns Whether the key belongs to either installed pack signing domain.
 */
export function isPackSigningKey(spki: string): boolean {
  return spki === publisher || spki === fixture
}

const manifest = 'gis-release-manifest.v2.json'
const signature = manifest + '.sig'
const required = [
  'apps/cli/lib/bin.js', 'packages/gis/launcher-core/lib/cli.js', 'packages/gis/launcher-core/lib/bridge.js',
  'packages/gis/bundle-manifest/compile.mjs', 'packages/gis/bundle-manifest/packs.mjs',
  'packages/gis/bundle-manifest/profiles.json', 'packages/gis/plugin-catalog/src/catalog.generated.ts',
  'packages/bundle/gis-core/cordis.patch.yml', 'packages/core/agent-loop/lib/index.js',
  'scripts/gis-pack/business.py', 'scripts/gis-pack/probe.py',
]

function hash(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex')
}

function pin(domain: unknown) {
  if (domain !== 'release' && domain !== 'dev-test') throw new Refusal('SIGNATURE_INVALID')
  const der = Buffer.from(domain === 'release' ? publisher : fixture, 'base64')
  if (domain === 'release' && (hash(der) !== fingerprint || der.equals(Buffer.from(fixture, 'base64')))) {
    throw new Refusal('SIGNATURE_INVALID')
  }
  const key = createPublicKey({ key: der, format: 'der', type: 'spki' })
  if (key.asymmetricKeyType !== 'ed25519') throw new Refusal('SIGNATURE_INVALID')
  return { key, keyId: hash(der) }
}

function inside(root: string, path: string) {
  const name = relative(root, path)
  return name !== '..' && !name.startsWith('..' + sep) && !isAbsolute(name)
}

function check(path: string, frozen: boolean, stat = lstatSync(path)) {
  if (stat.isSymbolicLink()) throw new Refusal('UNSAFE_RELEASE')
  if (frozen && ((stat.isFile() && stat.nlink !== 1)
    || (process.platform === 'win32'
      ? stat.isFile() && (stat.mode & 0o222) !== 0
      : (stat.mode & 0o7777) !== (stat.isDirectory() || (stat.mode & 0o111) !== 0 ? 0o500 : 0o400)))) {
    throw new Refusal('UNSAFE_RELEASE')
  }
  return stat
}

function bytes(path: string, frozen: boolean) {
  if (!check(path, frozen).isFile()) throw new Refusal('UNSAFE_RELEASE')
  return readFileSync(path)
}

// The inventory covers every byte and dependency edge. Only relative package links to real directories are portable.
function inventory(root: string, domain: Domain, frozen: boolean, destination?: string) {
  const files: Record<string, string> = Object.create(null) as Record<string, string>
  let version: string | null = null
  function visit(name: string) {
    const path = join(root, name)
    const out = destination && join(destination, name)
    const stat = lstatSync(path)
    if (stat.isSymbolicLink()) {
      if (process.platform === 'win32') throw new Refusal('UNSAFE_RELEASE')
      const link = readlinkSync(path)
      const target = resolve(dirname(path), link)
      if (!/\/node_modules\/(?:@[^/]+\/)?[^/]+$/u.test(name) || isAbsolute(link)
        || !inside(join(root, 'runtime'), target) || relative(dirname(path), target) !== link
        || realpathSync(path) !== target || !lstatSync(join(target, 'package.json')).isFile()) throw new Refusal('UNSAFE_RELEASE')
      files[name] = 'link:' + link.split(sep).join('/')
      if (out) symlinkSync(link, out, 'dir')
      return
    }
    check(path, frozen, stat)
    if (stat.isDirectory()) {
      // The entire payload inherits the exclusive stage's owner-only ACL on Windows.
      if (out) mkdirSync(out, { mode: 0o700 })
      for (const child of readdirSync(path).sort()) {
        if (/[\\:\0]|[. ]$/u.test(child) || /\.(pub|pem|key|pfx|p12)$/iu.test(child)) throw new Refusal('UNSAFE_RELEASE')
        visit(name + '/' + child)
      }
      if (out) chmodSync(out, 0o500)
    } else {
      if (!stat.isFile()) throw new Refusal('UNSAFE_RELEASE')
      const data = readFileSync(path)
      if (/^\s*-----BEGIN (?:[A-Z]+ )?(?:PUBLIC|PRIVATE) KEY-----/u.test(data.subarray(0, 128).toString())) {
        throw new Refusal('UNSAFE_RELEASE')
      }
      if (name === 'runtime/package.json') {
        const label = record(JSON.parse(data.toString('utf8'))).version
        if (typeof label === 'string' && /^[0-9][a-zA-Z0-9.+-]{0,79}$/u.test(label)) version = label
      }
      const executable = process.platform !== 'win32' && (stat.mode & 0o111) !== 0
      files[name] = (executable ? 'x:' : '') + hash(data)
      if (out) {
        writeFileSync(out, data, { flag: 'wx', mode: executable ? 0o500 : 0o400 })
        if (process.platform === 'win32') chmodSync(out, 0o400)
      }
    }
  }
  if (!check(root, frozen).isDirectory() || readdirSync(root).some(name =>
    !['runtime', 'balanced', manifest, signature].includes(name))) throw new Refusal('UNSAFE_RELEASE')
  visit('balanced')
  visit('runtime')
  if (required.some(name => !files['runtime/' + name])) throw new Refusal('INCOMPLETE_RELEASE')
  const index = record(JSON.parse(bytes(join(root, 'balanced/sha256.json'), frozen).toString('utf8')))
  if (!Object.keys(index).length || readdirSync(join(root, 'balanced')).length !== Object.keys(index).length + 1
    || Object.keys(index).some(id => !/^gis-pack-[a-z0-9-]+$/u.test(id)
      || files['balanced/' + id + '.dspack'] !== index[id])) throw new Refusal('HASH_INVALID')
  const runtimePin = files['runtime/packages/gis/sandbox-runner/hardware/release-spki.txt']
  if (runtimePin !== hash(Buffer.from(publisher + '\n'))) throw new Refusal('HASH_INVALID')
  const payload = { format: 'gis-release-manifest.v2', trustDomain: domain, keyId: pin(domain).keyId, files }
  return { index, version, data: Buffer.from(JSON.stringify(payload) + '\n') }
}

/** Produce the canonical signing input from a staged distribution.
 * @param directory - Root containing balanced and runtime.
 * @param domain - Signing build.
 * @returns Exact bytes to sign with the corresponding offline key.
 */
export function signingPayload(directory: string, domain: Domain): Buffer {
  return inventory(realpathSync(directory), domain, false).data
}

function authenticate(root: string, domain: Domain, frozen: boolean) {
  const data = bytes(join(root, manifest), frozen)
  const sig = bytes(join(root, signature), frozen)
  if (!verify(null, data, pin(domain).key, sig)) throw new Refusal('SIGNATURE_INVALID')
  return { data, sig, digest: hash(data) }
}

function validate(root: string, domain: Domain, frozen: boolean) {
  const principal = frozen && process.platform === 'win32' ? privatePrincipal(root, 'directory', 'UNSAFE_RELEASE') : undefined
  const handles = principal && 'sid' in principal ? pinWindowsPath({ path: root, sid: principal.sid, kind: 'release' }) : undefined
  try {
    const { data, digest } = authenticate(root, domain, frozen)
    const actual = inventory(root, domain, frozen)
    if (!actual.data.equals(data)) throw new Refusal('HASH_INVALID')
    return { digest, version: actual.version, index: actual.index, runtime: join(root, 'runtime') }
  } finally { handles?.release() }
}

/** Verify an unpacked distribution without executing any of its contents.
 * @param directory - Staged distribution.
 * @param domain - Explicit signing build. Defaults to production.
 * @returns Signed manifest SHA-256.
 */
export function verifyRelease(directory: string, domain: Domain = 'release'): string {
  return validate(realpathSync(directory), domain, false).digest
}

// Windows directory mode bits do not reflect FILE_ATTRIBUTE_READONLY. Check attributes before any runtime import.
const inspect = `import os, stat, sys
from pathlib import Path
if sys.version_info < (3, 13):
    raise RuntimeError('Python 3.13 or newer required')
if os.name == 'nt':
    pending = [Path(sys.argv[2]).parent]
    while pending:
        path = pending.pop()
        info = path.lstat()
        if stat.S_ISLNK(info.st_mode):
            continue
        if not info.st_file_attributes & stat.FILE_ATTRIBUTE_READONLY:
            raise ValueError('Writable release')
        if stat.S_ISDIR(info.st_mode):
            pending.extend(path.iterdir())
sys.path.insert(0, sys.argv[1])
from business import verify_balanced
verify_balanced(Path(sys.argv[2]), runtime=True)`

function inner(root: string) {
  const runtime = join(root, 'runtime')
  try {
    execFileSync(trustedPython(),
      ['-I', '-B', '-S', '-c', inspect, join(runtime, 'scripts/gis-pack'), join(root, 'balanced')],
      { cwd: runtime, env: { ...hostEnv(), GIS_PACK_NODE: process.execPath }, stdio: 'pipe', timeout: 60_000, windowsHide: true })
  } catch (error) {
    if (error instanceof Refusal) throw error
    throw new Refusal('CHECK_SBOM_AND_COMPILER')
  }
}

function discard(stage: string) {
  function unlock(path: string) {
    if (!lstatSync(path).isDirectory()) return
    chmodSync(path, 0o700)
    for (const child of readdirSync(path)) unlock(join(path, child))
  }
  unlock(stage)
  rmSync(stage, { recursive: true })
}

function freezeFile(path: string, data: Buffer) {
  createPrivateFile(path, data)
  chmodSync(path, 0o400)
}

function checkStore(parent: string) {
  privatePrincipal(parent, 'directory', 'UNSAFE_RELEASE')
  // Node can search ancestors for undeclared and optional imports even with global lookup disabled.
  for (let path = parent; ; path = dirname(path)) {
    if (existsSync(join(path, 'node_modules'))) throw new Refusal('UNSAFE_RELEASE')
    if (dirname(path) === path) break
  }
}

/** Freeze and atomically publish under an operator-owned private store. Failed checks never publish a version.
 * @param source - Unpacked distribution.
 * @param store - Dedicated installation parent outside the distribution and workspaces.
 * @param domain - Trusted build selection.
 * @returns Absolute content-addressed version directory for policy.json.
 */
export function installRelease(source: string, store: string, domain: Domain = 'release'): string {
  const root = realpathSync(source)
  const { data, sig, digest } = authenticate(root, domain, false)
  if (process.platform === 'win32') privateDir(store)
  else mkdirSync(store, { recursive: true, mode: 0o700 })
  const parent = realpathSync(store)
  if (!lstatSync(store).isDirectory() || inside(root, parent)) throw new Refusal('UNSAFE_RELEASE')
  checkStore(parent)
  const version = join(parent, digest)
  if (existsSync(version)) {
    if (!inventory(root, domain, false).data.equals(data)) throw new Refusal('HASH_INVALID')
    openRelease(version, domain)
    return version
  }
  const stage = join(parent, '.install-' + randomUUID())
  privateDir(stage, true)
  try {
    if (!inventory(root, domain, false, stage).data.equals(data)) throw new Refusal('HASH_INVALID')
    freezeFile(join(stage, manifest), data)
    freezeFile(join(stage, signature), sig)
    chmodSync(stage, 0o500)
    validate(stage, domain, true)
    inner(stage)
    renameSync(stage, version)
    return version
  } catch (error) {
    discard(stage)
    throw error
  }
}

/**
 * Authenticate a frozen installation without importing or executing any release code.
 * @param directory - Canonical content-addressed installation.
 * @param domain - Signing domain of the trusted launcher.
 * @param digest - Previously selected manifest hash, if available.
 * @returns Verified inventory and signed package version, or null for an absent version label.
 */
export function inspectRelease(directory: string, domain: Domain, digest?: string): ReturnType<typeof validate> {
  try {
    if (!isAbsolute(directory) || realpathSync(directory) !== directory) throw new Refusal('UNSAFE_RELEASE')
    checkStore(dirname(directory))
    const result = validate(directory, domain, true)
    if (digest !== undefined && result.digest !== digest) throw new Refusal('RELEASE_DIGEST_MISMATCH')
    if (basename(directory) !== result.digest) throw new Refusal('UNSAFE_RELEASE')
    return result
  } catch (error) {
    if (error instanceof Refusal) throw error
    throw new Refusal('CHECK_RELEASE_PATHS')
  }
}

/** Recheck installed bytes before handing paths to any compiler or host process.
 * @param directory - Content-addressed version in the trusted installation store.
 * @param domain - Trusted build selection.
 * @param digest - Selected manifest hash, checked before running any release code.
 * @returns Authenticated runtime, pack index and audit digest.
 */
export function openRelease(directory: string, domain: Domain = 'release', digest?: string): ReturnType<typeof validate> {
  const result = inspectRelease(directory, domain, digest)
  inner(directory)
  return result
}

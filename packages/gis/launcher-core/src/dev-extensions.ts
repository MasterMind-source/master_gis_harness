/** Host custody for one instance's local extension signing key and public trust files. */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, writeFileSync, type Stats } from 'node:fs'
import { join } from 'node:path'
import { assertPrivatePermissions, WindowsPrivatePermissionError } from '@deepseek-ai/dsh-gis-sandbox-runner/hardware'
import { Refusal } from './common.ts'
import { isPackSigningKey } from './release.ts'

const privateFile = 'ed25519-private.pem'
const publicFile = 'ed25519-public.pem'

/** Private Host authoring paths and the public configuration shared by extension consumers. */
export interface DevExtensionStorage {
  readonly root: string
  readonly keyDirectory: string
  readonly keyFingerprint: string
  readonly revocationPath: string
  readonly revocationCheckpointPath: string
  readonly extensions: {
    readonly storeRoot: string
    readonly publicKeyPath: string
    readonly revocationPublicKeyPath: string
    readonly trustDomain: 'local-authoring'
  }
}

function unsafeStorage() {
  return new Refusal('UNSAFE_DEV_EXTENSION_STORAGE')
}

function checkDirectory(path: string) {
  assertPrivatePermissions({ stat: lstatSync(path), kind: 'directory', mode: 0o700, mask: 0o7777,
    owner: 'current', invalid: unsafeStorage })
  if (realpathSync(path) !== path) throw unsafeStorage()
}

function checkFile(path: string, info: Stats) {
  assertPrivatePermissions({ stat: info, kind: 'file', mode: 0o600, mask: 0o7777,
    owner: 'current', invalid: unsafeStorage })
  if (info.nlink !== 1 || realpathSync(path) !== path) throw unsafeStorage()
}

function readKey(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    checkFile(path, info)
    if (info.size > 4096) throw new Refusal('UNSAFE_DEV_EXTENSION_STORAGE')
    return readFileSync(fd, 'utf8')
  } finally { closeSync(fd) }
}

function provision(instanceRoot: string, root: string) {
  const stage = mkdtempSync(join(instanceRoot, '.dev-extensions-'))
  try {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const keys = join(stage, 'keys')
    const store = join(stage, 'store')
    const privatePath = join(keys, privateFile)
    const publicPath = join(stage, publicFile)
    mkdirSync(keys, { mode: 0o700 })
    mkdirSync(store, { mode: 0o700 })
    for (const path of [stage, keys, store]) checkDirectory(path)
    const options = { mode: 0o600, flag: 'wx', flush: true } as const
    writeFileSync(privatePath, privateKey.export({ format: 'pem', type: 'pkcs8' }), options)
    writeFileSync(publicPath, publicKey.export({ format: 'pem', type: 'spki' }), options)
    for (const path of [privatePath, publicPath]) checkFile(path, lstatSync(path))
    try { renameSync(stage, root) }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'EEXIST' && code !== 'ENOTEMPTY') throw error
    }
  } finally { rmSync(stage, { recursive: true, force: true }) }
}

/** Open or atomically provision local authoring storage after the Host verifies the selected release.
 * Revocation files are reserved for the store writer.
 * @param instanceRoot - Existing canonical, owner-only instance directory outside Session workspaces.
 * @param packs - Selections verified against the installed pack index.
 * @param authorized - Explicit developer grant for this launch.
 * @returns Host paths and public consumer settings, or undefined without an authorized developer selection.
 * @throws WINDOWS_PRIVATE_PERMISSION_UNVERIFIED before storage access on Windows.
 * Unsafe or incomplete storage raises UNSAFE_DEV_EXTENSION_STORAGE.
 */
export function initializeDevExtensionStorage(instanceRoot: string, packs: readonly string[],
  authorized: boolean): DevExtensionStorage | undefined {
  if (!authorized || !packs.includes('gis-pack-geoai-dev') || packs.includes('gis-pack-workbench-all')) return
  const root = join(instanceRoot, 'dev-extensions')
  const keyDirectory = join(root, 'keys')
  const storeRoot = join(root, 'store')
  const publicKeyPath = join(root, publicFile)
  const revocationPath = storeRoot + '.revocations.jsonl'
  const revocationCheckpointPath = revocationPath + '.checkpoint'
  try {
    assertPrivatePermissions()
    checkDirectory(instanceRoot)
    if (!lstatSync(root, { throwIfNoEntry: false })) provision(instanceRoot, root)
    for (const path of [root, keyDirectory, storeRoot]) checkDirectory(path)
    const entries = readdirSync(keyDirectory)
    if (entries.length !== 1 || entries[0] !== privateFile) throw new Refusal('UNSAFE_DEV_EXTENSION_STORAGE')
    const pem = readKey(join(keyDirectory, privateFile))
    const privateKey = createPrivateKey(pem)
    const publicKey = createPublicKey(privateKey)
    const spki = publicKey.export({ format: 'der', type: 'spki' })
    if (privateKey.asymmetricKeyType !== 'ed25519' || pem !== privateKey.export({ format: 'pem', type: 'pkcs8' })
      || isPackSigningKey(spki.toString('base64')) || readKey(publicKeyPath) !== publicKey.export({ format: 'pem', type: 'spki' })) {
      throw new Refusal('UNSAFE_DEV_EXTENSION_STORAGE')
    }
    const log = lstatSync(revocationPath, { throwIfNoEntry: false })
    const checkpoint = lstatSync(revocationCheckpointPath, { throwIfNoEntry: false })
    if (log && checkpoint) {
      checkFile(revocationPath, log)
      checkFile(revocationCheckpointPath, checkpoint)
    } else if (log || checkpoint) {
      throw new Refusal('UNSAFE_DEV_EXTENSION_STORAGE')
    }
    return { root, keyDirectory, revocationPath, revocationCheckpointPath,
      keyFingerprint: createHash('sha256').update(spki).digest('hex'),
      extensions: { storeRoot, publicKeyPath, trustDomain: 'local-authoring', revocationPublicKeyPath: publicKeyPath } }
  } catch (error) {
    if (error instanceof Refusal) throw error
    if (error instanceof WindowsPrivatePermissionError) throw new Refusal(error.code)
    throw unsafeStorage()
  }
}

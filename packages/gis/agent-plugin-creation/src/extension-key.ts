/** Local Ed25519 custody in a dedicated Host-only directory. */
import { createPrivateKey, createPublicKey, generateKeyPairSync, type KeyObject } from 'node:crypto'
import { lstat, readdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { ExtensionPublicKey } from './extension-manifest.ts'
import { assertExtensionKeyDomain, extensionFiles } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { fingerprint, ReleaseError } from './integrity.ts'
import {
  checkedDirectory, errno, extensionPython, overlaps, publishEntry, readMetadata, snapshotIO, syncDirectory,
  windowsStorage, withStage, writeNew,
} from './snapshot-fs.ts'

export { assertExtensionKeyDomain }

const privateFile = 'ed25519-private.pem'
const { assertPrivatePermissions, WindowsPrivatePermissionError } = extensionFiles

/** @param directory - Existing dedicated key directory with a trusted parent.
 * @returns The permission-checked local signing key for Host use.
 * @throws WindowsPrivatePermissionError when private key storage cannot be verified on Windows.
 */
export async function readExtensionSigningKey(directory: string): Promise<KeyObject> {
  try {
    const windows = process.platform === 'win32'
    const root = windows ? resolve(directory) : await checkedDirectory(directory)
    if (windows) windowsStorage({ op: 'verify', path: root, kind: 'directory' })
    else assertPrivatePermissions({ stat: await lstat(root), kind: 'directory', mode: 0o700,
      invalid: () => new ReleaseError('KEY_INVALID') })
    const entries = await readdir(root)
    if (entries.length !== 1 || entries[0] !== privateFile) throw new ReleaseError('KEY_INVALID')
    const key = createPrivateKey(await readMetadata(join(root, privateFile), {
      mode: 0o600, ...(windows && { maxBytes: 4096 }),
    }))
    assertExtensionKeyDomain(fingerprint(key, 'private'), 'local-authoring')
    return key
  } catch (error) {
    if (error instanceof WindowsPrivatePermissionError || (error instanceof ReleaseError && error.code === 'KEY_INVALID')) throw error
    throw new ReleaseError('KEY_INVALID', error)
  }
}

function publicIdentity(privateKey: KeyObject): ExtensionPublicKey {
  const key = createPublicKey(privateKey)
  return { trustDomain: 'local-authoring', pem: key.export({ format: 'pem', type: 'spki' }).toString(), fingerprint: fingerprint(key, 'public') }
}

/** Provision or reopen one keypair. Keep the directory outside the store, sources, and sandbox mounts.
 * @param directory - Dedicated key directory. Its parent must already exist and be Host-controlled.
 * @param storeRoot - Extension store reserved for public data.
 * @returns Public SPKI PEM and its SHA-256 fingerprint. An invalid existing key is refused.
 * @throws WindowsPrivatePermissionError before provisioning when private storage cannot be verified on Windows.
 */
export async function initializeExtensionSigningKey(directory: string, storeRoot: string): Promise<ExtensionPublicKey> {
  if (process.platform === 'win32') extensionPython()
  const root = resolve(directory)
  if (overlaps(root, resolve(storeRoot))) throw new ReleaseError('KEY_INVALID')
  const parent = dirname(root)
  return snapshotIO(async () => {
    await checkedDirectory(parent)
    try {
      await lstat(root)
    } catch (error) {
      if (errno(error) !== 'ENOENT') throw error
      await withStage(parent, async (stage) => {
        const { privateKey } = generateKeyPairSync('ed25519')
        await writeNew(join(stage, privateFile), privateKey.export({ type: 'pkcs8', format: 'pem' }), 0o600)
        await syncDirectory(stage)
        try {
          await publishEntry(stage, root)
        } catch (error) {
          if (!['EEXIST', 'ENOTEMPTY'].includes(errno(error) ?? '')) throw error
        }
      })
    }
    return publicIdentity(await readExtensionSigningKey(root))
  })
}

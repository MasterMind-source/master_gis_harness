/** Bind a rule-pack file and its canonical registry index to one immutable digest. */
import { AssetRegistry, AssetSnapshotResolver } from '@deepseek-ai/dsh-gis-asset-registry'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { failure } from './schema.ts'
import { validRulePack } from './rules.ts'

const digestPattern = /^[a-f0-9]{64}$/u
const packPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/u
const filePattern = /^(?:[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}\/)*[A-Za-z0-9_][A-Za-z0-9_.-]{0,90}\.json$/u
const ruleLimit = 64 * 1024

/** Authorized rule selection and the hash confirmed by the host. */
export interface RulePin {
  assetSnapshotDigest: string
  packId: string
  file: string
  sha256: string
  bytes: number
}

/**
 * @param root - Configured registry directory.
 * @param selector - Caller rule-pack and JSON file.
 * @param digest - Required snapshot SHA-256, reconciled with the workflow pin.
 * @param maxBytes - Deployment input limit.
 * @returns Canonical manifest and validated rule bytes for sandbox staging.
 */
export async function pinRules(root: string, selector: { packId: string; file: string }, digest: string, maxBytes: number) {
  if (!digestPattern.test(digest) || !packPattern.test(selector.packId) || selector.file.length > 240
    || !filePattern.test(selector.file)) throw failure('RULESET', 'Select a rule pack, JSON filename and full snapshot SHA-256')
  let snapshot
  let bytes: Buffer
  let pin: RulePin
  try {
    const resolver = await AssetSnapshotResolver.open(root, digest)
    snapshot = await new AssetRegistry(root).verifySnapshot(resolver.assetSnapshotDigest)
    const pack = snapshot.activePacks.find(row => row.kind === 'rule-pack' && row.packId === selector.packId)
    const file = pack?.files.find(row => row.path === selector.file)
    if (snapshot.assetSnapshotDigest !== digest || !file || file.size < 1 || file.size > Math.min(maxBytes, ruleLimit)) {
      throw failure('RULESET', 'The pinned JSON rule file is absent or outside the size limit')
    }
    pin = { assetSnapshotDigest: digest, packId: selector.packId, file: file.path, sha256: file.sha256, bytes: file.size }
    const path = join(root, 'snapshots', digest, 'assets', pin.packId, pin.file)
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await handle.stat()
      const buffer = Buffer.alloc(file.size + 1)
      if (!info.isFile() || info.nlink !== 1 || info.size !== file.size) throw new Error('Rule file identity changed')
      let length = 0
      while (length < buffer.length) {
        const read = await handle.read(buffer, length, buffer.length - length, length)
        if (read.bytesRead === 0) break
        length += read.bytesRead
      }
      bytes = buffer.subarray(0, length)
    } finally {
      await handle.close()
    }
    if (bytes.length !== pin.bytes || createHash('sha256').update(bytes).digest('hex') !== pin.sha256) {
      throw new Error('Rule bytes changed')
    }
  } catch (error) {
    throw Object.assign(new Error('ASSET_SNAPSHOT_DRIFT: Verify the pinned snapshot and selected rule file', { cause: error }),
      { code: 'ASSET_SNAPSHOT_DRIFT' })
  }
  let rules: unknown
  try {
    rules = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes))
  } catch (error) {
    throw Object.assign(new Error('RULESET: Supply a UTF-8 JSON rule pack', { cause: error }), { code: 'RULESET' })
  }
  if (!validRulePack(rules)) throw failure('RULESET', 'Use the supported declarative rule-pack schema')
  return { pin, bytes, index: JSON.stringify(snapshot) + '\n' }
}

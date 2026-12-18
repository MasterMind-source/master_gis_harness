import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import profile from './backend-profile.json' with { type: 'json' }

/** Verified viewer document or a refusal to deliver it. */
export type ViewerDeliveryResult =
  | { ok: true; html: string; sha256: string }
  | { ok: false; code: 'PATH_DENIED' | 'SESSION_DENIED' | 'REVISION_MISMATCH' | 'INPUT_CHANGED' | 'CANCELLED' }

interface Authorization { sessionId: string; sha256: string; identity: BigIntStats }
const ref = /^runs\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/viewer\.html$/u

function unchanged(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.nlink === b.nlink && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}

/** Host-owned grants originate only from successful preparation and publication. */
export class ViewerDelivery {
  private readonly grants = new Map<string, Authorization>()

  constructor(private readonly root: string) {}

  record(artifactRef: string, sessionId: string, sha256: string, identity: BigIntStats) {
    if (!ref.test(artifactRef)) throw new Error('Invalid viewer reference')
    const oldest = this.grants.keys().next().value
    if (this.grants.size >= 1024 && oldest !== undefined) this.grants.delete(oldest)
    this.grants.set(artifactRef, { sessionId, sha256, identity })
  }

  async deliver(sessionId: string, workspaceRoot: string, artifactRef: string, expectedSha256: string,
    signal: AbortSignal): Promise<ViewerDeliveryResult> {
    if (isAborted(signal)) return { ok: false, code: 'CANCELLED' }
    if (workspaceRoot !== this.root || typeof artifactRef !== 'string' || !ref.test(artifactRef)) return { ok: false, code: 'PATH_DENIED' }
    const grant = this.grants.get(artifactRef)
    if (!grant || grant.sessionId !== sessionId) return { ok: false, code: 'SESSION_DENIED' }
    if (grant.sha256 !== expectedSha256) return { ok: false, code: 'REVISION_MISMATCH' }
    const path = join(this.root, artifactRef)
    try {
      if (await realpath(this.root) !== this.root || await realpath(path) !== path) return { ok: false, code: 'PATH_DENIED' }
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const before = await file.stat({ bigint: true })
        if (!before.isFile() || before.nlink !== 1n || before.size > profile.limits.maxViewerBytes
          || !unchanged(grant.identity, before) || await realpath('/proc/self/fd/' + String(file.fd)) !== path) {
          return { ok: false, code: 'INPUT_CHANGED' }
        }
        const bytes = Buffer.alloc(Number(before.size))
        for (let offset = 0; offset < bytes.length;) {
          signal.throwIfAborted()
          const { bytesRead } = await file.read(bytes, offset, Math.min(1024 * 1024, bytes.length - offset), offset)
          if (!bytesRead) return { ok: false, code: 'INPUT_CHANGED' }
          offset += bytesRead
        }
        const digest = createHash('sha256').update(bytes).digest('hex')
        if (digest !== grant.sha256 || !unchanged(before, await file.stat({ bigint: true }))
          || !unchanged(before, await lstat(path, { bigint: true })) || await realpath(path) !== path) {
          return { ok: false, code: 'INPUT_CHANGED' }
        }
        signal.throwIfAborted()
        return { ok: true, html: bytes.toString('utf8'), sha256: digest }
      } finally { await file.close() }
    } catch (_error) {
      return { ok: false, code: isAborted(signal) ? 'CANCELLED' : 'INPUT_CHANGED' }
    }
  }
}

function isAborted(signal: AbortSignal): boolean { return signal.aborted }

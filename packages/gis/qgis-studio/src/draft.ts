/** Durable checkpoints owned by the same project lock as the active Qt worker. */
import { createHash, randomUUID } from 'node:crypto'
import { constants, lstatSync, realpathSync, renameSync, unlinkSync } from 'node:fs'
import { lstat, mkdir, open, realpath, unlink, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { draftIdentity, projectPathSchema, StudioError, wire, type DraftRecovery } from './protocol.ts'

const directory = '.gis-studio-drafts'
const dirFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW
const fileFlags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW
const maxBytes = 13 * 1024 * 1024
const record = draftIdentity.extend({
  version: z.literal(1),
  projectPath: projectPathSchema,
  updatedAt: z.iso.datetime(),
  operationCount: z.int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  checkpoint: wire.checkpoint,
})
type Draft = z.output<typeof record>

function missing(error: unknown) {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

function digest(archive: string) {
  const bytes = Buffer.from(archive, 'base64')
  if (bytes.length > 8 * 1024 * 1024) throw new StudioError('DRAFT_FAILED')
  return createHash('sha256').update(bytes).digest('hex')
}

function fdPath(file: FileHandle) {
  return '/proc/self/fd/' + String(file.fd)
}

/** @internal One bounded draft per approved path, accessed under the canonical project lock. */
export class DraftStore {
  constructor(private readonly root: string, private readonly projectPath: string, private readonly projectId: string,
    private readonly checkLock: () => void) {}

  private async use<T>(create: boolean, operation: (file: string, dir: FileHandle, check: () => void) => Promise<T>) {
    try {
      this.checkLock()
      const root = await open(this.root, dirFlags)
      try {
        if (await realpath(fdPath(root)) !== this.root) throw new StudioError('DRAFT_FAILED')
        const path = join(fdPath(root), directory)
        if (create) {
          try {
            await mkdir(path, { mode: 0o700 })
            await root.sync()
          } catch (error) {
            if (!(typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST')) throw error
          }
        }
        let dir: FileHandle
        try {
          dir = await open(path, dirFlags)
        } catch (error) {
          if (!create && missing(error)) return undefined
          throw error
        }
        try {
          const held = await dir.stat()
          if ((held.mode & 0o077) !== 0 || held.uid !== process.getuid?.()) throw new StudioError('DRAFT_FAILED')
          const check = () => {
            this.checkLock()
            const entry = lstatSync(path)
            if (realpathSync(fdPath(root)) !== this.root || !entry.isDirectory() || entry.dev !== held.dev || entry.ino !== held.ino
              || (entry.mode & 0o077) !== 0 || entry.uid !== held.uid) throw new StudioError('DRAFT_FAILED')
          }
          check()
          return await operation(join(fdPath(dir), this.projectId + '.json'), dir, check)
        } finally { await dir.close() }
      } finally { await root.close() }
    } catch (cause) {
      if (cause instanceof StudioError) throw cause
      throw new StudioError('DRAFT_FAILED', { cause })
    }
  }

  private async entry(path: string) {
    try {
      const info = await lstat(path, { bigint: true })
      if (!info.isFile() || info.nlink !== 1n || info.size > BigInt(maxBytes)
        || (info.mode & 0o077n) !== 0n || Number(info.uid) !== process.getuid?.()) throw new StudioError('DRAFT_FAILED')
      return info
    } catch (error) {
      if (missing(error)) return undefined
      throw error
    }
  }

  /** @returns The verified checkpoint, or undefined when no draft exists. */
  async read() {
    return await this.use(false, async (path, _dir, check) => {
      const before = await this.entry(path)
      if (!before) return undefined
      const file = await open(path, fileFlags)
      try {
        const held = await file.stat({ bigint: true })
        if (held.dev !== before.dev || held.ino !== before.ino || held.ctimeNs !== before.ctimeNs) {
          throw new StudioError('DRAFT_FAILED')
        }
        const bytes = Buffer.alloc(Number(held.size))
        let offset = 0
        while (offset < bytes.length) {
          const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
          if (bytesRead === 0) throw new StudioError('DRAFT_FAILED')
          offset += bytesRead
        }
        if ((await file.stat({ bigint: true })).ctimeNs !== held.ctimeNs) throw new StudioError('DRAFT_FAILED')
        const draft = record.parse(JSON.parse(bytes.toString('utf8')))
        if (draft.projectPath !== this.projectPath || digest(draft.checkpoint.archive) !== draft.sha256) {
          throw new StudioError('DRAFT_FAILED')
        }
        check()
        return draft
      } finally { await file.close() }
    })
  }

  /** @param checkpoint - Successful Qt image of all accepted edits.
   * @param identity - Base digest, revision and active lease for the edit.
   * @param operationCount - Cumulative persistent edits since save or discard.
   */
  async write(checkpoint: Draft['checkpoint'], identity: z.output<typeof draftIdentity>, operationCount: number) {
    const draft = record.parse({ ...identity, version: 1, projectPath: this.projectPath, updatedAt: new Date().toISOString(),
      operationCount, checkpoint, sha256: digest(checkpoint.archive) })
    const bytes = Buffer.from(JSON.stringify(draft) + '\n')
    if (bytes.length > maxBytes) throw new StudioError('DRAFT_FAILED')
    await this.use(true, async (path, dir, check) => {
      const temp = join(fdPath(dir), '.' + randomUUID())
      const file = await open(temp, 'wx', 0o600)
      try {
        try {
          await file.writeFile(bytes)
          await file.sync()
        } finally { await file.close() }
        await this.entry(path)
        check()
        renameSync(temp, path)
        await dir.sync()
      } finally {
        try { await unlink(temp) } catch (error) {
          if (!missing(error)) throw error
        }
      }
    })
  }

  /** Remove the draft directory entry and flush the directory before returning. */
  async clear() {
    await this.use(false, async (path, dir, check) => {
      if (await this.entry(path)) {
        check()
        unlinkSync(path)
        await dir.sync()
      }
    })
  }

  /** @param base - Current saved project digest.
   * @param live - Whether the active worker already has this draft applied.
   * @returns Recoverable or stale draft identity for the owning workspace.
   */
  async status(base: string, live: boolean): Promise<DraftRecovery> {
    const draft = await this.read()
    if (!draft || (live && draft.projectDigest === base)) return { available: false }
    const { projectDigest, revision, lease, updatedAt, operationCount } = draft
    const stale = base !== projectDigest
    return { available: true, stale, projectDigest, revision, lease, updatedAt, operationCount,
      summary: stale ? 'The saved project changed after these edits.' : 'Unsaved Mode B edits are available to recover.' }
  }
}

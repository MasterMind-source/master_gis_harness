/** The Host keeps the flock's open file description across worker exits and project renames. */
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants, fstatSync, lstatSync, renameSync, unlinkSync, type BigIntStats } from 'node:fs'
import { mkdir, open, readdir, realpath, rm, type FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join } from 'node:path'
import { z } from 'zod'
import { DraftStore } from './draft.ts'
import { StudioError } from './protocol.ts'
import type { ProjectBinding } from './worker.ts'
import { approvedProject } from './workspace.ts'

const digest = z.string().regex(/^[a-f0-9]{64}$/u)
const record = z.strictObject({
  projectId: digest, canonicalPath: z.string(), ownerPid: z.int().positive(), sessionId: z.string(),
  leaseGeneration: z.int().positive(), acquiredAt: z.string(),
  state: z.enum(['mode_b', 'handing_over', 'mode_a', 'committing', 'closed']),
  nonce: z.uuid(), baseSha256: digest.nullable(), newSha256: digest.nullable(),
  modeBSave: z.boolean().optional(),
})
type RecordData = z.infer<typeof record>
const maxRecordBytes = 65536
const flags = constants.O_NOFOLLOW | constants.O_NONBLOCK

// flock belongs to the open file description shared with fd 3, not to the short-lived interpreter.
async function acquire(fd: number, binding: ProjectBinding) {
  const code = 'import fcntl,sys\ntry: fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)\nexcept BlockingIOError: sys.exit(2)'
  const child = spawn(binding.python, ['-I', '-B', '-S', '-c', code], {
    stdio: ['ignore', 'ignore', 'ignore', fd], env: { PATH: '/usr/bin:/bin' },
    timeout: binding.timeoutMs, killSignal: 'SIGKILL',
  })
  let failure: Error | undefined
  child.on('error', (error) => { failure = error })
  const status = await new Promise<number | null>(resolve => child.once('close', resolve))
  if (status === 2) throw new StudioError('LOCK_CONFLICT')
  if (failure || status !== 0) throw new StudioError('LOCK_LOST', { cause: failure })
}

async function syncParent(path: string) {
  const dir = await open(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY)
  try { await dir.sync() } finally { await dir.close() }
}

function unchanged(path: string, before: BigIntStats, code: 'CAS_CONFLICT' | 'INVALID_PROJECT' | 'LOCK_LOST'): void {
  try {
    const current = lstatSync(path, { bigint: true })
    if (current.dev !== before.dev || current.ino !== before.ino || current.ctimeNs !== before.ctimeNs) {
      throw new StudioError(code)
    }
  } catch (cause) { throw new StudioError(code, { cause }) }
}

async function snapshot(path: string, code: 'CAS_CONFLICT' | 'INVALID_PROJECT', destination?: string, flush = false) {
  try {
    const file = await open(path, constants.O_RDONLY | flags)
    try {
      const before = await file.stat({ bigint: true })
      if (!before.isFile() || before.nlink !== 1n || await realpath(path) !== path) throw new StudioError(code)
      const hash = createHash('sha256')
      const copy = destination ? await open(destination, 'wx', 0o600) : undefined
      try {
        const chunks: AsyncIterable<Buffer> = file.createReadStream({ autoClose: false })
        for await (const chunk of chunks) {
          hash.update(chunk)
          if (copy) await copy.writeFile(chunk)
        }
        if (copy) {
          const after = await copy.stat({ bigint: true })
          if (after.ino === before.ino || after.nlink !== 1n || after.size !== before.size) throw new StudioError(code)
          await copy.sync()
        }
      } finally { await copy?.close() }
      if (flush) await file.sync()
      unchanged(path, before, code)
      return { sha256: hash.digest('hex'), before }
    } finally { await file.close() }
  } catch (cause) {
    throw new StudioError(code, { cause })
  }
}

function privateDirectory(data: RecordData) {
  return join(tmpdir(), 'qgis-studio-' + data.projectId + '-' + data.nonce)
}

function candidate(data: RecordData) {
  const extension = extname(data.canonicalPath).toLowerCase()
  return join(dirname(data.canonicalPath), '.studio-' + data.projectId + '-' + data.nonce + extension)
}

async function discard(data: RecordData) {
  if (data.baseSha256 === null) return
  await rm(candidate(data), { force: true })
  if (!data.modeBSave) await rm(privateDirectory(data), { recursive: true, force: true })
}

function statePath(canonicalPath: string): string {
  return canonicalPath + '.studio.state'
}

async function previousRecord(anchor: FileHandle, canonicalPath: string, projectId: string): Promise<RecordData | undefined | null> {
  let file: FileHandle
  try {
    file = await open(statePath(canonicalPath), constants.O_RDONLY | flags)
  } catch (error) {
    if (!(typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT')) throw error
    file = anchor
  }
  try {
    const info = await file.stat()
    if (!info.isFile() || info.nlink !== 1) throw new StudioError('LOCK_LOST')
    if (file === anchor && info.size === 0) return undefined
    if (info.size <= maxRecordBytes) {
      const raw = await file.readFile('utf8')
      // A legacy overwrite could leave the previous record's tail after the new record's newline.
      const line = file === anchor ? raw.split('\n', 1)[0] : raw
      if (line) {
        try {
          const parsed = record.safeParse(JSON.parse(line))
          if (parsed.success && parsed.data.canonicalPath === canonicalPath && parsed.data.projectId === projectId) {
            return parsed.data
          }
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error
        }
      }
    }
    console.warn('QGIS Studio could not read the recovery record. Review the saved project and any retained draft.')
    return null
  } finally {
    if (file !== anchor) await file.close()
  }
}

function tempPrefix(projectId: string): string {
  return '.studio-' + projectId + '-'
}

// Only the lock holder can have a pending state write. Candidates use a QGIS extension.
async function cleanTemps(data: RecordData): Promise<void> {
  const dir = dirname(data.canonicalPath)
  const prefix = tempPrefix(data.projectId)
  for (const name of await readdir(dir)) {
    if (!name.startsWith(prefix) || !name.endsWith('.tmp') || !z.uuid().safeParse(name.slice(prefix.length, -4)).success) continue
    const path = join(dir, name)
    const info = lstatSync(path, { throwIfNoEntry: false })
    if (info?.isFile() && info.nlink === 1 && info.uid === process.getuid?.() && (info.mode & 0o077) === 0) unlinkSync(path)
  }
}

/** Persistent generation and write intent for one approved canonical path. Never unlink the lock inode. */
export class ProjectLock {
  private constructor(private readonly file: FileHandle, private data: RecordData,
    private readonly projectPath: string, private readonly stamp: bigint) {}

  /** @param sessionId - Authenticated owner.
   * @param binding - Approved path and interpreter.
   * @param minimumGeneration - Session generation floor after switching projects.
   * @returns An exclusive lease after reconciling any abandoned private copy or interrupted rename.
   */
  static async claim(sessionId: string, binding: ProjectBinding, minimumGeneration = 1): Promise<ProjectLock> {
    const canonicalPath = await approvedProject(binding.workspaceRoot, binding.projectPath)
    const projectId = createHash('sha256').update(canonicalPath).digest('hex')
    const file = await open(canonicalPath + '.studio.lock', constants.O_RDWR | constants.O_CREAT | flags, 0o600)
    try {
      await acquire(file.fd, binding)
      const info = await file.stat({ bigint: true })
      if (!info.isFile() || info.nlink !== 1n) throw new StudioError('LOCK_LOST')
      const previous = await previousRecord(file, canonicalPath, projectId)
      // A damaged counter must not restart the lease sequence at one.
      const generation = previous === null ? Date.now() : (previous?.leaseGeneration ?? 0) + 1
      const data = record.parse({
        projectId, canonicalPath, ownerPid: process.pid, sessionId, nonce: randomUUID(),
        leaseGeneration: Math.max(generation, minimumGeneration), acquiredAt: new Date().toISOString(),
        state: 'mode_b', baseSha256: null, newSha256: null,
      })
      const lock = new ProjectLock(file, data, binding.projectPath, info.ctimeNs)
      lock.check()
      if (previous && previous.baseSha256 !== null) {
        const { sha256: current } = await snapshot(canonicalPath, 'CAS_CONFLICT')
        if (current !== previous.baseSha256 && (previous.state !== 'committing' || current !== previous.newSha256)) {
          throw new StudioError('WRITE_UNKNOWN')
        }
        if (previous.modeBSave && previous.state === 'committing' && current === previous.newSha256) {
          const drafts = new DraftStore(binding.workspaceRoot, binding.projectPath, projectId, () => { lock.check() })
          if ((await drafts.read())?.projectDigest === previous.baseSha256) await drafts.clear()
        }
        await discard(previous)
      }
      await cleanTemps(data)
      await lock.save(data)
      return lock
    } catch (cause) {
      await file.close()
      throw cause instanceof StudioError ? cause : new StudioError('LOCK_LOST', { cause })
    }
  }

  /** Current durable lease identity and digests. */
  get info(): Readonly<RecordData> { return this.data }

  /** Preserve the approved directory depth for workspace-relative desktop layers. */
  get privateCopyPath() { return join(privateDirectory(this.data), 'workspace', this.projectPath) }

  /** Check the locked descriptor against its directory entry, including after canonical replacement. */
  check() {
    try {
      const held = fstatSync(this.file.fd, { bigint: true })
      const actual = lstatSync(this.data.canonicalPath + '.studio.lock', { bigint: true })
      if (!held.isFile() || held.nlink !== 1n || held.dev !== actual.dev || held.ino !== actual.ino
        || held.ctimeNs !== this.stamp) {
        throw new StudioError('LOCK_LOST')
      }
    } catch (cause) { throw new StudioError('LOCK_LOST', { cause }) }
  }

  private async save(data: RecordData): Promise<void> {
    this.check()
    const bytes = Buffer.from(JSON.stringify(record.parse(data)) + '\n')
    if (bytes.length > maxRecordBytes) throw new StudioError('INVALID_INPUT')
    const path = statePath(data.canonicalPath)
    const temp = join(dirname(path), tempPrefix(data.projectId) + randomUUID() + '.tmp')
    const file = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | flags, 0o600)
    let renamed = false
    try {
      await file.writeFile(bytes)
      await file.sync()
      const held = await file.stat({ bigint: true })
      if (held.nlink !== 1n || held.size !== BigInt(bytes.length)) throw new StudioError('LOCK_LOST')
      this.check()
      unchanged(temp, held, 'LOCK_LOST')
      renameSync(temp, path)
      renamed = true
      await syncParent(path)
      this.data = data
    } finally {
      try { await file.close() } finally {
        if (!renamed) await rm(temp, { force: true })
      }
    }
  }

  /** @param baseSha256 - Last clean worker digest.
   * @returns Completion after a distinct, single-link private copy is ready.
   */
  async begin(baseSha256: string) {
    await this.save({ ...this.data, state: 'handing_over', nonce: randomUUID(), baseSha256, modeBSave: false,
      leaseGeneration: this.data.leaseGeneration + 1 })
    await mkdir(privateDirectory(this.data), { mode: 0o700 })
    await mkdir(dirname(this.privateCopyPath), { recursive: true, mode: 0o700 })
    const copy = await snapshot(this.data.canonicalPath, 'CAS_CONFLICT', this.privateCopyPath)
    if (copy.sha256 !== baseSha256) throw new StudioError('CAS_CONFLICT')
    await this.save({ ...this.data, state: 'mode_a' })
  }

  /** @returns A frozen same-directory candidate for validation with canonical relative layer paths. */
  async stage() {
    this.check()
    const path = candidate(this.data)
    const { sha256 } = await snapshot(this.privateCopyPath, 'INVALID_PROJECT', path)
    return { path, sha256 }
  }

  /** @param baseSha256 - Saved version opened by the current Mode B worker.
   * @returns The unused candidate beside the canonical project.
   */
  async prepareModeBSave(baseSha256: string) {
    await this.save({ ...this.data, state: 'handing_over', nonce: randomUUID(), baseSha256, modeBSave: true })
    await this.verifyBase()
    return candidate(this.data)
  }

  /** @param sha256 - Digest verified by the preflight worker.
   * @param modeB - The candidate was written directly by the preview worker.
   * @param checkPublish - Synchronous Project fence for the generation that authorized this publication.
   * @returns Completion after durable replacement. A committing record survives an uncertain outcome.
   */
  async publish(sha256: string, modeB: boolean, checkPublish: () => void) {
    const path = candidate(this.data)
    const staged = await snapshot(path, 'INVALID_PROJECT', undefined, modeB)
    const desktop = modeB ? undefined : await snapshot(this.privateCopyPath, 'INVALID_PROJECT')
    if (staged.sha256 !== sha256 || (desktop && desktop.sha256 !== sha256)) throw new StudioError('INVALID_PROJECT')
    await this.save({ ...this.data, state: 'committing', newSha256: sha256 })
    try {
      const base = await this.verifyBase()
      this.check()
      if (desktop) unchanged(this.privateCopyPath, desktop.before, 'INVALID_PROJECT')
      unchanged(path, staged.before, 'INVALID_PROJECT')
      unchanged(this.data.canonicalPath, base, 'CAS_CONFLICT')
      checkPublish()
    } catch (error) {
      await this.save({ ...this.data, state: modeB ? 'handing_over' : 'mode_a', newSha256: null })
      throw error
    }
    // No asynchronous work between the final identity checks and replacement.
    renameSync(path, this.data.canonicalPath)
    await syncParent(this.data.canonicalPath)
  }

  /** @returns Completion only if the canonical file still matches the handover digest. */
  async verifyBase() {
    this.check()
    const base = await snapshot(this.data.canonicalPath, 'CAS_CONFLICT')
    if (base.sha256 !== this.data.baseSha256) throw new StudioError('CAS_CONFLICT')
    return base.before
  }

  /** @returns Completion after removing the unpublished validation file. */
  async unstage() { await rm(candidate(this.data), { force: true }) }

  /** @param retireGeneration - Advance past a stopped desktop after explicit discard.
   * @returns Completion after private files are removed and Mode B ownership is durable.
   */
  async finish(retireGeneration = false) {
    await discard(this.data)
    await this.save({ ...this.data, state: 'mode_b', baseSha256: null, newSha256: null, modeBSave: undefined,
      leaseGeneration: this.data.leaseGeneration + Number(retireGeneration) })
  }

  /** @returns Descriptor release after cleanup. Preserve unresolved publication intent for the next owner. */
  async close() {
    try {
      await discard(this.data)
      if (this.data.state !== 'committing') {
        await this.save({ ...this.data, state: 'closed', baseSha256: null, newSha256: null, modeBSave: undefined })
      }
    } finally { await this.file.close() }
  }
}

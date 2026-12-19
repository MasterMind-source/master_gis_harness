/** One Session's serialized ownership transitions. Worker references retain the admission check. */
import { relative } from 'node:path'
import { ProjectLock } from './lock.ts'
import { StudioError } from './protocol.ts'
import { handover, ModeBWorker, type ProjectBinding } from './worker.ts'

/** Ticket identity. Only the owning Session may complete this exact generation. */
export interface LeaseKey {
  readonly projectId: string
  readonly sessionId: string
  readonly leaseGeneration: number
}

/** Only mode_a grants desktop access. Transitions and failures revoke that access immediately. */
export interface ProjectLease extends LeaseKey {
  readonly mode: 'mode_b' | 'handing_over' | 'mode_a' | 'committing' | 'aborting' | 'failed' | 'closed'
  readonly privateCopyPath: string | null
  readonly baseSha256: string | null
  readonly projectRevision: number
}

/** @internal Project lifetime owned by QgisStudio. */
export class Project {
  readonly worker: ModeBWorker
  private lock?: ProjectLock
  private mode: ProjectLease['mode'] = 'mode_b'
  private pending: Promise<void> | undefined
  private closing?: Promise<void>

  constructor(readonly sessionId: string, readonly binding: ProjectBinding,
    private readonly notify: (lease: ProjectLease) => void, private readonly stopDesktop: () => Promise<void>) {
    this.worker = new ModeBWorker(binding, () => {
      if (this.closing) throw new StudioError('CLOSED')
      if (this.pending || this.mode !== 'mode_b') throw new StudioError('MODE_CONFLICT')
      this.owned().check()
    })
  }

  private owned() {
    if (!this.lock) throw new StudioError('CLOSED')
    return this.lock
  }

  private snapshot(): ProjectLease {
    const lock = this.owned()
    const { projectId, leaseGeneration, baseSha256 } = lock.info
    const mode = this.closing ? 'closed' : this.mode
    return Object.freeze({ projectId, sessionId: this.sessionId, leaseGeneration, mode, baseSha256,
      privateCopyPath: mode === 'mode_a' ? lock.privateCopyPath : null, projectRevision: this.worker.projectRevision })
  }

  /** Current Host metadata. Stale descriptors cannot authorize tickets. */
  get lease() {
    if (this.closing) throw new StudioError('CLOSED')
    if (this.mode === 'mode_b' || this.mode === 'mode_a') this.owned().check()
    return this.snapshot()
  }

  private transition(mode: ProjectLease['mode']) {
    this.mode = mode
    if (!this.closing) this.notify(this.snapshot())
  }

  private ensureOpen() {
    if (this.closing) throw new StudioError('CLOSED')
  }

  private async run<T>(operation: () => Promise<T>) {
    if (this.closing) throw new StudioError('CLOSED')
    if (this.pending) throw new StudioError('BUSY')
    const settled = Promise.withResolvers<void>()
    this.pending = settled.promise
    try {
      const result = await operation()
      this.ensureOpen()
      return result
    } catch (cause) {
      if (cause instanceof StudioError) throw cause
      throw new StudioError('HANDOVER_FAILED', { cause })
    } finally {
      this.pending = undefined
      settled.resolve()
    }
  }

  /** @returns An initialized worker under an exclusive Host lock. */
  open() {
    return this.run(async () => {
      this.lock = await ProjectLock.claim(this.sessionId, this.binding)
      await this.worker[handover](false)
      this.transition('mode_b')
      return this.worker
    })
  }

  /** @returns Desktop metadata only after all previously accepted edits have settled. */
  begin() {
    return this.run(async () => {
      if (this.mode !== 'mode_b') throw new StudioError('MODE_CONFLICT')
      const lock = this.owned()
      this.transition('handing_over')
      try {
        const project = await this.worker[handover](false)
        if (project.dirty) throw new StudioError('DIRTY_PROJECT')
        await lock.begin(project.sha256)
        this.transition('mode_a')
        return this.snapshot()
      } catch (error) {
        this.transition(error instanceof StudioError && error.code === 'DIRTY_PROJECT' ? 'mode_b' : 'failed')
        throw error
      }
    })
  }

  private active(key: LeaseKey) {
    const lock = this.owned()
    if (this.mode !== 'mode_a' || key.sessionId !== this.sessionId || key.projectId !== lock.info.projectId
      || key.leaseGeneration !== lock.info.leaseGeneration) throw new StudioError('STALE_LEASE')
    return lock
  }

  private async validate(path: string, sha256: string) {
    const probe = new ModeBWorker({ ...this.binding, projectPath: relative(this.binding.workspaceRoot, path) })
    try {
      const result = await probe.inspect()
      if (result.project.sha256 !== sha256) throw new StudioError('INVALID_PROJECT')
    } catch (cause) {
      throw new StudioError('INVALID_PROJECT', { cause })
    } finally { await probe.close() }
  }

  /** @param key - Current desktop ticket identity.
   * @returns The new saved digest and the revision of the reloaded worker.
   */
  commit(key: LeaseKey) {
    return this.run(async () => {
      const lock = this.active(key)
      this.transition('committing')
      try {
        await this.stopDesktop()
        const { path, sha256 } = await lock.stage()
        await this.validate(path, sha256)
        this.ensureOpen()
        await lock.publish(sha256)
        const project = await this.worker[handover](true)
        if (project.sha256 !== sha256) throw new StudioError('WRITE_UNKNOWN')
        await lock.finish()
        this.transition('mode_b')
        return { ...this.snapshot(), newSha256: sha256 }
      } catch (cause) {
        if (lock.info.state === 'committing') {
          this.transition('failed')
          throw new StudioError('WRITE_UNKNOWN', { cause })
        }
        try { await lock.unstage() } catch (error) {
          this.transition('failed')
          throw new StudioError('HANDOVER_FAILED', { cause: new AggregateError([cause, error]) })
        }
        this.transition(cause instanceof StudioError && ['INVALID_PROJECT', 'CAS_CONFLICT'].includes(cause.code)
          ? 'mode_a' : 'failed')
        throw cause
      }
    })
  }

  /** @param key - Current desktop ticket identity.
   * @returns Mode B metadata only if canonical integrity and worker state agree.
   */
  abort(key: LeaseKey) {
    return this.run(async () => {
      const lock = this.active(key)
      this.transition('aborting')
      try {
        await this.stopDesktop()
        try {
          await lock.verifyBase()
          const project = await this.worker[handover](true)
          if (project.sha256 !== lock.info.baseSha256) throw new StudioError('CAS_CONFLICT')
        } finally { await lock.finish() }
        this.transition('mode_b')
        return this.snapshot()
      } catch (error) {
        this.transition('failed')
        throw error
      }
    })
  }

  /** @returns Completion after in-flight publication, child teardown and lock release. */
  close() {
    if (!this.closing) {
      const pending = this.pending
      this.closing = Promise.resolve().then(async () => {
        await pending
        try { await this.stopDesktop() } finally {
          try { await this.worker.close() } finally { await this.lock?.close() }
        }
      })
      if (this.lock) this.notify(this.snapshot())
    }
    return this.closing
  }
}

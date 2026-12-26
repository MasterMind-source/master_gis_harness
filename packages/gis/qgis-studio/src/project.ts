/** One Session's serialized ownership transitions. Worker references retain the admission check. */
import { basename, relative } from 'node:path'
import type { z } from 'zod'
import type { ComputerUseHost } from './computer-use-host.ts'
import { DraftStore } from './draft.ts'
import { ProjectLock } from './lock.ts'
import { StudioError, type draftGuard, type draftIdentity, type wire } from './protocol.ts'
import { handover, modeBControl, ModeBWorker, type ProjectBinding } from './worker.ts'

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
  private drafts?: DraftStore
  private mode: ProjectLease['mode'] = 'mode_b'
  private pending: Promise<void> | undefined
  private closing?: Promise<void>
  private retired = false

  constructor(readonly sessionId: string, readonly binding: ProjectBinding,
    private readonly notify: (lease: ProjectLease) => void, private readonly stopDesktop: () => Promise<void>,
    private readonly minimumGeneration: number, private readonly computerUse: Pick<ComputerUseHost, 'fence' | 'checkPublish'>) {
    this.worker = new ModeBWorker(binding, () => {
      if (this.retired) throw new StudioError('STALE_LEASE')
      if (this.closing) throw new StudioError('CLOSED')
      if (this.pending || this.mode !== 'mode_b') throw new StudioError('MODE_CONFLICT')
      this.owned().check()
    }, {
      prepare: async (projectDigest, live) => {
        const store = this.draftStore()
        const draft = await store.read()
        if (draft && (!live || draft.projectDigest !== projectDigest)) throw new StudioError('DRAFT_PENDING')
        const lease = this.owned().info.leaseGeneration
        return async (checkpoint, revision) => {
          await store.write(checkpoint, { projectDigest, revision, lease }, (draft?.operationCount ?? 0) + 1)
        }
      },
    })
  }

  private owned() {
    if (!this.lock) throw new StudioError('CLOSED')
    return this.lock
  }

  private draftStore() {
    if (!this.drafts) throw new StudioError('CLOSED')
    return this.drafts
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

  /** Last acquired generation, including during teardown. */
  get generation() { return this.lock?.info.leaseGeneration ?? 0 }

  private transition(mode: ProjectLease['mode']) {
    this.mode = mode
    if (!this.closing) this.notify(this.snapshot())
  }

  private ensureOpen() {
    if (this.closing) throw new StudioError('CLOSED')
  }

  // Capture the Studio-owned generation after the normal transition has revoked its controller.
  private publicationGuard() {
    const key = this.snapshot()
    const { revokedGeneration } = this.computerUse.fence(key)
    return () => {
      this.ensureOpen()
      this.computerUse.checkPublish(key)
      if (this.computerUse.fence(key).revokedGeneration !== revokedGeneration) throw new StudioError('STALE_LEASE')
    }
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
      const lock = await ProjectLock.claim(this.sessionId, this.binding, this.minimumGeneration)
      this.lock = lock
      this.drafts = new DraftStore(this.binding.workspaceRoot, this.binding.projectPath, lock.info.projectId, () => { lock.check() })
      const draft = await this.draftStore().read()
      if (draft) this.worker[modeBControl]().revisionFloor(draft.revision + 1)
      await this.worker[handover](false)
      this.transition('mode_b')
      return this.worker
    })
  }

  /** @returns Desktop metadata only after all previously accepted edits have settled. */
  begin() {
    return this.run(async () => {
      if (this.mode !== 'mode_b') throw new StudioError('MODE_CONFLICT')
      if (/\.qgs$/iu.test(this.binding.projectPath)) throw new StudioError('MODE_A_UNAVAILABLE')
      const lock = this.owned()
      this.transition('handing_over')
      try {
        const { project } = await this.worker[handover](false)
        if (project.dirty) throw new StudioError('DIRTY_PROJECT')
        if ((await this.draftStore().status(project.sha256, false)).available) throw new StudioError('DRAFT_PENDING')
        await lock.begin(project.sha256)
        this.transition('mode_a')
        return this.snapshot()
      } catch (error) {
        this.transition(error instanceof StudioError && ['DIRTY_PROJECT', 'DRAFT_PENDING', 'DRAFT_FAILED'].includes(error.code)
          ? 'mode_b' : 'failed')
        throw error
      }
    })
  }

  /** @param key - Identity from the currently opened project. */
  checkLease(key: LeaseKey) {
    const lock = this.owned()
    if (this.closing || key.sessionId !== this.sessionId || key.projectId !== lock.info.projectId
      || key.leaseGeneration !== lock.info.leaseGeneration) throw new StudioError('STALE_LEASE')
    if (!this.pending) lock.check()
    return lock
  }

  private active(key: LeaseKey) {
    const lock = this.checkLease(key)
    if (this.mode !== 'mode_a') throw new StudioError('STALE_LEASE')
    return lock
  }

  private modeB(key?: LeaseKey) {
    const lock = key ? this.checkLease(key) : this.owned()
    if (this.mode !== 'mode_b') throw new StudioError('MODE_CONFLICT')
    return lock
  }

  /** @returns Current saved/in-memory project state and the available recovery prompt. */
  state() {
    return this.run(async () => {
      this.modeB()
      const state = await this.worker[modeBControl]().inspect()
      const draftRecovery = await this.draftStore().status(state.project.sha256, this.worker[modeBControl]().draftApplied)
      return { state, draftRecovery, lease: this.snapshot() }
    })
  }

  /** @param key - Currently open Mode B project.
   * @param guard - Optional identity from the last recovery prompt.
   * @param view - Canvas dimensions and extent, or all layers at the default dimensions.
   * @returns Recovered live state and its rendered canvas.
   */
  recoverDraft(key: LeaseKey, guard: z.output<typeof draftGuard>, view?: z.input<typeof wire.view>) {
    return this.run(async () => {
      this.modeB(key)
      const control = this.worker[modeBControl]()
      const current = await control.inspect()
      const draft = await this.draftStore().read()
      if (!draft || current.project.dirty) throw new StudioError('INVALID_INPUT')
      if (draft.projectDigest !== current.project.sha256) throw new StudioError('DRAFT_STALE')
      if ((guard.revision !== undefined && guard.revision !== draft.revision) || (guard.lease !== undefined && guard.lease !== draft.lease)
        || (guard.projectDigest !== undefined && guard.projectDigest !== draft.projectDigest)) throw new StudioError('STALE')
      const state = await control.restore(draft.checkpoint, current.project.revision)
      try {
        await this.draftStore().write(draft.checkpoint, {
          projectDigest: draft.projectDigest, revision: state.project.revision, lease: key.leaseGeneration,
        }, draft.operationCount)
      } catch (error) {
        await this.worker[handover](true)
        throw error
      }
      const preview = await control.preview(view, state.project.revision)
      return { state, lease: this.snapshot(), preview, draftRecovery: { available: false } as const }
    })
  }

  /** @param key - Currently open Mode B project.
   * @param expected - Checkpoint selected for removal, including its original lease.
   * @param projectRevision - Live revision at the time of selection.
   * @returns Saved state after discarding the matching checkpoint and any corresponding live changes.
   */
  discardDraft(key: LeaseKey, expected: z.output<typeof draftIdentity>, projectRevision: number): Promise<{
    state: z.output<typeof wire.snapshot>
    lease: ProjectLease
    draftRecovery: { readonly available: false }
  }> {
    const { projectDigest, revision, lease } = expected
    return this.run(async () => {
      this.modeB(key)
      // Inspect drains accepted edits, including their checkpoint writes, while run blocks new edits.
      let state = await this.worker[modeBControl]().inspect()
      const store = this.draftStore()
      const draft = await store.read()
      if (!draft || draft.projectDigest !== projectDigest || draft.revision !== revision || draft.lease !== lease
        || state.project.revision !== projectRevision || this.worker.projectRevision !== projectRevision) {
        throw new StudioError('STALE')
      }
      if (state.project.dirty) state = await this.worker[handover](true)
      await store.clear()
      return { state, lease: this.snapshot(), draftRecovery: { available: false } as const }
    })
  }

  /** @param key - Currently open Mode B project.
   * @param revision - Optional live revision to save.
   * @returns Clean state after atomic publication and draft removal.
   */
  save(key: LeaseKey, revision?: number) {
    return this.run(async () => {
      const lock = this.modeB(key)
      const control = this.worker[modeBControl]()
      let state = await control.inspect()
      if (revision !== undefined && state.project.revision !== revision) throw new StudioError('STALE')
      if (state.project.dirty) {
        const draft = await this.draftStore().read()
        if (!draft || draft.projectDigest !== state.project.sha256) throw new StudioError('DRAFT_FAILED')
        this.transition('committing')
        try {
          const checkPublish = this.publicationGuard()
          const path = await lock.prepareModeBSave(state.project.sha256)
          const staged = await control.stage(basename(path), state.project.revision)
          checkPublish()
          await lock.publish(staged.sha256, true, checkPublish)
          state = await this.worker[handover](true)
          if (state.project.sha256 !== staged.sha256) throw new StudioError('WRITE_UNKNOWN')
          checkPublish()
          await this.draftStore().clear()
          await lock.finish()
          this.transition('mode_b')
        } catch (cause) {
          if (lock.info.state === 'committing') {
            this.transition('failed')
            throw new StudioError('WRITE_UNKNOWN', { cause })
          }
          try { await lock.finish() } catch (error) {
            this.transition('failed')
            throw new StudioError('SAVE_FAILED', { cause: new AggregateError([cause, error]) })
          }
          this.transition(this.computerUse.fence(this.snapshot()).emergencyStopped ? 'failed' : 'mode_b')
          throw cause
        }
      } else if ((await this.draftStore().status(state.project.sha256, false)).available) {
        throw new StudioError('DRAFT_PENDING')
      }
      return { state, lease: this.snapshot(), draftRecovery: { available: false } as const, newSha256: state.project.sha256 }
    })
  }

  /** @param key - Lease being replaced.
   * @returns Completion after accepted requests settle and the old worker exits.
   */
  retire(key: LeaseKey) {
    this.modeB(key)
    if (this.pending) throw new StudioError('BUSY')
    this.retired = true
    return this.close(true)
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
        const checkPublish = this.publicationGuard()
        await this.stopDesktop()
        checkPublish()
        const { path, sha256 } = await lock.stage()
        await this.validate(path, sha256)
        checkPublish()
        await lock.publish(sha256, false, checkPublish)
        const { project } = await this.worker[handover](true)
        if (project.sha256 !== sha256) throw new StudioError('WRITE_UNKNOWN')
        checkPublish()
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
        this.transition(cause instanceof StudioError && ['INVALID_PROJECT', 'CAS_CONFLICT', 'STALE_LEASE'].includes(cause.code)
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
          const { project } = await this.worker[handover](true)
          if (project.sha256 !== lock.info.baseSha256) throw new StudioError('CAS_CONFLICT')
        } finally { await lock.finish(this.computerUse.fence(this.snapshot()).emergencyStopped) }
        this.transition('mode_b')
        return this.snapshot()
      } catch (error) {
        this.transition('failed')
        throw error
      }
    })
  }

  /** @param drain - Let accepted worker commands settle before child teardown.
   * @returns Completion after in-flight publication, child teardown and lock release.
   */
  close(drain = false) {
    if (!this.closing) {
      const pending = this.pending
      this.closing = Promise.resolve().then(async () => {
        await pending
        try { await this.stopDesktop() } finally {
          try { await this.worker.close(drain) } finally { await this.lock?.close() }
        }
      })
      if (this.lock) this.notify(this.snapshot())
    }
    return this.closing
  }
}

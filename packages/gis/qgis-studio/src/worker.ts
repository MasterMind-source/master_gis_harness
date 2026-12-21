/** Serialized transport for a persistent, isolated Qt main thread. */
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { isRegistryRoot, resolveQgisAssets } from './assets.ts'
import { projectPathSchema, StudioError, wire, type FrameKey } from './protocol.ts'

/** Host-approved workspace and documents. Only asset IDs cross the model tool interface. */
export interface ProjectBinding {
  workspaceRoot: string
  projectPath: string
  python: string
  timeoutMs: number
  initialRevision: number
  /** Canonical active registry root for runtime QML and QPT selection. */
  registryRoot?: string | undefined
  assets?: Readonly<Record<string, z.input<typeof wire.document>>>
}

type DisplayedFrame = FrameKey & z.output<typeof wire.frame> & { selection: z.output<typeof wire.selection> | null }
type RenderedFrame = FrameKey & Omit<z.output<typeof wire.frame>, 'png'> & { png: Buffer }
type Checkpoint = z.output<typeof wire.checkpoint>

interface DraftWriter {
  prepare(base: string, live: boolean): Promise<(checkpoint: Checkpoint, revision: number) => Promise<void>>
}

interface RequestOptions {
  expected?: number
  recovering?: boolean
  internal?: boolean
  mutates?: boolean
  persist?: boolean
}

const approval = z.strictObject({ path: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/u) })
const script = join(import.meta.dirname, '../workers/mode_b.py')

async function launch(binding: ProjectBinding, lost: (cause?: unknown) => void) {
  const dir = await mkdtemp(join(tmpdir(), 'qgis-studio-'))
  const cleanup = () => rm(dir, { recursive: true, force: true })
  try {
    const env = {
      PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', HOME: dir, TMPDIR: dir, QT_QPA_PLATFORM: 'offscreen',
      XDG_CONFIG_HOME: join(dir, 'config'), XDG_CACHE_HOME: join(dir, 'cache'), XDG_DATA_HOME: join(dir, 'data'),
      XDG_RUNTIME_DIR: join(dir, 'runtime'), QGIS_CUSTOM_CONFIG_PATH: join(dir, 'profile'),
      OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1', GDAL_NUM_THREADS: '1', PROJ_NETWORK: 'OFF',
    }
    for (const path of [env.XDG_RUNTIME_DIR, env.QGIS_CUSTOM_CONFIG_PATH]) await mkdir(path, { mode: 0o700 })
    const child = spawn(binding.python, ['-I', '-B', '-u', script, binding.workspaceRoot, binding.projectPath],
      { cwd: dir, env, stdio: ['pipe', 'pipe', 'ignore'] })
    let pending: PromiseWithResolvers<string> | undefined
    let stopped = false
    let line = ''
    function fail(cause?: unknown) {
      if (stopped) return
      stopped = true
      lost(cause)
      pending?.reject(new StudioError('CRASH', { cause }))
      child.kill('SIGKILL')
    }
    child.on('error', fail)
    child.stdin.on('error', fail)
    child.stdout.on('error', fail)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      line += chunk
      if (!pending || line.length > 96 * 1024 * 1024) {
        fail()
        return
      }
      if (!line.endsWith('\n')) return
      pending.resolve(line)
      pending = undefined
      line = ''
    })
    const closed = new Promise<void>(resolve => child.once('close', () => {
      fail()
      resolve()
    })).then(cleanup)
    // Disposal observes cleanup failures even when the process exited while idle.
    void closed.catch(() => undefined)
    return {
      pid: child.pid,
      closed,
      fail,
      async stop() {
        if (!stopped) {
          stopped = true
          pending?.reject(new StudioError('CLOSED'))
          child.stdin.end()
        }
        const timer = setTimeout(() => child.kill('SIGKILL'), binding.timeoutMs)
        try { await closed } finally { clearTimeout(timer) }
      },
      async send(message: string) {
        if (stopped) throw new StudioError('CRASH')
        pending = Promise.withResolvers<string>()
        const reply = pending.promise
        const timer = setTimeout(fail, binding.timeoutMs)
        try {
          child.stdin.write(message + '\n')
          return wire.response.parse(JSON.parse(await reply))
        } finally { clearTimeout(timer) }
      },
    }
  } catch (error) {
    await cleanup()
    throw new StudioError('CRASH', { cause: error })
  }
}

/** Internal control of the request queue while public admission is suspended. */
export const handover = Symbol('handover')

/** Internal operations that require the Project to suspend admission. */
export const modeBControl = Symbol('mode-b-control')

/** A lost process invalidates live revisions. It reloads the saved file before offering recovery. */
export class ModeBWorker {
  private connection?: Awaited<ReturnType<typeof launch>>
  private tail = Promise.resolve()
  private stopped = false
  private disconnected = true
  private armed = false
  private draining = false
  private draftApplied = false
  private loadedDigest: string | undefined
  private reloadError: StudioError | undefined
  private sequence = 0
  private latestFrame = 0
  private displayed?: DisplayedFrame
  private revision: number
  private readonly binding: ProjectBinding
  private readonly assets = new Map<string, z.output<typeof wire.document>>()

  constructor(binding: ProjectBinding, private readonly admit?: () => void, private readonly drafts?: DraftWriter) {
    if (!isAbsolute(binding.workspaceRoot) || !isAbsolute(binding.python) || !projectPathSchema.safeParse(binding.projectPath).success
      || (binding.registryRoot !== undefined && !isRegistryRoot(binding.registryRoot))
      || !Number.isSafeInteger(binding.initialRevision) || binding.initialRevision < 0
      || !Number.isSafeInteger(binding.timeoutMs) || binding.timeoutMs < 1 || binding.timeoutMs > 2147483647) {
      throw new StudioError('INVALID_INPUT')
    }
    this.binding = { ...binding }
    this.revision = binding.initialRevision
    for (const [key, asset] of Object.entries(binding.assets ?? {})) this.assets.set(key, wire.document.parse(asset))
  }

  /** Current generation, including crash invalidations. */
  get projectRevision(): number { return this.revision }

  /** Child identity for supervision, absent before startup and after a disconnect. */
  get pid(): number | undefined { return this.disconnected ? undefined : this.connection?.pid }

  /** Last failed automatic reload, cleared by a successful request. */
  get recoveryError(): StudioError | undefined { return this.reloadError }

  private lost(cause?: unknown) {
    this.disconnected = true
    this.latestFrame = 0
    this.draftApplied = false
    this.loadedDigest = undefined
    delete this.displayed
    this.revision++
    const restart = this.armed && !this.stopped && !this.draining && !(cause instanceof StudioError)
    this.armed = false
    if (restart) {
      void this.recover().catch((error: unknown) => {
        if (!this.stopped) this.reloadError = error instanceof StudioError ? error : new StudioError('CRASH', { cause: error })
      })
    }
  }

  private async recover() {
    await this.request('inspect', {}, wire.snapshot, { recovering: true })
  }

  /** @param reload - Restart Qt after publication, or inspect after queued edits drain.
   * @returns A cleanly ordered snapshot while Studio blocks external requests.
   */
  async [handover](reload: boolean): Promise<z.output<typeof wire.snapshot>> {
    if (reload) {
      await this.tail
      await this.connection?.stop()
      this.disconnected = true
      this.armed = false
      this.draftApplied = false
      this.loadedDigest = undefined
      this.latestFrame = 0
      delete this.displayed
      this.revision++
    }
    return (await this.request('inspect', {}, wire.snapshot, { internal: true })).value
  }

  private request<T>(method: string, params: Record<string, unknown> | (() => Promise<object>), schema: z.ZodType<T>,
    { expected, recovering = false, internal = false, mutates = method === 'sync', persist = method === 'sync' }: RequestOptions = {}) {
    if (!internal) this.admit?.()
    if (this.draining && !internal) throw new StudioError('CLOSED')
    const requestSeq = ++this.sequence
    if (expected !== undefined && expected !== this.revision) throw new StudioError('STALE')
    if (method === 'render' || method === 'sync') {
      this.latestFrame = requestSeq
      delete this.displayed
    }
    const check = () => {
      if (this.stopped) throw new StudioError('CLOSED')
      if ((method === 'render' && this.latestFrame !== requestSeq)
        || (expected !== undefined && expected !== this.revision)) throw new StudioError('STALE')
    }
    const result = this.tail.then(async () => {
      check()
      const prepared = typeof params === 'function' ? await params() : params
      check()
      if (this.disconnected) {
        await this.connection?.closed
        check()
        this.connection = await launch(this.binding, (cause) => { this.lost(cause) })
        this.disconnected = false
        if (this.stopped) await this.connection.stop()
        check()
      }
      const link = this.connection
      if (!link) throw new StudioError('CRASH')
      const projectRevision = this.revision
      const base = this.loadedDigest
      if (persist && this.drafts && !base) throw new StudioError('STALE')
      const saveDraft = persist && base ? await this.drafts?.prepare(base, this.draftApplied) : undefined
      check()
      try {
        const reply = await link.send(JSON.stringify({
          projectRevision, requestSeq, method, params: prepared, ...(saveDraft ? { checkpoint: true } : {}),
        }))
        if (reply.requestSeq !== requestSeq
          || reply.projectRevision !== projectRevision + (mutates && !reply.error ? 1 : 0)) {
          throw new StudioError('CRASH')
        }
        if (reply.error) throw new StudioError(reply.error)
        const value = schema.parse(reply.value)
        if (!reply.projectDigest || (base && base !== reply.projectDigest)) throw new StudioError('CRASH')
        if (saveDraft) {
          await saveDraft(wire.checkpoint.parse(reply.checkpoint), reply.projectRevision)
        }
        check()
        if (projectRevision !== this.revision) throw new StudioError('CRASH')
        this.loadedDigest = reply.projectDigest
        this.revision = reply.projectRevision
        if (saveDraft || method === 'restoreDraft') this.draftApplied = true
        if (mutates) {
          if (this.latestFrame < requestSeq) this.latestFrame = 0
          delete this.displayed
        }
        this.reloadError = undefined
        if (!recovering) this.armed = true
        return { projectRevision: this.revision, requestSeq, value }
      } catch (error) {
        if (error instanceof StudioError
          && ['INVALID_INPUT', 'INVALID_EXPRESSION', 'STALE', 'CLOSED', 'SAVE_FAILED'].includes(error.code)) throw error
        link.fail(error)
        throw error instanceof StudioError ? error : new StudioError('CRASH', { cause: error })
      }
    })
    this.tail = result.then(() => undefined, () => undefined)
    return result
  }

  /** Read the active project from the Qt worker.
   * @returns Current layer order, digests, pages and map frames, reloading after a crash. */
  async inspect(): Promise<z.output<typeof wire.snapshot>> {
    return (await this.request('inspect', {}, wire.snapshot)).value
  }

  /** Render the requested view at a single revision.
   * @param view - Output pixels and extent in project coordinates.
   * @param revision - Required project generation, defaulting to the current one.
   * @returns Latest PNG and actual visible extent. Superseded renders reject with STALE.
   */
  async render(
    view: z.input<typeof wire.view>, revision: number = this.revision,
  ): Promise<RenderedFrame> {
    return this.draw(view, revision, false)
  }

  /** Render the saved canvas extent or fall back to the full layer extent.
   * @param revision - Required project revision.
   * @returns The initial frame. Superseded renders reject with STALE.
   */
  async renderDefault(revision: number): Promise<RenderedFrame> {
    return this.drawDefault(revision, false)
  }

  private async drawDefault(expected: number, internal: boolean): Promise<RenderedFrame> {
    const { value } = await this.request('defaultView', {}, wire.view, { expected, internal })
    return this.draw(value, expected, internal)
  }

  private async draw(view: z.input<typeof wire.view>, expected: number, internal: boolean) {
    const result = await this.request('render', wire.view.parse(view), wire.frame, { expected, internal })
    if (result.requestSeq !== this.latestFrame) throw new StudioError('STALE')
    this.displayed = { ...result.value, projectRevision: result.projectRevision, requestSeq: result.requestSeq, selection: null }
    return { projectRevision: result.projectRevision, requestSeq: result.requestSeq,
      ...result.value, png: Buffer.from(result.value.png, 'base64') }
  }

  /** Resolve a pixel only while its rendered frame remains current.
   * @param frame - Displayed frame key.
   * @param pixel - Pixel from the upper left of that frame, optionally restricted to one layer.
   * @returns Nearest feature on the first matching layer or null.
   */
  async pick(frame: FrameKey, pixel: z.input<typeof wire.pixel>): Promise<z.output<typeof wire.selection> | null> {
    if (frame.requestSeq !== this.latestFrame) throw new StudioError('STALE')
    const result = await this.request('pick', { frameSeq: frame.requestSeq, ...wire.pixel.parse(pixel) },
      wire.selection.nullable(), { expected: frame.projectRevision })
    if (frame.requestSeq !== this.latestFrame) throw new StudioError('STALE')
    if (this.displayed) this.displayed.selection = result.value
    return result.value
  }

  /** Read the latest frame and its pick only while the project still matches the sidebar file.
   * @param path - Session-relative project name from the authorized tab.
   * @param pixel - Optional click from the currently displayed frame.
   * @returns The current PNG, frame identity and live layer digests for the sidebar.
   */
  async preview(path: string, pixel: (FrameKey & { x: number; y: number }) | null): Promise<DisplayedFrame & {
    sha256: string
    layers: { layerId: string; dataDigest: string }[]
  }> {
    if (path !== this.binding.projectPath) throw new StudioError('INVALID_INPUT')
    const frame = this.displayed
    if (!frame) throw new StudioError('STALE')
    const selection = pixel ? await this.pick(pixel, { x: pixel.x, y: pixel.y }) : frame.selection
    const { project, layers } = await this.inspect()
    this.admit?.()
    if (frame !== this.displayed || project.revision !== frame.projectRevision) throw new StudioError('STALE')
    return { ...frame, selection, sha256: project.sha256,
      layers: layers.filter(layer => layer.visible && layer.kind === 'vector')
        .map(({ layerId, dataDigest }) => ({ layerId, dataDigest })) }
  }

  /** Verify a feature against the current project revision.
   * @param input - Untrusted selection from the preview.
   * @returns The bound project and saved digest after checking each identifier on the Qt thread.
   */
  async verifySelection(input: unknown): Promise<z.output<typeof approval>> {
    const selection = wire.selection.parse(input)
    return (await this.request('verify', selection, approval, { expected: selection.revision })).value
  }

  /** Export a layer style or layout from the live project.
   * @param target - Layer style or print layout.
   * @returns A cartography document at the indicated project revision.
   */
  exportDocument(target: z.input<typeof wire.export>): Promise<FrameKey & { value: z.output<typeof wire.document> }> {
    return this.request('export', wire.export.parse(target), wire.document, { expected: this.revision })
  }

  /** Apply a trusted document to the in-memory project.
   * @param revision - Current project revision.
   * @param target - Layer receiving a style or name for a new layout.
   * @param document - Trusted cartography output. Only the Host can supply XML directly.
   * @returns Updated in-memory metadata.
   */
  async importDocument(revision: number, target: { layerId: string } | { name: string },
    document: z.input<typeof wire.document>): Promise<z.output<typeof wire.snapshot>> {
    const asset = wire.document.parse(document)
    const edit = wire.target.parse({ ...target, action: asset.format === 'qpt' ? 'template' : 'style' })
    return (await this.request('sync', { ...edit, asset }, wire.snapshot, { expected: revision })).value
  }

  /** Apply one revision-checked preview edit.
   * @param revision - Inspected project revision.
   * @param input - One edit referencing operator-approved assets.
   * @param options - Trusted workflow snapshot and tool cancellation.
   * @returns Updated in-memory metadata. The saved project stays untouched.
   */
  async sync(revision: number, input: z.input<typeof wire.edit>,
    options: Parameters<typeof resolveQgisAssets>[2] = {}): Promise<z.output<typeof wire.snapshot>> {
    const edit = wire.edit.parse(input)
    if (edit.action !== 'style' && edit.action !== 'template') {
      return (await this.request('sync', edit, wire.snapshot, { expected: revision })).value
    }
    const { assetId, asset_id, version, snapshotDigest, snapshot_id, ...target } = edit
    const id = assetId ?? asset_id
    if (!id || (assetId && asset_id && assetId !== asset_id)) throw new StudioError('INVALID_INPUT')
    const approved = version || snapshotDigest || snapshot_id ? undefined : this.assets.get(id)
    if (approved) return (await this.request('sync', { ...target, asset: approved }, wire.snapshot, { expected: revision })).value
    if (!this.binding.registryRoot && !version && !snapshotDigest && !snapshot_id) throw new StudioError('INVALID_INPUT')
    return (await this.request('sync', async () => {
      const format = edit.action === 'style' ? 'qml' : 'qpt'
      const [resolved] = await resolveQgisAssets(this.binding.registryRoot, [{
        ref: { assetId, asset_id, version, snapshotDigest, snapshot_id }, format,
      }], options)
      if (!resolved) throw new StudioError('ASSET_REFUSED')
      const { document, ...metadata } = resolved
      return { ...target, asset: { format, document }, metadata }
    }, wire.snapshot, { expected: revision })).value
  }

  /** Run a structured Mode B command under the current project lease.
   * @param revision - Revision from project inspection or the previous command.
   * @param input - A style, filter, attribute, selection or layout command.
   * @returns The command result and revision. Accepted edits invalidate the rendered frame.
   */
  async interact(
    revision: number, input: z.input<typeof wire.interaction>,
  ): Promise<z.output<typeof wire.interactionResult> & { projectRevision: number }> {
    const parsed = wire.interaction.safeParse(input)
    if (!parsed.success || !Number.isSafeInteger(revision) || revision < 0) throw new StudioError('INVALID_INPUT')
    const command = parsed.data
    const mutates = command.action !== 'query_attributes' && command.action !== 'inspect_layout'
    const reply = wire.interactionResult.refine(value => value.action === command.action)
    const result = await this.request('interact', command, reply,
      { expected: revision, mutates, persist: mutates && command.action !== 'select_features' })
    return { ...result.value, projectRevision: result.projectRevision }
  }

  /** Render the current print layout on the owning Qt thread.
   * @param layoutId - Layout ID returned by inspection.
   * @param revision - Required project revision.
   * @returns A bounded PNG and the applied template and style identities.
   */
  async renderLayout(
    layoutId: string, revision: number,
  ): Promise<FrameKey & Omit<z.output<typeof wire.layoutFrame>, 'png'> & { png: Buffer }> {
    const { value, requestSeq } = await this.request('renderLayout', { layoutId }, wire.layoutFrame, { expected: revision })
    return { ...value, projectRevision: revision, requestSeq, png: Buffer.from(value.png, 'base64') }
  }

  /** @returns Accessors for the Project that owns the lock and suspended admission. */
  [modeBControl](): {
    draftApplied: boolean
    revisionFloor(floor: number): void
    inspect(): Promise<z.output<typeof wire.snapshot>>
    restore(checkpoint: Checkpoint, expected: number): Promise<z.output<typeof wire.snapshot>>
    stage(file: string, expected: number): Promise<z.output<typeof wire.staged>>
    preview(view: z.input<typeof wire.view> | undefined, expected: number): Promise<RenderedFrame>
  } {
    return {
      draftApplied: this.draftApplied,
      revisionFloor: (floor: number) => {
        if (this.connection || !Number.isSafeInteger(floor)) throw new StudioError('DRAFT_FAILED')
        this.revision = Math.max(this.revision, floor)
      },
      inspect: async () => (await this.request('inspect', {}, wire.snapshot, { internal: true })).value,
      restore: async (checkpoint: Checkpoint, expected: number) => (await this.request(
        'restoreDraft', checkpoint, wire.snapshot, { internal: true, expected, mutates: true },
      )).value,
      stage: async (file: string, expected: number) => (await this.request(
        'stageSave', { file }, wire.staged, { internal: true, expected },
      )).value,
      preview: (view: z.input<typeof wire.view> | undefined, expected: number) => view
        ? this.draw(view, expected, true) : this.drawDefault(expected, true),
    }
  }

  /** Stop admission and await child exit and removal of all private files.
   * @param drain - Allow accepted operations to finish before stopping the child.
   * @returns Completion of teardown, including any startup already in progress.
   */
  async close(drain: boolean = false): Promise<void> {
    this.draining = true
    if (drain) await this.tail
    this.stopped = true
    delete this.displayed
    await this.connection?.stop()
    await this.tail
    this.disconnected = true
  }
}

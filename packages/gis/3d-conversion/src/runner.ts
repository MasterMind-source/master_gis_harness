import type { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { constants,type BigIntStats } from 'node:fs'
import { lstat,mkdir,mkdtemp,open,readdir,realpath,rm,stat,writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname,isAbsolute,join,relative,resolve,sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { artifacts, parameters, workerReply, sourceParts, surfaceFiles, surfaceReply, type ConvertArgs, type SurfaceArgs } from './contract.ts'
import type { Config, Dataset, Frame } from './index.ts'

const app = dirname(fileURLToPath(import.meta.url))
const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')
const id = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u
const hash = /^[a-f0-9]{64}$/u
const outputName = /^[A-Za-z][A-Za-z0-9_-]{0,79}$/u
const messages = {
  INVALID_ARGUMENT: 'Use registered PLY or model package inputs and a bounded format-only request.',
  UNSUPPORTED_FORMAT: 'Use the approved ASCII PLY triangle mesh and three_d_model/1 format pair.',
  UNSUPPORTED_SCHEMA: 'Use the approved PLY fields or the complete version 1 model package.',
  UNSUPPORTED_GEOMETRY: 'Use a finite static indexed triangle mesh.',
  RESOURCE_REFERENCE_REJECTED: 'Supply a self-contained PLY without resource references.',
  CRS_MISMATCH: 'Use the exact registered coordinate frame and an approved projected CRS.',
  VERTICAL_REFERENCE_UNKNOWN: 'Register the anchor height reference explicitly.',
  PRECISION_UNSUPPORTED: 'Use coordinates and a tolerance compatible with the approved codec precision.',
  PATH_DENIED: 'Use a registered asset and the runs directory of the current writable Session.',
  INPUT_CHANGED: 'Check the input bytes, version and companion hashes against approved evidence.',
  BACKEND_CHANGED: 'Install the approved Assimp, GDAL and PROJ build.',
  BACKEND_FAILED: 'The isolated model codec failed.',
  BUDGET_EXCEEDED: 'Reduce mesh size within the deployed byte and geometry limits.',
  QC_FAILED: 'The converted model did not pass full readback.',
  OUTPUT_EXISTS: 'Choose an unused runs directory name.',
  RECOVERY_REQUIRED: 'Inspect the retained staging and destination before retrying.',
  CANCELLED: 'Model conversion was cancelled before publication.',
  TIMEOUT: 'The model worker exceeded its deadline.',
  BUSY: 'Wait for the active model conversion to finish.',
} as const
type Code = keyof typeof messages
function fail(code: Code): never {
  throw Object.assign(new Error(code + ': ' + messages[code]), { code })
}

function clean(value: string, cap: number): boolean {
  return value.length > 0 && value.length <= cap && !/[\x00-\x1f\x7f]/u.test(value)
}

function relativePath(path: string): boolean {
  return clean(path, 512) && !/[:\\]/u.test(path) && path.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}
function inside(parent:string,path:string):boolean {
  const suffix=relative(parent,path)
  return suffix==='' || (!isAbsolute(suffix) && suffix!=='..' && !suffix.startsWith('..'+sep))
}
function sameFile(a:BigIntStats,b:BigIntStats):boolean {
  return a.nlink===b.nlink && a.dev===b.dev && a.ino===b.ino && a.size===b.size && a.mtimeNs===b.mtimeNs && a.ctimeNs===b.ctimeNs
}
async function maybeStat(path:string):Promise<BigIntStats|undefined> {
  try { return await lstat(path,{ bigint:true }) }
  catch(error) {
    if (error instanceof Error && 'code' in error && error.code==='ENOENT') return undefined
    throw error
  }
}
async function unchanged(path:string,before:BigIntStats):Promise<void> {
  const current=await maybeStat(path)
  if (!current || !sameFile(current,before) || await realpath(path)!==path) fail('INPUT_CHANGED')
}
async function readPinned(path:string,cap:number,signal:AbortSignal,identity?:BigIntStats):Promise<Buffer> {
  signal.throwIfAborted()
  const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    if (await realpath(`/proc/self/fd/${handle.fd}`)!==path) fail('PATH_DENIED')
    const before=await handle.stat({ bigint:true })
    if (!before.isFile() || before.size<1n || before.nlink!==1n) fail('UNSUPPORTED_SCHEMA')
    if (identity && !sameFile(identity,before)) fail('INPUT_CHANGED')
    if (before.size>cap) fail('BUDGET_EXCEEDED')
    const data=Buffer.allocUnsafe(Number(before.size))
    let offset=0
    while (offset<data.length) {
      signal.throwIfAborted()
      const { bytesRead }=await handle.read(data,offset,Math.min(262_144,data.length-offset),offset)
      if (!bytesRead) fail('INPUT_CHANGED')
      offset+=bytesRead
    }
    if (!sameFile(before,await handle.stat({ bigint:true }))) fail('INPUT_CHANGED')
    return data
  } finally { await handle.close() }
}



/** Owns approved input snapshots, isolated codec execution and atomic publication. */
export class ModelRunner {
  private readonly lifecycle = new AbortController()
  private readonly frames = new Map<string, Frame>()
  private readonly datasets = new Map<string, Dataset>()
  private readonly surfaces = new Map<string, NonNullable<Config['surfaces']>[number]>()
  private pending?: Promise<unknown>
  private unknownExit = false

  /** @param ctx - native Host services. @param config - model registration and limits. */
  constructor(private readonly ctx: Context, private readonly config: Config) {
    const { workspaceRoot, frames, datasets } = config
    if (process.platform !== 'linux' || process.arch !== 'x64'
      || !(ctx.subprocess instanceof LocalSubprocessRuntime)) fail('BACKEND_CHANGED')
    if (!isAbsolute(workspaceRoot) || resolve(workspaceRoot) !== workspaceRoot || workspaceRoot === '/'
      || frames.length > 128 || datasets.length > 128
      || (datasets.length ? frames.length < 1 : !config.surfaces?.length)) fail('INVALID_ARGUMENT')
    if ((config.surfaces?.length ?? 0) > 32) fail('INVALID_ARGUMENT')
    for (const surface of config.surfaces ?? []) {
      if (!id.test(surface.id) || this.surfaces.has(surface.id) || !hash.test(surface.revision)
        || !relativePath(surface.path) || !/\.tiff?$/iu.test(surface.path)
        || !clean(surface.heightReference, 240)) fail('INVALID_ARGUMENT')
      this.surfaces.set(surface.id, { ...surface })
    }
    for (const frame of frames) {
      if (!id.test(frame.id) || this.frames.has(frame.id) || !clean(frame.source, 300)) fail('INVALID_ARGUMENT')
      const { horizontalEpsg, originM, heightReference } = frame
      if (frame.kind === 'LOCAL_UNREFERENCED') {
        if (horizontalEpsg !== undefined || originM != null || heightReference !== undefined) fail('CRS_MISMATCH')
      } else {
        if (!horizontalEpsg || !originM || originM.length !== 3
          || originM.some(value => !Number.isFinite(value) || Math.abs(value) > 100_000_000)) fail('CRS_MISMATCH')
        if (!heightReference || !clean(heightReference, 240)) fail('VERTICAL_REFERENCE_UNKNOWN')
      }
      this.frames.set(frame.id, { ...frame, ...(originM ? { originM: [...originM] } : {}) })
    }
    for (const dataset of datasets) {
      const expectedPath = dataset.format === 'ply_triangle' ? /\.ply$/u : /(?:^|\/)model\.json$/u
      if (!id.test(dataset.id) || !id.test(dataset.objectId) || this.datasets.has(dataset.id)
        || !this.frames.has(dataset.frameRef) || !hash.test(dataset.revision)
        || !relativePath(dataset.path) || !expectedPath.test(dataset.path)
        || !clean(dataset.sourceNote, 512)) fail('INVALID_ARGUMENT')
      this.datasets.set(dataset.id, { ...dataset })
    }
  }

  /** Resolve pinned system executables and validate the isolated backend before registration. */
  async preflight(): Promise<void> {
    const workspace = this.config.workspaceRoot
    if (await realpath(workspace) !== workspace || !(await stat(workspace)).isDirectory()) fail('PATH_DENIED')
    await Promise.all(['/usr/bin/bwrap', '/usr/bin/python3', '/usr/bin/assimp', '/usr/bin/mv']
      .map(binary => this.ctx.subprocess.resolveExecutable(binary)))
    const stage = await mkdtemp(join(tmpdir(), 'gis-3d-conversion-'))
    try {
      const raw = await this.worker(stage, AbortSignal.timeout(this.config.timeoutMs), true)
      if (!z.strictObject({ status: z.literal('ready') }).safeParse(raw).success) fail('BACKEND_CHANGED')
    } finally {
      if (!this.unknownExit) await rm(stage, { recursive: true, force: true })
    }
  }

  /** Abort and join active work when the native plugin disposes. */
  async dispose(): Promise<void> {
    this.lifecycle.abort()
    await this.pending?.catch(() => undefined)
  }

  /** @param args - registered format pair. @param exec - current Session context. @returns complete artifact receipt. */
  async execute(args: ConvertArgs, exec: ToolRunContext) {
    return this.runExclusive(() => this.convert(args, exec))
  }

  /** @param args - registered surface and required revision. @param exec - current Session context. @returns verified GLB receipt. */
  async executeSurface(args: SurfaceArgs, exec: ToolRunContext) {
    return this.runExclusive(() => this.convertSurface(args, exec))
  }

  private async runExclusive<T>(work: () => Promise<T>): Promise<T> {
    if (this.unknownExit) fail('RECOVERY_REQUIRED')
    if (this.pending) fail('BUSY')
    const pending = work()
    this.pending = pending
    try { return await pending }
    finally { delete this.pending }
  }

  private async convert(args: ConvertArgs, exec: ToolRunContext) {
    const workspace = this.config.workspaceRoot
    const session = exec.agent?.session
    if (!session || session.id !== exec.agent.id || session.header.cwd !== workspace) fail('PATH_DENIED')
    const verifyAccess = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== workspace || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    verifyAccess()
    if (Object.keys(args).some(key => !Object.hasOwn(parameters, key)) || !outputName.test(args.output_dir)
      || args.max_coordinate_error_m < 1e-14 || args.max_coordinate_error_m > 0.01) fail('INVALID_ARGUMENT')
    const dataset = this.datasets.get(args.input.dataset_ref)
    if (!dataset) fail('PATH_DENIED')
    if (dataset.format !== args.input.source_format || dataset.format === args.target_format) fail('UNSUPPORTED_FORMAT')
    if (dataset.revision !== args.input.revision) fail('INPUT_CHANGED')
    const frame = this.frames.get(dataset.frameRef)
    if (!frame || args.input.frame_ref !== frame.id) fail('CRS_MISMATCH')
    const parent = join(workspace, 'runs')
    const approved = await maybeStat(parent)
    if (!approved?.isDirectory() || await realpath(parent).catch(() => undefined) !== parent) fail('PATH_DENIED')
    if (await maybeStat(join(parent, args.output_dir))) fail('OUTPUT_EXISTS')

    const receipt = { call_id: String(exec.callId), session_id: String(session.id) }
    const deadline = AbortSignal.timeout(this.config.timeoutMs)
    const signal = AbortSignal.any([exec.signal, deadline, this.lifecycle.signal])
    const stage = await mkdtemp(join(tmpdir(), 'gis-3d-conversion-'))
    try {
      const source = join(workspace, dataset.path)
      const inputs = dataset.format === 'ply_triangle'
        ? [['source.ply', source] as const]
        : sourceParts.map(part => [part, join(dirname(source), part)] as const)
      const staged = join(stage, 'input')
      await Promise.all([mkdir(staged, { mode: 0o700 }), mkdir(join(stage, 'out'), { mode: 0o700 }),
        mkdir(join(stage, 'scratch'), { mode: 0o700 })])
      const versions = new Map<string, BigIntStats>()
      const checksums: Record<string, string> = {}
      let remaining = this.config.maxInputBytes
      for (const [filename, path] of inputs) {
        const version = await maybeStat(path)
        if (!version?.isFile() || version.nlink !== 1n || !inside(workspace, path)
          || await realpath(path).catch(() => undefined) !== path) fail('PATH_DENIED')
        const bytes = await readPinned(path, remaining, signal, version)
        remaining -= bytes.length
        const sha = digest(bytes)
        if (path === source && sha !== dataset.revision) fail('INPUT_CHANGED')
        versions.set(path, version)
        checksums[filename] = sha
        await writeFile(join(staged, filename), bytes, { flag: 'wx', mode: 0o400, signal })
      }
      const { maxVertices, maxTriangles, maxOutputBytes } = this.config
      const limits = { maxVertices, maxTriangles, maxOutputBytes, maxCoordinateErrorM: args.max_coordinate_error_m }
      await writeFile(join(stage, 'job.json'), JSON.stringify({
        dataset, frame, limits, target: args.target_format, checksums,
        receipt: { ...receipt, created_at: new Date().toISOString() },
      }), { flag: 'wx', mode: 0o400, signal })
      const parsed = workerReply.safeParse(await this.worker(stage, signal, false))
      if (!parsed.success) fail('QC_FAILED')
      const result = parsed.data
      if (result.status === 'error') fail(result.code)
      if (result.qc.coordinate_error_m > args.max_coordinate_error_m
        || result.counts.vertices > maxVertices || result.counts.triangles > maxTriangles) fail('QC_FAILED')
      const agreed = args.target_format === 'ply_triangle' ? artifacts : sourceParts
      const files = await this.readOutputs(join(stage, 'out'), result.artifacts, signal, agreed)
      const model = files.get('model.json')
      if (!model || digest(model) !== result.model_revision) fail('QC_FAILED')
      await this.publish(parent, approved, args.output_dir, files, signal, async () => {
        for (const [path, version] of versions) await unchanged(path, version)
        verifyAccess()
      })
      const dir = 'runs/' + args.output_dir
      return {
        schema_version: '1' as const, ok: true as const, operation: 'format' as const, ...receipt,
        artifact_ref: dir, target_format: args.target_format, model_revision: result.model_revision,
        counts: result.counts, coordinate_context_ref: dir + '/model.json',
        loss_summary: result.loss_summary, qc: result.qc, limitations: result.limitations, receipt_ref: dir + '/receipt.json',
      }
    } catch (error) {
      if (this.unknownExit) fail('RECOVERY_REQUIRED')
      if (signal.aborted) fail(exec.signal.aborted || this.lifecycle.signal.aborted ? 'CANCELLED' : 'TIMEOUT')
      if (error instanceof Error && 'code' in error && typeof error.code === 'string' && Object.hasOwn(messages, error.code)) throw error
      fail('QC_FAILED')
    } finally {
      if (!this.unknownExit) await rm(stage, { recursive: true, force: true }).catch((error: unknown) => {
        this.ctx.logger.warn('3D conversion could not remove its private staging directory', error)
      })
    }
  }

  private async convertSurface(args: SurfaceArgs, exec: ToolRunContext) {
    const workspace = this.config.workspaceRoot
    const session = exec.agent?.session
    if (!session || session.id !== exec.agent.id || session.header.cwd !== workspace) fail('PATH_DENIED')
    const verifyAccess = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== workspace || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    verifyAccess()
    if (!outputName.test(args.output_dir)) fail('INVALID_ARGUMENT')
    const surface = this.surfaces.get(args.dataset_ref)
    if (!surface) fail('PATH_DENIED')
    if (surface.revision !== args.revision) fail('INPUT_CHANGED')
    const parent = join(workspace, 'assets')
    const approved = await maybeStat(parent)
    if (!approved?.isDirectory() || await realpath(parent).catch(() => undefined) !== parent) fail('PATH_DENIED')
    if (await maybeStat(join(parent, args.output_dir))) fail('OUTPUT_EXISTS')
    const deadline = AbortSignal.timeout(this.config.timeoutMs)
    const signal = AbortSignal.any([exec.signal, deadline, this.lifecycle.signal])
    const stage = await mkdtemp(join(tmpdir(), 'gis-3d-conversion-'))
    try {
      const source = join(workspace, surface.path)
      const version = await maybeStat(source)
      if (!version?.isFile() || await realpath(source).catch(() => undefined) !== source) fail('PATH_DENIED')
      const bytes = await readPinned(source, this.config.maxInputBytes, signal, version)
      if (digest(bytes) !== surface.revision) fail('INPUT_CHANGED')
      await Promise.all(['input', 'out', 'scratch'].map(name => mkdir(join(stage, name), { mode: 0o700 })))
      await writeFile(join(stage, 'input', 'surface.tif'), bytes, { flag: 'wx', mode: 0o400, signal })
      const { maxVertices, maxTriangles, maxOutputBytes } = this.config
      const receipt = { call_id: String(exec.callId), session_id: String(session.id) }
      await writeFile(join(stage, 'job.json'), JSON.stringify({
        target: 'static_glb', surface, receipt, limits: { maxVertices, maxTriangles, maxOutputBytes },
      }), { flag: 'wx', mode: 0o400, signal })
      const raw = await this.worker(stage, signal, false)
      const errorReply = workerReply.safeParse(raw)
      if (errorReply.success && errorReply.data.status === 'error') fail(errorReply.data.code)
      const parsed = surfaceReply.safeParse(raw)
      if (!parsed.success) fail('QC_FAILED')
      const { status: _status, artifacts: produced, ...geo } = parsed.data
      const files = await this.readOutputs(join(stage, 'out'), produced, signal, surfaceFiles)
      const glb = files.get('surface.glb')
      if (!glb || glb.length !== geo.bytes || digest(glb) !== geo.sha256
        || glb.toString('ascii', 0, 4) !== 'glTF' || glb.readUInt32LE(4) !== 2
        || glb.readUInt32LE(8) !== glb.length) fail('QC_FAILED')
      await this.publish(parent, approved, args.output_dir, files, signal, async () => {
        await unchanged(source, version)
        verifyAccess()
      })
      const dir = 'assets/' + args.output_dir
      return { ok: true, ...receipt, ...geo, objectId: surface.id, heightReference: surface.heightReference,
        artifact_ref: dir + '/surface.glb', receipt_ref: dir + '/receipt.json', sourceSha256: surface.revision }
    } catch (error) {
      if (this.unknownExit) fail('RECOVERY_REQUIRED')
      if (signal.aborted) fail(exec.signal.aborted || this.lifecycle.signal.aborted ? 'CANCELLED' : 'TIMEOUT')
      if (error instanceof Error && 'code' in error && typeof error.code === 'string' && Object.hasOwn(messages, error.code)) throw error
      fail('QC_FAILED')
    } finally {
      if (!this.unknownExit) await rm(stage, { recursive: true, force: true }).catch((error: unknown) => {
        this.ctx.logger.warn('3D conversion could not remove its private staging directory', error)
      })
    }
  }

  private async readOutputs(out: string, index: ReadonlyArray<{ name: string; sha256: string; bytes: number }>,
    signal: AbortSignal, expected: ReadonlyArray<string>) {
    const names=await readdir(out)
    if (names.length!==expected.length || names.length!==index.length || new Set(index.map(file=>file.name)).size!==index.length
      || !expected.every(name=>names.includes(name))) fail('QC_FAILED')
    const files=new Map<string,Buffer>()
    let total=0
    for (const item of index) {
      const bytes=await readPinned(join(out,item.name),this.config.maxOutputBytes-total,signal)
      if (digest(bytes)!==item.sha256 || bytes.length!==item.bytes) fail('QC_FAILED')
      total+=bytes.length
      files.set(item.name,bytes)
    }
    return files
  }

  private async publish(parent: string, approved: BigIntStats, output: string, data: ReadonlyMap<string, Buffer>,
    signal: AbortSignal, verify: () => Promise<void>) {
    const root=await open(parent,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW)
    const held=`/proc/${process.pid}/fd/${root.fd}`
    let staged:string|undefined
    try {
      const opened=await root.stat({ bigint:true })
      if (opened.dev!==approved.dev || opened.ino!==approved.ino || await realpath(held)!==parent) fail('PATH_DENIED')
      staged=await mkdtemp(join(held,'.gis-3d-conversion-'))
      for (const [name,bytes] of data) await writeFile(join(staged,name),bytes,{ flag:'wx',mode:0o600,signal })
      const target=join(held,output)
      const directory=await lstat(staged,{ bigint:true })
      if (!directory.isDirectory() || await realpath(held)!==parent) fail('PATH_DENIED')
      if (await maybeStat(target)) fail('OUTPUT_EXISTS')
      await verify()
      if (await realpath(held)!==parent) fail('PATH_DENIED')
      signal.throwIfAborted()
      // Settle the atomic rename before honoring any further cancellation.
      const done=await this.runLocal(['/usr/bin/mv','--no-copy','--update=none-fail','-T','--',staged,target],
        parent,AbortSignal.timeout(this.config.timeoutMs)).catch(()=>{
        this.unknownExit=true
        fail('RECOVERY_REQUIRED')
      })
      const placed=await maybeStat(target).catch(()=>{
        this.unknownExit=true
        fail('RECOVERY_REQUIRED')
      })
      if (done.exitCode===0 && placed?.isDirectory() && placed.dev===directory.dev && placed.ino===directory.ino
        && await realpath(held).catch(()=>undefined)===parent) return
      if (done.exitCode!==0 && placed && (placed.dev!==directory.dev || placed.ino!==directory.ino)) fail('OUTPUT_EXISTS')
      this.unknownExit=true
      fail('RECOVERY_REQUIRED')
    } finally {
      if (staged && !this.unknownExit) await rm(staged,{ recursive:true,force:true }).catch((error: unknown)=>{
        this.ctx.logger.warn('time cube could not remove workspace staging',error)
      })
      await root.close().catch((error: unknown)=>{ this.ctx.logger.warn('time cube could not close its workspace descriptor',error) })
    }
  }

  private async worker(stage: string, signal: AbortSignal, probe: boolean): Promise<unknown> {
    const argv = [
      '/usr/bin/bwrap', '--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--dir', '/app', '--ro-bind', stage, '/job',
      ...['backend.py', 'backend-profile.json', 'model-contract.json']
        .flatMap(name => ['--ro-bind', join(app, name), '/app/' + name]),
      ...(probe ? [] : ['--bind', join(stage, 'out'), '/job/out', '--bind', join(stage, 'scratch'), '/job/scratch']),
      '--chdir', '/job', '--clearenv', '--setenv', 'HOME', '/tmp', '--setenv', 'LC_ALL', 'C',
      '--setenv', 'GDAL_PAM_ENABLED', 'NO', '--setenv', 'PROJ_NETWORK', 'OFF', '--setenv', 'GDAL_DRIVER_PATH', 'disable',
      '--setenv', 'OMP_NUM_THREADS', '1',
      '/usr/bin/python3', '-I', '-S', '-B', '/app/backend.py', ...(probe ? ['--probe'] : []),
    ]
    const { exitCode, stdout } = await this.runLocal(argv, stage, signal)
    signal.throwIfAborted()
    if (exitCode !== 0) fail('BACKEND_FAILED')
    return JSON.parse(stdout)
  }

  private async runLocal(argv:string[],cwd:string,signal:AbortSignal) {
    const handle=this.ctx.subprocess.spawn({ argv,cwd,signal,graceMs:100,env:{},
      stdio:{ stdin:'ignore',stdout:{ maxBytes:32_768 },stderr:{ maxBytes:8192 } } })
    const [done,exit]=await Promise.allSettled([handle.done,handle.waitForExit()])
    if (exit.status!=='fulfilled' || !exit.value) {
      handle.terminate()
      this.unknownExit=true
      fail('RECOVERY_REQUIRED')
    }
    const stream=handle.collected.stdout?.readFrom(0)
    if (done.status!=='fulfilled' || !stream || stream.lossy) {
      signal.throwIfAborted()
      fail('BACKEND_FAILED')
    }
    return { exitCode:done.value.exitCode,stdout:stream.text }
  }
}

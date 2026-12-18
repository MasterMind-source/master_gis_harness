import type { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  bboxCrs, digest, fail, hashSyntax, isRecipeError, outputName, parameters, profileRef, ref, remoteProcess,
  schemaHash, tool, validBbox, workerReply, type Args,
} from './contract.ts'
import type { Approval, Config } from './index.ts'
import { maxTiffBytes, submitSubset, validatedPort, verifyEndpoint } from './transport.ts'

const bwrap = '/usr/bin/bwrap'
const python = '/usr/bin/python3'
const prlimit = '/usr/bin/prlimit'
const mv = '/usr/bin/mv'
const prefix = 'gis-ext-ogc-processes-'
const worker = fileURLToPath(new URL('./backend.py', import.meta.url))

function sameInode(a: BigIntStats, b: BigIntStats) {
  return a.ino === b.ino && a.dev === b.dev
}

async function maybeStat(path: string): Promise<BigIntStats | undefined> {
  try { return await lstat(path, { bigint: true }) }
  catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

async function exactFile(path: string, hash: string, maxBytes: number, signal: AbortSignal) {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = await fd.stat({ bigint: true })
    if (!before.isFile() || before.nlink !== 1n || before.size <= 0 || before.size > maxBytes ||
      await realpath('/proc/self/fd/' + String(fd.fd)) !== path) fail('ASSET_CHANGED')
    const bytes = Buffer.alloc(Number(before.size))
    for (let offset = 0; offset < bytes.length;) {
      signal.throwIfAborted()
      const { bytesRead } = await fd.read(bytes, offset, Math.min(262_144, bytes.length - offset), offset)
      if (!bytesRead) fail('ASSET_CHANGED')
      offset += bytesRead
    }
    const after = await fd.stat({ bigint: true })
    if (before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || before.size !== after.size ||
      digest(bytes) !== hash) fail('ASSET_CHANGED')
    return bytes
  } finally { await fd.close() }
}

/** Owns one approved OGC submission, local verification, and output publication. */
export class OgcRunner {
  private readonly lifetime = new AbortController()
  private readonly approvals = new Map<string,Approval>()
  private approvalRoot?: BigIntStats
  private pending?: Promise<unknown>
  private recoveryRequired = false
  private retainScratch = false

  /** @param ctx - native DSH services. @param config - fixed service, asset, and approval identities. */
  constructor(private readonly ctx: Context, private readonly config: Config) {
    if (process.platform !== 'linux' || process.arch !== 'x64' || !(ctx.subprocess instanceof LocalSubprocessRuntime)) fail('BACKEND_UNAVAILABLE')
    validatedPort(config.origin)
    const { workspaceRoot, sourcePath, caPath, approvalRoot } = config
    if (![workspaceRoot, sourcePath, caPath, approvalRoot].every(path => isAbsolute(path) && resolve(path) === path && path !== '/') ||
      [sourcePath, caPath].some(path => path === workspaceRoot || path.startsWith(workspaceRoot + '/')) ||
      approvalRoot === workspaceRoot || approvalRoot.startsWith(workspaceRoot + '/') || workspaceRoot.startsWith(approvalRoot + '/') ||
      ![config.endpointRef,config.assetRef,config.schemaRevision,config.sourceRevision].every(value => ref.test(value)) ||
      ![config.sourceSha256,config.caSha256,config.openapiSha256,
        config.conformanceSha256,config.descriptionSha256].every(value => hashSyntax.test(value)) ||
      !Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 1000 || config.timeoutMs > 20_000 || config.approvals.length > 32) fail('INVALID_ARGUMENT')
    for (const approval of config.approvals) {
      if (!ref.test(approval.ref) || !approval.sessionId || approval.sessionId.length > 128 || this.approvals.has(approval.ref) ||
        !validBbox(approval.bbox) || !outputName.test(approval.outputDir) || !Number.isFinite(Date.parse(approval.expiresAt))) fail('INVALID_ARGUMENT')
      this.approvals.set(approval.ref, { ...approval, bbox: [...approval.bbox] })
    }
  }

  /** Verify the permitted service and reference raster before exposing the tool. */
  async preflight() {
    const root = this.config.workspaceRoot
    if (await realpath(root).catch(() => undefined) !== root || !(await lstat(root)).isDirectory()) fail('PATH_DENIED')
    const approvalRoot = await maybeStat(this.config.approvalRoot)
    if (!approvalRoot?.isDirectory() || await realpath(this.config.approvalRoot).catch(() => undefined) !== this.config.approvalRoot) fail('PATH_DENIED')
    this.approvalRoot = approvalRoot
    const signal = AbortSignal.timeout(7000)
    try {
      await Promise.all([bwrap, python, prlimit, mv].map(binary => this.ctx.subprocess.resolveExecutable(binary)))
      await exactFile(this.config.sourcePath, this.config.sourceSha256, 8_388_608, signal)
      await this.identity(signal)
    } catch (error) {
      if (isRecipeError(error)) throw error
      fail('BACKEND_UNAVAILABLE')
    }
  }

  /** Abort active work and await settlement. */
  async dispose() {
    this.lifetime.abort()
    await this.pending?.catch(() => undefined)
  }

  /** @param args - exact approved subset request. @param exec - native call with Session and abort signal.
   * @returns Verified GeoTIFF and receipt references. */
  async execute(args: Args, exec: ToolRunContext) {
    if (this.recoveryRequired) fail('RECOVERY_REQUIRED')
    if (this.pending) fail('BUSY')
    const pending = this.run(args,exec)
    this.pending = pending
    try { return await pending }
    finally { delete this.pending }
  }

  private async identity(signal: AbortSignal) {
    try {
      const ca = await exactFile(this.config.caPath, this.config.caSha256, 24_576, signal)
      await verifyEndpoint(this.config, ca, signal)
      return ca
    } catch (error) {
      if (isRecipeError(error) && error.code === 'SCHEMA_DRIFT') throw error
      fail('BACKEND_UNAVAILABLE')
    }
  }

  private async run(args: Args, exec: ToolRunContext) {
    if (Object.keys(args).some(key => !Object.hasOwn(parameters,key)) ||
      Object.keys(args.inputs).some(key => !Object.hasOwn(parameters.inputs.properties,key)) ||
      !Object.is(args.profileRef, profileRef) || !Object.is(args.mode, 'sync') || !Object.is(args.inputs.bboxCrs, bboxCrs) ||
      !validBbox(args.inputs.bbox) || !ref.test(args.approvalRef) || !outputName.test(args.outputDir)) fail('INVALID_ARGUMENT')
    if (args.endpointRef !== this.config.endpointRef) fail('ENDPOINT_NOT_APPROVED')
    if (args.schemaRevision !== this.config.schemaRevision || args.inputs.assetRef !== this.config.assetRef) fail('SCHEMA_DRIFT')
    const workspace = this.config.workspaceRoot
    const session = exec.agent?.session
    if (!session || session.id !== exec.agent.id || session.header.cwd !== workspace) fail('PATH_DENIED')
    const checkAccess = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== workspace || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    checkAccess()
    const approval = this.approvals.get(args.approvalRef)
    if (!approval || approval.sessionId !== String(session.id) || approval.outputDir !== args.outputDir ||
      Date.parse(approval.expiresAt) <= Date.now() || !approval.bbox.every((value,index) => value === args.inputs.bbox[index])) fail('APPROVAL_REQUIRED')
    const approvalRoot = this.approvalRoot
    if (!approvalRoot) fail('BACKEND_UNAVAILABLE')
    const parent = join(workspace,'runs')
    const parentInfo = await maybeStat(parent)
    if (!parentInfo?.isDirectory() || await realpath(parent).catch(() => undefined) !== parent) fail('PATH_DENIED')
    if (await maybeStat(join(parent,args.outputDir))) fail('OUTPUT_EXISTS')
    const signal = AbortSignal.any([AbortSignal.timeout(this.config.timeoutMs), exec.signal, this.lifetime.signal])
    const startedAt = new Date().toISOString()
    const parametersHash = digest(JSON.stringify([
      args.endpointRef, profileRef, args.schemaRevision, this.config.descriptionSha256, args.inputs.assetRef,
      this.config.sourceRevision, this.config.sourceSha256, approval.bbox, bboxCrs, args.mode, approval.outputDir,
    ]))
    // Keep the one-use key stable across redeployments. Bind the exact grant separately.
    const approvalHash = digest(JSON.stringify([this.config.endpointRef, String(session.id), approval.ref]))
    const grantHash = digest(JSON.stringify([approvalHash, parametersHash, approval.expiresAt, schemaHash]))
    let scratch: string | undefined
    try {
      signal.throwIfAborted()
      const source = await exactFile(this.config.sourcePath, this.config.sourceSha256, 8_388_608, signal)
      scratch = await mkdtemp(join(tmpdir(),prefix))
      await writeFile(join(scratch,'source.tif'),source,{ flag:'wx',mode:0o400,signal })
      await writeFile(join(scratch,'bbox.json'),JSON.stringify(approval.bbox),{ flag:'wx',mode:0o400,signal })
      const plan = await this.rasterCheck(scratch,'plan',signal)
      const ca = await this.identity(signal)
      await this.ctx.sessions.flush(session)
      checkAccess()
      if (Date.parse(approval.expiresAt) <= Date.now()) fail('APPROVAL_REQUIRED')
      signal.throwIfAborted()
      await this.claimApproval(this.config.approvalRoot,approvalRoot,approvalHash, JSON.stringify({
        schemaVersion:1, approvalRef:approval.ref, endpointRef:this.config.endpointRef, sessionId:String(session.id),
        callId:String(exec.callId), parametersHash, grantHash, outputDir:args.outputDir, startedAt,
      }) + '\n')
      const subset = await submitSubset(this.config,ca,approval.bbox,signal)
      signal.throwIfAborted()
      await writeFile(join(scratch,'subset.tif'),subset,{ flag:'wx',mode:0o400,signal })
      const verified = await this.rasterCheck(scratch,'verify',signal)
      if (JSON.stringify(plan) !== JSON.stringify(verified)) fail('QC_FAILED')
      const { width,height,pixelCount,transform,unit } = verified
      const outputSha256 = digest(subset)
      const summary = {
        success:true, tool, profileRef, endpointRef:args.endpointRef, schemaRevision:args.schemaRevision,
        assetRef:args.inputs.assetRef, sourceRevision:this.config.sourceRevision, sessionId:String(session.id), callId:String(exec.callId),
        mode:'sync', bboxCrs, grid:{ width,height,pixelCount,transform,unit }, outputSha256, bytes:subset.length,
        qc:'PASS', scientificValidation:'UNVERIFIED',
      } as const
      const receipt = JSON.stringify({
        ...summary, schemaVersion:1, plugin:'gis-ext-ogc-processes', pluginVersion:'0.1.0', variant:'loopback-https-pygeoapi',
        backend:{ protocol:'OGC API - Processes Part 1', version:'1.0.0', service:'pygeoapi 0.24.0',
          process:remoteProcess, processVersion:'1.0.0', conformanceSha256:this.config.conformanceSha256,
          openapiSha256:this.config.openapiSha256, descriptionSha256:this.config.descriptionSha256, caSha256:this.config.caSha256, gdal:'3.11.5' },
        approvalRef:approval.ref, approvalHash, schemaHash, parametersHash, grantHash, expiresAt:approval.expiresAt, bbox:approval.bbox,
        sourceSha256:this.config.sourceSha256, verification:'independent_source_window_pixel_readback',
        limits:{ wallMs:this.config.timeoutMs,responseBytes:maxTiffBytes,cells:4096 },
        execution:{ startedAt,verifiedAt:new Date().toISOString(),httpStatus:200,delivery:'synchronous-inline' },
        artifact:{ path:'subset.tif',sha256:outputSha256,bytes:subset.length,mediaType:'image/tiff' },
      }, null, 2) + '\n'
      await this.publish(parent,parentInfo,args.outputDir,subset,receipt,signal,() => { checkAccess(); return Promise.resolve() })
      const directory = 'runs/' + args.outputDir
      return { ...summary, output:directory + '/subset.tif', receipt:directory + '/receipt.json', receiptSha256:digest(receipt) }
    } catch (error) {
      if (isRecipeError(error) && error.code === 'SUBMISSION_UNKNOWN') {
        this.recoveryRequired = true
        throw error
      }
      if (this.recoveryRequired && isRecipeError(error)) throw error
      if (signal.aborted) fail(exec.signal.aborted || this.lifetime.signal.aborted ? 'CANCELLED' : 'TIMEOUT')
      if (isRecipeError(error)) throw error
      fail('QC_FAILED')
    } finally {
      if (scratch && !this.retainScratch) await rm(scratch,{ recursive:true,force:true }).catch((error: unknown) => {
        this.ctx.logger.warn('Could not remove private OGC readback workspace',error)
      })
    }
  }

  private async claimApproval(parent: string, expected: BigIntStats, hash: string, receipt: string) {
    const dir = await open(parent,constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try {
      const held = '/proc/' + String(process.pid) + '/fd/' + String(dir.fd)
      if (!sameInode(await dir.stat({ bigint:true }),expected) || await realpath(held) !== parent) fail('PATH_DENIED')
      let claim
      try { claim = await open(join(held,'.ogc-submission-' + hash + '.json'),constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,0o600) }
      catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'EEXIST') fail('APPROVAL_CONSUMED')
        throw error
      }
      try { await claim.writeFile(receipt); await claim.sync(); await dir.sync() }
      finally { await claim.close() }
    } finally { await dir.close() }
  }

  private async rasterCheck(scratch: string, phase: 'plan' | 'verify',signal: AbortSignal) {
    const checked = await this.runLocal([
      bwrap,'--unshare-all','--unshare-user','--disable-userns','--die-with-parent','--new-session','--cap-drop','ALL',
      '--ro-bind','/usr','/usr','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64',
      '--dev-bind','/dev/null','/dev/null','--tmpfs','/tmp','--size','16777216','--tmpfs','/scratch',
      '--ro-bind',worker,'/app/backend.py','--ro-bind',scratch,'/job',
      '--chdir','/scratch','--remount-ro','/','--clearenv','--setenv','HOME','/scratch','--setenv','TMPDIR','/scratch',
      '--setenv','PROJ_NETWORK','OFF','--setenv','GDAL_DRIVER_PATH','disable','--setenv','GDAL_PAM_ENABLED','NO',
      '--setenv','GDAL_DISABLE_READDIR_ON_OPEN','EMPTY_DIR','--setenv','OPENBLAS_NUM_THREADS','1','--setenv','OMP_NUM_THREADS','1',
      prlimit,'--as=1073741824','--cpu=10','--fsize=2097152','--core=0','--nofile=64','--',
      python,'-I','-B','/app/backend.py',phase,
    ],scratch,signal)
    if (checked.code !== 0) fail('QC_FAILED')
    const result = workerReply.safeParse(JSON.parse(checked.stdout))
    if (!result.success) fail('QC_FAILED')
    if (result.data.status !== 'PASS') fail(result.data.status)
    return result.data
  }

  private async publish(parent: string, expected: BigIntStats, name: string, raster: Buffer, receipt: string,
    signal: AbortSignal, verify: () => Promise<void>) {
    const root = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    const held = `/proc/${process.pid}/fd/${root.fd}`
    let staged: string | undefined
    try {
      const current = await root.stat({ bigint: true })
      if (current.dev !== expected.dev || current.ino !== expected.ino || await realpath(held) !== parent) fail('PATH_DENIED')
      staged = await mkdtemp(join(held, '.' + prefix))
      for (const [file, content] of [['subset.tif', raster], ['receipt.json', Buffer.from(receipt)]] as const) {
        const path = join(staged, file)
        await writeFile(path, content, { flag: 'wx', mode: 0o600, signal })
        if (!(await readFile(path, { signal })).equals(content)) fail('QC_FAILED')
      }
      const identity = await lstat(staged, { bigint: true })
      const target = join(held, name)
      if (await maybeStat(target)) fail('OUTPUT_EXISTS')
      await verify()
      if (await realpath(held) !== parent) fail('PATH_DENIED')
      signal.throwIfAborted()
      // Finish and verify the atomic no-replace rename even if the caller cancels during the commit.
      try {
        const done = await this.runLocal([mv, '--no-copy', '--update=none-fail', '-T', '--', staged, target],
          parent, AbortSignal.timeout(5000))
        const placed = await maybeStat(target)
        if (done.code === 0 && placed?.isDirectory() && placed.dev === identity.dev && placed.ino === identity.ino &&
          await realpath(held) === parent) {
          staged = undefined
          return
        }
        if (done.code !== 0 && placed && (placed.dev !== identity.dev || placed.ino !== identity.ino)) fail('OUTPUT_EXISTS')
      } catch (error) {
        if (isRecipeError(error) && 'code' in error && error.code === 'OUTPUT_EXISTS') throw error
        this.recoveryRequired = true
        fail('RECOVERY_REQUIRED')
      }
      this.recoveryRequired = true
      fail('RECOVERY_REQUIRED')
    } finally {
      if (staged && !this.recoveryRequired) await rm(staged, { recursive: true, force: true }).catch((error: unknown) => {
        this.ctx.logger.warn('Could not remove private OGC publication staging', error)
      })
      await root.close()
    }
  }

  private async runLocal(argv: string[], cwd: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const env = Object.fromEntries(Object.keys(process.env).map(key => [key, undefined]))
    const handle = this.ctx.subprocess.spawn({ argv, cwd, signal, graceMs: 100, env,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 8192 }, stderr: { maxBytes: 16_384 } },
    })
    const done = handle.done.catch(() => undefined)
    const exited = await handle.waitForExit(AbortSignal.timeout(this.config.timeoutMs + 8000)).catch(() => false)
    if (!exited) {
      handle.terminate()
      this.retainScratch = !await handle.waitForExit(AbortSignal.timeout(2000)).catch(() => false)
      this.recoveryRequired = true
      fail('RECOVERY_REQUIRED')
    }
    signal.throwIfAborted()
    const result = await done
    const out = handle.collected.stdout?.readFrom(0)
    const err = handle.collected.stderr?.readFrom(0)
    if (!result || !out || !err || out.lossy || err.lossy) fail('QC_FAILED')
    return { code: result.exitCode, stdout: out.text }
  }
}

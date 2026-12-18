import type { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createHash,randomUUID } from 'node:crypto'
import { constants,type BigIntStats } from 'node:fs'
import { lstat,mkdir,mkdtemp,open,readdir,readFile,realpath,rm,stat,writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname,isAbsolute,join,relative,resolve,sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { artifacts,parameters,workerReply,type CubeArgs } from './contract.ts'
import type { Asset,Config,Mask } from './index.ts'

const app=dirname(fileURLToPath(import.meta.url))
const lockName='requirements.cp314-linux-x86_64.lock'
const digest=(data:Uint8Array)=>createHash('sha256').update(data).digest('hex')
const fileId=/^[a-z][a-z0-9_-]{0,63}$/u
const directoryName=/^[A-Za-z][A-Za-z0-9_-]{0,79}$/u
const messages={
  INVALID_SCHEMA:'Use approved GeoTIFF observations and closed cube parameters.',
  INVALID_TIME:'Use each registered acquisition instant in RFC3339 with known offset and up to six fractional digits.',
  INVALID_INTERVAL:'Use a positive window divisible by the bucket duration. Every acquisition must be inside [start,end).',
  DUPLICATE_TIMESTAMP:'Use one observation per UTC acquisition instant.',
  CRS_UNSUPPORTED:'Supply an explicit supported geographical or metre-based CRS.',
  GRID_MISMATCH:'Supply pixel-aligned north-up GeoTIFFs and QA with exactly the same CRS, transform, dimensions and area pixels.',
  FIELD_NOT_ALLOWED:'Use the registered raster band and a supported real scalar data type.',
  QA_REQUIRED:'Use the approved same-grid UInt8 mask with only valid 0 and 1 pixels.',
  UNIT_INCOMPATIBLE:'Use the same approved variable, unit, scale, offset and measurement kind.',
  UNAUTHORIZED_DATASET:'Use an approved source in the current writable Session workspace.',
  INPUT_CHANGED:'Use a stable single-file GeoTIFF without active companion files.',
  BUDGET_EXCEEDED:'Use fewer observations, a smaller grid or a shorter fixed window within deployment budgets.',
  BACKEND_UNAVAILABLE:'Configure the pinned local xarray and NetCDF backend.',
  OUTPUT_EXISTS:'Choose a new output directory.',
  QC_FAILED:'The output did not pass full NetCDF readback. Retry with verified inputs.',
  TIMEOUT:'The cube worker exceeded its deadline.',
  CANCELLED:'The cube was cancelled before publication.',
  RESULT_STATE_UNKNOWN:'Inspect the retained staging and output before retrying.',
  BUSY:'Wait for the active cube operation to finish.',
} as const
type Code=keyof typeof messages
function fail(code:Code):never { throw Object.assign(new Error(`${code}: ${messages[code]}`),{ code }) }
const probeReply=z.strictObject({ status:z.literal('ready'),lock_sha256:z.string().regex(/^[a-f0-9]{64}$/u) })

function inside(parent:string,path:string):boolean {
  const suffix=relative(parent,path)
  return suffix==='' || (!isAbsolute(suffix) && suffix!=='..' && !suffix.startsWith('..'+sep))
}
function sameFile(a:BigIntStats,b:BigIntStats):boolean {
  return a.dev===b.dev && a.ino===b.ino && a.size===b.size && a.mtimeNs===b.mtimeNs && a.ctimeNs===b.ctimeNs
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
  const base=path.slice(0,path.lastIndexOf('.'))
  for (const sidecar of [path+'.aux.xml',path+'.msk',path+'.ovr',base+'.tfw',base+'.wld',path+'w']) {
    if (await maybeStat(sidecar)) fail('INPUT_CHANGED')
  }
}
async function readPinned(path:string,cap:number,signal:AbortSignal,identity?:BigIntStats):Promise<Buffer> {
  signal.throwIfAborted()
  const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    if (await realpath(`/proc/self/fd/${handle.fd}`)!==path) fail('UNAUTHORIZED_DATASET')
    const before=await handle.stat({ bigint:true })
    if (!before.isFile() || before.size<1n) fail('INVALID_SCHEMA')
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

function validFile(id:string,path:string):void {
  if (!fileId.test(id) || !/^[^:\\\x00-\x1f]+\.tiff?$/iu.test(path)
    || path.split('/').some(part=>!part || part==='.' || part==='..') || path.length>512) fail('INVALID_SCHEMA')
}
function shortLabel(label:string,max:number):boolean {
  return label.length>0 && label.length<=max && !/[\x00-\x1f\x7f]/u.test(label)
}

const limitations=[
  'Mean weights eligible observations equally. Empty or insufficiently supported slices remain NoData.',
  'Coverage and uncertainty follow the supplied observation and QA masks.',
]

/** Owns authorized snapshots, one running backend and atomic directory publication. */
export class CubeRunner {
  private readonly lifetime=new AbortController()
  private readonly assets=new Map<string,Asset>()
  private readonly masks=new Map<string,Mask>()
  private pending?:Promise<unknown>
  private unknownExit=false
  private lockHash=''

  /** @param ctx - actual native Host services. @param config - approved asset set, backend and budgets. */
  constructor(private readonly ctx:Context,private readonly config:Config) {
    const { workspaceRoot,backendRoot,python,bubblewrap }=config
    if (process.platform!=='linux' || process.arch!=='x64' || !(ctx.subprocess instanceof LocalSubprocessRuntime)) fail('BACKEND_UNAVAILABLE')
    if (![workspaceRoot,backendRoot].every(path=>isAbsolute(path) && path!=='/' && resolve(path)===path)
      || inside(workspaceRoot,backendRoot) || ![python,bubblewrap].every(path=>path.startsWith('/usr/bin/') && resolve(path)===path)
      || config.assets.length<1 || config.assets.length>1000 || config.masks.length<1 || config.masks.length>1000) fail('INVALID_SCHEMA')
    for (const mask of config.masks) {
      validFile(mask.id,mask.path)
      if (this.masks.has(mask.id) || !shortLabel(mask.rule,256)) fail('INVALID_SCHEMA')
      this.masks.set(mask.id,{ ...mask })
    }
    for (const asset of config.assets) {
      validFile(asset.id,asset.path)
      const mask=this.masks.get(asset.qaId)
      if (this.assets.has(asset.id) || !mask || mask.path===asset.path || !shortLabel(asset.acquiredAt,40)
        || !shortLabel(asset.unit,64) || !/^[A-Za-z][A-Za-z0-9_-]{0,79}$/u.test(asset.variable)) fail('INVALID_SCHEMA')
      this.assets.set(asset.id,{ ...asset })
    }
  }

  /** Verify the pinned environment before making the tool visible. */
  async preflight():Promise<void> {
    for (const path of [this.config.workspaceRoot,this.config.backendRoot]) {
      if (await realpath(path)!==path || !(await stat(path)).isDirectory()) fail('BACKEND_UNAVAILABLE')
    }
    await Promise.all([this.config.python,this.config.bubblewrap,'/usr/bin/mv'].map(path=>this.ctx.subprocess.resolveExecutable(path)))
    this.lockHash=digest(await readFile(join(app,lockName)))
    const stage=await mkdtemp(join(tmpdir(),'gis-time-cube-'))
    try {
      const probe=probeReply.safeParse(await this.worker(stage,AbortSignal.timeout(this.config.timeoutMs),true))
      if (!probe.success || probe.data.lock_sha256!==this.lockHash) fail('BACKEND_UNAVAILABLE')
    } finally {
      if (!this.unknownExit) await rm(stage,{ recursive:true,force:true })
    }
  }

  /** @param args - validated cube request. @param exec - current native tool context. @returns a complete published cube receipt. */
  async execute(args:CubeArgs,exec:ToolRunContext) {
    if (this.unknownExit) fail('RESULT_STATE_UNKNOWN')
    if (this.pending) fail('BUSY')
    const operation=this.aggregate(args,exec)
    this.pending=operation
    try { return await operation }
    finally { delete this.pending }
  }

  /** Abort active work and wait for the managed process to settle. */
  async dispose():Promise<void> {
    this.lifetime.abort()
    await this.pending?.catch(()=>undefined)
  }

  private async aggregate(args:CubeArgs,exec:ToolRunContext) {
    const start=new Date().toISOString()
    const deadline=AbortSignal.timeout(this.config.timeoutMs)
    const signal=AbortSignal.any([exec.signal,this.lifetime.signal,deadline])
    const session=exec.agent?.session
    const workspace=this.config.workspaceRoot
    if (!session || session.id!==exec.agent.id || session.header.cwd!==workspace) fail('UNAUTHORIZED_DATASET')
    const verifyAccess=()=>{
      const policy=this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id)!==session || policy.workspaceRoot!==workspace || policy.mode==='read-only') fail('UNAUTHORIZED_DATASET')
    }
    verifyAccess()
    if (Object.keys(args).some(key=>!Object.hasOwn(parameters,key)) || !directoryName.test(args.output_dir)
      || !shortLabel(args.unit,64) || !shortLabel(args.window.start,40) || !shortLabel(args.window.end,40)
      || args.window.step_seconds<1 || args.window.step_seconds>31_622_400
      || args.observations.length<1 || args.min_valid<1 || args.min_valid>args.observations.length) fail('INVALID_SCHEMA')
    if (args.observations.length>this.config.maxObservations) fail('BUDGET_EXCEEDED')
    const pairs=args.observations.map((request)=>{
      const asset=this.assets.get(request.asset_ref)
      if (!asset) fail('UNAUTHORIZED_DATASET')
      const mask=this.masks.get(request.qa_ref)
      if (!mask || asset.qaId!==request.qa_ref) fail('QA_REQUIRED')
      if (asset.band!==request.band) fail('FIELD_NOT_ALLOWED')
      if (!shortLabel(request.acquired_at,40)) fail('INVALID_TIME')
      if (asset.unit!==args.unit || asset.measurementKind!==args.measurement_kind) fail('UNIT_INCOMPATIBLE')
      return { request,asset,mask }
    })
    const variable=pairs[0]?.asset.variable
    if (!variable || pairs.some(pair=>pair.asset.variable!==variable)) fail('UNIT_INCOMPATIBLE')

    const outputRoot=join(workspace,'runs')
    const rootStat=await maybeStat(outputRoot)
    if (!rootStat?.isDirectory() || await realpath(outputRoot).catch(()=>undefined)!==outputRoot) fail('UNAUTHORIZED_DATASET')
    const outputDir='runs/'+args.output_dir
    const target=join(outputRoot,args.output_dir)
    const runtime=await mkdtemp(join(tmpdir(),'gis-time-cube-'))
    try {
      signal.throwIfAborted()
      if (await maybeStat(target)) fail('OUTPUT_EXISTS')
      let inputBytes=0
      const liveInputs=new Map<string,BigIntStats>()
      const take=async(path:string,filename:string)=>{
        const full=join(workspace,path)
        const version=await maybeStat(full)
        if (!version?.isFile() || await realpath(full)!==full) fail('UNAUTHORIZED_DATASET')
        await unchanged(full,liveInputs.get(full) ?? version)
        const data=await readPinned(full,this.config.maxInputBytes-inputBytes,signal,version)
        if (!['49492a00','4d4d002a','49492b00','4d4d002b'].includes(data.subarray(0,4).toString('hex'))) fail('INVALID_SCHEMA')
        inputBytes+=data.length
        await unchanged(full,version)
        await writeFile(join(runtime,filename),data,{ flag:'wx',mode:0o400,signal })
        liveInputs.set(full,version)
        return { sha256:digest(data),bytes:data.length }
      }
      const frozen=[]
      for (const [index,{ request,asset,mask }] of pairs.entries()) {
        const input=await take(asset.path,`data-${index}.tif`)
        const qa=await take(mask.path,`qa-${index}.tif`)
        frozen.push({ ...request,registered_at:asset.acquiredAt,variable:asset.variable,unit:asset.unit,
          measurement_kind:asset.measurementKind,input_sha256:input.sha256,input_bytes:input.bytes,
          qa_sha256:qa.sha256,qa_bytes:qa.bytes,qa_rule:mask.rule })
      }
      const runId=randomUUID()
      await mkdir(join(runtime,'out'),{ mode:0o700 })
      await writeFile(join(runtime,'job.json'),JSON.stringify({
        observations:frozen,request:{ window:args.window,operation:args.operation,measurement_kind:args.measurement_kind,
          unit:args.unit,min_valid:args.min_valid },
        limits:{ max_cells:this.config.maxCellsPerGrid,max_cell_observations:this.config.maxCellObservations,
          max_output_cells:this.config.maxOutputCells,max_bins:this.config.maxBins,max_output_bytes:this.config.maxOutputBytes },
        execution:{ run_id:runId,session_id:session.id,call_id:exec.callId,started_at:start },
      }),{ flag:'wx',mode:0o400,signal })
      const raw=await this.worker(runtime,signal,false)
      const parsed=workerReply.safeParse(raw)
      if (!parsed.success) fail('QC_FAILED')
      const value=parsed.data
      if (value.status==='error') fail(value.code)
      const { summary,grid,axis,backend }=value
      if (backend.lock_sha256!==this.lockHash || value.variable!==variable
        || value.unit!==(args.operation==='count'?'1':args.unit)
        || summary.observations!==pairs.length || axis.step_seconds!==args.window.step_seconds
        || axis.bins!==summary.bins || axis.bins>this.config.maxBins
        || summary.n_valid+summary.n_excluded_qa+summary.n_nodata!==summary.n_total
        || summary.n_total!==grid.height*grid.width*pairs.length
        || summary.output_cells!==grid.height*grid.width*axis.bins
        || summary.unsupported_cells>summary.output_cells || summary.empty_bins>summary.bins) fail('QC_FAILED')
      const data=await this.readOutputs(join(runtime,'out'),value.artifacts,signal)
      await this.publish(outputRoot,rootStat,args.output_dir,data,signal,async()=>{
        for (const [path,version] of liveInputs) await unchanged(path,version)
        verifyAccess()
      })
      return {
        schema_version:'1' as const,status:'SUCCEEDED' as const,tool_id:'cube.aggregate_rasters' as const,
        run_id:runId,session_id:String(session.id),call_id:String(exec.callId),output_dir:outputDir,
        operation:args.operation,unit:value.unit,variable,grid_identity:grid,time_axis:axis,summary,backend,
        source_evidence:outputDir+'/manifest.json',
        artifacts:value.artifacts.map(item=>({ path:outputDir+'/'+item.name,sha256:item.sha256,bytes:item.bytes })),
        qc:{ status:'PASS' as const,readback:true },scientific_status:'UNVERIFIED' as const,limitations:[...limitations],
      }
    } catch(error) {
      if (this.unknownExit) fail('RESULT_STATE_UNKNOWN')
      if (signal.aborted) fail(exec.signal.aborted || this.lifetime.signal.aborted?'CANCELLED':'TIMEOUT')
      if (error instanceof Error && 'code' in error && typeof error.code==='string' && Object.hasOwn(messages,error.code)) throw error
      fail('QC_FAILED')
    } finally {
      if (!this.unknownExit) await rm(runtime,{ recursive:true,force:true }).catch((error: unknown)=>{
        this.ctx.logger.warn('time cube could not remove its private staging directory',error)
      })
    }
  }

  private async readOutputs(out:string,index:ReadonlyArray<{ name:string;sha256:string;bytes:number }>,signal:AbortSignal) {
    const names=await readdir(out)
    if (names.length!==artifacts.length || new Set(index.map(file=>file.name)).size!==artifacts.length
      || !artifacts.every(name=>names.includes(name))) fail('QC_FAILED')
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

  private async publish(parent:string,approved:BigIntStats,output:string,data:ReadonlyMap<string,Buffer>,signal:AbortSignal,
    verify:()=>Promise<void>) {
    const root=await open(parent,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW)
    const held=`/proc/${process.pid}/fd/${root.fd}`
    let staged:string|undefined
    try {
      const opened=await root.stat({ bigint:true })
      if (opened.dev!==approved.dev || opened.ino!==approved.ino || await realpath(held)!==parent) fail('UNAUTHORIZED_DATASET')
      staged=await mkdtemp(join(held,'.gis-time-cube-'))
      for (const [name,bytes] of data) await writeFile(join(staged,name),bytes,{ flag:'wx',mode:0o600,signal })
      const target=join(held,output)
      const directory=await lstat(staged,{ bigint:true })
      if (!directory.isDirectory() || await realpath(held)!==parent) fail('UNAUTHORIZED_DATASET')
      if (await maybeStat(target)) fail('OUTPUT_EXISTS')
      await verify()
      if (await realpath(held)!==parent) fail('UNAUTHORIZED_DATASET')
      signal.throwIfAborted()
      // Settle the atomic rename before honoring any further cancellation.
      const done=await this.runLocal(['/usr/bin/mv','--no-copy','--update=none-fail','-T','--',staged,target],
        parent,AbortSignal.timeout(this.config.timeoutMs)).catch(()=>{
        this.unknownExit=true
        fail('RESULT_STATE_UNKNOWN')
      })
      const placed=await maybeStat(target).catch(()=>{
        this.unknownExit=true
        fail('RESULT_STATE_UNKNOWN')
      })
      if (done.exitCode===0 && placed?.isDirectory() && placed.dev===directory.dev && placed.ino===directory.ino
        && await realpath(held).catch(()=>undefined)===parent) return
      if (done.exitCode!==0 && placed && (placed.dev!==directory.dev || placed.ino!==directory.ino)) fail('OUTPUT_EXISTS')
      this.unknownExit=true
      fail('RESULT_STATE_UNKNOWN')
    } finally {
      if (staged && !this.unknownExit) await rm(staged,{ recursive:true,force:true }).catch((error: unknown)=>{
        this.ctx.logger.warn('time cube could not remove workspace staging',error)
      })
      await root.close().catch((error: unknown)=>{ this.ctx.logger.warn('time cube could not close its workspace descriptor',error) })
    }
  }

  private async worker(stage:string,signal:AbortSignal,probe:boolean):Promise<unknown> {
    const argv=[this.config.bubblewrap,'--unshare-all','--die-with-parent','--new-session','--cap-drop','ALL',
      '--ro-bind','/usr','/usr','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64',
      '--dev','/dev','--proc','/proc','--tmpfs','/tmp','--dir','/app',
      '--ro-bind',join(app,'backend.py'),'/app/backend.py','--ro-bind',join(app,'backend-profile.json'),'/app/backend-profile.json',
      '--ro-bind',join(app,lockName),'/app/'+lockName,'--ro-bind',this.config.backendRoot,'/deps',
      '--ro-bind',stage,'/job',...(probe?[]:['--bind',join(stage,'out'),'/job/out']),
      '--chdir','/job','--clearenv','--setenv','HOME','/tmp','--setenv','XDG_CACHE_HOME','/tmp',
      '--setenv','PROJ_NETWORK','OFF','--setenv','GDAL_PAM_ENABLED','NO','--setenv','GDAL_DRIVER_PATH','disable',
      '--setenv','GDAL_DISABLE_READDIR_ON_OPEN','EMPTY_DIR','--setenv','OPENBLAS_NUM_THREADS','1','--setenv','OMP_NUM_THREADS','1',
      this.config.python,'-I','-S','-B','/app/backend.py',...(probe?['--probe']:[])]
    const { exitCode,stdout }=await this.runLocal(argv,stage,signal)
    signal.throwIfAborted()
    if (exitCode!==0) fail('BACKEND_UNAVAILABLE')
    return JSON.parse(stdout)
  }

  private async runLocal(argv:string[],cwd:string,signal:AbortSignal) {
    const handle=this.ctx.subprocess.spawn({ argv,cwd,signal,graceMs:100,env:{},
      stdio:{ stdin:'ignore',stdout:{ maxBytes:32_768 },stderr:{ maxBytes:8192 } } })
    const [done,exit]=await Promise.allSettled([handle.done,handle.waitForExit()])
    if (exit.status!=='fulfilled' || !exit.value) {
      handle.terminate()
      this.unknownExit=true
      fail('RESULT_STATE_UNKNOWN')
    }
    const stream=handle.collected.stdout?.readFrom(0)
    if (done.status!=='fulfilled' || !stream || stream.lossy) {
      signal.throwIfAborted()
      fail('BACKEND_UNAVAILABLE')
    }
    return { exitCode:done.value.exitCode,stdout:stream.text }
  }
}

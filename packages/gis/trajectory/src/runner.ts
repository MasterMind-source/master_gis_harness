import type { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createHash, randomUUID } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat,mkdir,mkdtemp,open,readdir,realpath,rm,stat,writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute,join,resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { artifactNames,prepareArgs,workerReply,type PrepareArgs } from './contract.ts'
import type { Config,Dataset } from './index.ts'

const backend=fileURLToPath(new URL('./backend.py',import.meta.url))
const knownIdentifier=/^[A-Za-z_][A-Za-z0-9_]{0,62}$/u
const outputName=/^[A-Za-z][A-Za-z0-9_-]{0,79}$/u
const fastFingerprint=(data:Uint8Array)=>createHash('sha256').update(data).digest('hex')
const messages={
  INVALID_SCHEMA:'Use an approved point asset, closed preparation arguments and a positive microsecond-resolution gap.',
  UNAUTHORIZED_DATASET:'Select a registered asset and a writable authenticated Session workspace.',
  FIELD_NOT_ALLOWED:'Use the registered layer and distinct string fields for source row, object and observation time.',
  INVALID_TIME:'Supply valid RFC3339 observation times with known offsets and up to six fractional digits.',
  TIMEZONE_ROUNDTRIP_FAILED:'The prepared GeoPackage did not preserve the UTC timestamp on readback.',
  CRS_UNSUPPORTED:'Use the registered WGS84 UTM metre CRS and keep each point within its approved bounds.',
  GEOMETRY_INVALID:'Supply finite nonempty 2D Point geometries.',
  DUPLICATE_ROW_ID:'Every observation must have a unique source row ID.',
  DUPLICATE_TIMESTAMP_CONFLICT:'Resolve conflicting or disallowed observations at the same object and UTC instant.',
  INPUT_CHANGED:'Use a stable, single-file GeoPackage with no active journal or sidecars.',
  BUDGET_EXCEEDED:'Use a smaller approved snapshot or an authorized larger deployment budget.',
  BACKEND_UNAVAILABLE:'Check the pinned GDAL, Python and Linux sandbox runtime.',
  OUTPUT_EXISTS:'Choose a new output directory in the Session workspace.',
  QC_FAILED:'The prepared data did not pass readback. No output was published.',
  TIMEOUT:'Preparation stopped after its deadline.',
  CANCELLED:'Preparation cancelled before publication.',
  RESULT_STATE_UNKNOWN:'Inspect the retained staging and output before retrying.',
  BUSY:'Wait until the active preparation finishes.',
} as const
type Code=keyof typeof messages
function fail(code:Code):never { throw Object.assign(new Error(`${code}: ${messages[code]}`),{ code }) }

async function maybeStat(path:string):Promise<BigIntStats|undefined> {
  try { return await lstat(path,{ bigint:true }) }
  catch(error) {
    if (error instanceof Error && 'code' in error && error.code==='ENOENT') return undefined
    throw error
  }
}
function sameFile(a:BigIntStats,b:BigIntStats):boolean {
  return a.dev===b.dev && a.ino===b.ino && a.size===b.size && a.ctimeNs===b.ctimeNs && a.mtimeNs===b.mtimeNs
}
async function unchanged(path:string,before:BigIntStats):Promise<void> {
  const after=await maybeStat(path)
  if (!after || !sameFile(before,after) || await realpath(path)!==path) fail('INPUT_CHANGED')
  for (const suffix of ['-wal','-shm','-journal']) if (await maybeStat(path+suffix)) fail('INPUT_CHANGED')
}

async function readPinned(path:string,cap:number,signal:AbortSignal,source?:BigIntStats):Promise<Buffer> {
  signal.throwIfAborted()
  const held=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    if (await realpath(`/proc/self/fd/${held.fd}`)!==path) fail('UNAUTHORIZED_DATASET')
    const before=await held.stat({ bigint:true })
    if (!before.isFile() || before.size<1n) fail('INVALID_SCHEMA')
    if (before.size>cap) fail('BUDGET_EXCEEDED')
    if (source && !sameFile(before,source)) fail('INPUT_CHANGED')
    const bytes=Buffer.allocUnsafe(Number(before.size))
    let offset=0
    while(offset<bytes.length) {
      signal.throwIfAborted()
      const { bytesRead }=await held.read(bytes,offset,Math.min(262_144,bytes.length-offset),offset)
      if (!bytesRead) fail('INPUT_CHANGED')
      offset+=bytesRead
    }
    if (!sameFile(before,await held.stat({ bigint:true }))) fail('INPUT_CHANGED')
    return bytes
  } finally { await held.close() }
}

function validateDataset(dataset:Dataset):void {
  const fields=[dataset.row_id,dataset.object_id,dataset.observed_at]
  const utm=(dataset.epsg>=32601 && dataset.epsg<=32660)||(dataset.epsg>=32701 && dataset.epsg<=32760)
  const [left,bottom,right,top]=dataset.bounds
  if (!/^[a-z][a-z0-9_-]{0,63}$/u.test(dataset.id) || !/^[^:\\\x00-\x1f]+\.gpkg$/u.test(dataset.path)
    || dataset.path.split('/').some(part=>!part || part==='.' || part==='..')
    || !knownIdentifier.test(dataset.layer) || !fields.every(field=>knownIdentifier.test(field))
    || new Set(fields).size!==3 || !Number.isSafeInteger(dataset.epsg) || !utm
    || dataset.bounds.length!==4 || !dataset.bounds.every(Number.isFinite)
    || left===undefined || bottom===undefined || right===undefined || top===undefined
    || left<100_000 || left>=right || right>900_000 || bottom<0 || bottom>=top || top>10_000_000) fail('INVALID_SCHEMA')
}

function validateArgs(args:PrepareArgs,dataset:Dataset):number {
  if (Object.keys(args).some(key=>!Object.hasOwn(prepareArgs,key)) || !outputName.test(args.output_dir)) fail('INVALID_SCHEMA')
  if (args.layer!==dataset.layer || args.fields.row_id!==dataset.row_id || args.fields.object_id!==dataset.object_id
    || args.fields.observed_at!==dataset.observed_at) fail('FIELD_NOT_ALLOWED')
  if (args.max_gap_seconds<=0 || args.max_gap_seconds>604_800 || !/^\d+(?:\.\d{1,6})?$/u.test(String(args.max_gap_seconds))) fail('INVALID_SCHEMA')
  return Math.round(args.max_gap_seconds*1_000_000)
}

/** Owns the isolated GDAL worker and the atomic directory publication boundary. */
export class TrajectoryRunner {
  private readonly lifetime=new AbortController()
  private readonly datasets=new Map<string,Dataset>()
  private pending?:Promise<unknown>
  private unknownExit=false

  /** @param ctx - real native Host services. @param config - approved registrations and finite budgets. */
  constructor(private readonly ctx:Context,private readonly config:Config) {
    const { workspaceRoot,python,bubblewrap,gdalVersion }=config
    if (process.platform!=='linux' || !(ctx.subprocess instanceof LocalSubprocessRuntime)) fail('BACKEND_UNAVAILABLE')
    if (!isAbsolute(workspaceRoot) || workspaceRoot==='/' || resolve(workspaceRoot)!==workspaceRoot
      || ![python,bubblewrap].every(path=>path.startsWith('/usr/bin/') && resolve(path)===path)
      || !/^\d+\.\d+\.\d+$/u.test(gdalVersion)) fail('INVALID_SCHEMA')
    if (config.datasets.length<1 || config.datasets.length>64) fail('INVALID_SCHEMA')
    for (const asset of config.datasets) {
      validateDataset(asset)
      if (this.datasets.has(asset.id)) fail('INVALID_SCHEMA')
      this.datasets.set(asset.id,structuredClone(asset))
    }
  }

  /** Check the installed paths before making the tool visible. */
  async preflight():Promise<void> {
    if (await realpath(this.config.workspaceRoot)!==this.config.workspaceRoot
      || !(await stat(this.config.workspaceRoot)).isDirectory() || !(await stat(backend)).isFile()) fail('BACKEND_UNAVAILABLE')
    await Promise.all([this.config.python,this.config.bubblewrap,'/usr/bin/mv'].map(path=>this.ctx.subprocess.resolveExecutable(path)))
  }

  /**
   * @param args - validated preparation request.
   * @param exec - current tool execution identity and signal.
   * @returns a verified published receipt.
   */
  async execute(args:PrepareArgs,exec:ToolRunContext) {
    if (this.unknownExit) fail('RESULT_STATE_UNKNOWN')
    if (this.pending) fail('BUSY')
    const operation=this.prepare(args,exec)
    this.pending=operation
    try { return await operation }
    finally { delete this.pending }
  }

  /** Abort and await outstanding managed work. Committed outputs remain published. */
  async dispose():Promise<void> {
    this.lifetime.abort()
    await this.pending?.catch(()=>undefined)
  }

  private async prepare(args:PrepareArgs,exec:ToolRunContext) {
    const deadline=AbortSignal.timeout(this.config.timeoutMs)
    const signal=AbortSignal.any([exec.signal,this.lifetime.signal,deadline])
    const session=exec.agent?.session
    const workspace=this.config.workspaceRoot
    const asset=this.datasets.get(args.input_ref)
    if (!asset || !session || session.id!==exec.agent.id || this.ctx.sessions.get(session.id)!==session
      || session.header.cwd!==workspace) fail('UNAUTHORIZED_DATASET')
    this.assertWritable(session,workspace)
    const gapMicros=validateArgs(args,asset)
    const sourcePath=join(workspace,asset.path)
    const target=join(workspace,args.output_dir)
    const runtime=await mkdtemp(join(tmpdir(),'gis-trajectory-'))
    try {
      signal.throwIfAborted()
      if (await maybeStat(target)) fail('OUTPUT_EXISTS')
      const before=await maybeStat(sourcePath)
      if (!before?.isFile() || await realpath(sourcePath)!==sourcePath) fail('UNAUTHORIZED_DATASET')
      await unchanged(sourcePath,before)
      const snapshot=await readPinned(sourcePath,this.config.maxSourceBytes,signal,before)
      if (snapshot.length<512 || snapshot.subarray(0,16).toString('latin1')!=='SQLite format 3\0'
        || !['47504b47','47503130','47503131'].includes(snapshot.subarray(68,72).toString('hex'))) fail('INVALID_SCHEMA')
      if (snapshot[18]!==1 || snapshot[19]!==1) fail('INPUT_CHANGED')
      await unchanged(sourcePath,before)
      const runId=randomUUID()
      const source={ id:asset.id,sha256:fastFingerprint(snapshot),bytes:snapshot.length }
      await mkdir(join(runtime,'out'),{ mode:0o700 })
      await writeFile(join(runtime,'source.gpkg'),snapshot,{ flag:'wx',mode:0o400,signal })
      await writeFile(join(runtime,'job.json'),JSON.stringify({
        dataset:asset,request:{ fields:args.fields,duplicate_policy:args.duplicate_policy,outlier_policy:args.outlier_policy },
        source,gap_micros:gapMicros,gdal_version:this.config.gdalVersion,
        max_rows:this.config.maxRows,max_objects:this.config.maxObjects,max_segments:this.config.maxSegments,
        max_output_bytes:this.config.maxOutputBytes,
        execution:{ run_id:runId,session_id:session.id,call_id:exec.callId },
      }),{ flag:'wx',mode:0o400,signal })
      const response=await this.runGdal(runtime,signal)
      if (response.status==='error') fail(response.code)
      const { summary }=response
      if (summary.input_rows!==summary.points+summary.collapsed || summary.segments>summary.points
        || summary.objects>summary.segments || summary.singletons>summary.segments
        || summary.input_rows>this.config.maxRows || response.gdal!==this.config.gdalVersion) fail('QC_FAILED')
      const data=await this.readOutputs(join(runtime,'out'),response.artifacts,signal)
      await this.publish(workspace,args.output_dir,data,signal,async()=>{
        await unchanged(sourcePath,before)
        if (this.ctx.sessions.get(session.id)!==session) fail('UNAUTHORIZED_DATASET')
        this.assertWritable(session,workspace)
      })
      return {
        schema_version:'1' as const,status:'SUCCEEDED' as const,tool_id:'trajectory.prepare' as const,
        run_id:runId,call_id:String(exec.callId),session_id:String(session.id),output_dir:args.output_dir,
        scientific_status:'UNVERIFIED' as const,input_identities:[source],
        algorithm_identity:{ id:'utc-gap-v1',gdal:response.gdal,proj:response.proj },
        artifacts:response.artifacts.map(item=>({
          path:`${args.output_dir}/${item.name}`,bytes:item.bytes,sha256:item.sha256,
        })),
        summary,qc:{ status:'PASS' as const,readback:true },
        source_evidence:args.output_dir+'/audit.csv',
        limitations:['Positions and sampling support come from the source. Gaps and single-point segments are retained.'],
      }
    } catch(error) {
      if (this.unknownExit) fail('RESULT_STATE_UNKNOWN')
      if (signal.aborted) fail(exec.signal.aborted || this.lifetime.signal.aborted ? 'CANCELLED':'TIMEOUT')
      if (error instanceof Error && 'code' in error && typeof error.code==='string' && Object.hasOwn(messages,error.code)) throw error
      fail('QC_FAILED')
    } finally {
      if (!this.unknownExit) await rm(runtime,{ recursive:true,force:true }).catch((error: unknown)=>{
        this.ctx.logger.warn('trajectory.prepare could not remove its private staging directory',error)
      })
    }
  }

  private assertWritable(session:NonNullable<ToolRunContext['agent']>['session'],workspace:string):void {
    const approval=this.ctx.sandboxPolicy.resolve({ session })
    if (approval.mode==='read-only' || approval.workspaceRoot!==workspace) fail('UNAUTHORIZED_DATASET')
  }

  private async runGdal(runtime:string,signal:AbortSignal) {
    const argv=[this.config.bubblewrap,'--unshare-all','--die-with-parent','--new-session','--cap-drop','ALL',
      '--ro-bind','/usr','/usr','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64',
      '--proc','/proc','--dev','/dev','--tmpfs','/tmp','--dir','/app','--ro-bind',backend,'/app/backend.py',
      '--ro-bind',runtime,'/job','--bind',join(runtime,'out'),'/job/out','--chdir','/job','--clearenv',
      '--setenv','GDAL_DRIVER_PATH','disable','--setenv','GDAL_PAM_ENABLED','NO','--setenv','PROJ_NETWORK','OFF',
      '--setenv','OGR_CURRENT_DATE','2000-01-01T00:00:00.000Z',
      '--setenv','OPENBLAS_NUM_THREADS','1','--setenv','GDAL_NUM_THREADS','1',
      this.config.python,'-I','-B','/app/backend.py']
    const { exitCode,stdout }=await this.runLocal(argv,runtime,signal)
    signal.throwIfAborted()
    if (exitCode!==0) fail('BACKEND_UNAVAILABLE')
    const parsed=workerReply.safeParse(JSON.parse(stdout))
    if (!parsed.success) fail('QC_FAILED')
    return parsed.data
  }

  private async readOutputs(out:string,artifacts:ReadonlyArray<{ name:string;sha256:string;bytes:number }>,signal:AbortSignal) {
    const names=await readdir(out)
    if (names.length!==artifactNames.length || new Set(artifacts.map(item=>item.name)).size!==artifactNames.length
      || !artifactNames.every(name=>names.includes(name))) fail('QC_FAILED')
    const output=new Map<string,Buffer>()
    let used=0
    for (const item of artifacts) {
      const bytes=await readPinned(join(out,item.name),this.config.maxOutputBytes-used,signal)
      if (bytes.length!==item.bytes || fastFingerprint(bytes)!==item.sha256) fail('QC_FAILED')
      used+=bytes.length
      output.set(item.name,bytes)
    }
    return output
  }

  private async publish(workspace:string,output:string,data:ReadonlyMap<string,Buffer>,signal:AbortSignal,
    checkPermission:()=>Promise<void>) {
    const root=await open(workspace,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW)
    const held=`/proc/${process.pid}/fd/${root.fd}`
    let staged:string|undefined
    try {
      if (await realpath(held)!==workspace) fail('UNAUTHORIZED_DATASET')
      staged=await mkdtemp(join(held,'.gis-trajectory-'))
      for (const [name,bytes] of data) await writeFile(join(staged,name),bytes,{ flag:'wx',mode:0o600,signal })
      const directory=await lstat(staged,{ bigint:true })
      if (!directory.isDirectory() || await realpath(held)!==workspace) fail('UNAUTHORIZED_DATASET')
      const resultPath=join(held,output)
      if (await maybeStat(resultPath)) fail('OUTPUT_EXISTS')
      await checkPermission()
      signal.throwIfAborted()
      // After starting the atomic rename, settle its outcome before honoring further cancellation.
      const state=await this.runLocal(['/usr/bin/mv','--no-copy','--update=none-fail','-T','--',staged,resultPath],
        workspace,AbortSignal.timeout(this.config.timeoutMs)).catch(()=>{
        this.unknownExit=true
        fail('RESULT_STATE_UNKNOWN')
      })
      const result=await maybeStat(resultPath).catch(()=>{
        this.unknownExit=true
        fail('RESULT_STATE_UNKNOWN')
      })
      if (state.exitCode===0 && result?.isDirectory() && result.dev===directory.dev && result.ino===directory.ino
        && await realpath(held).catch(()=>undefined)===workspace) return
      if (state.exitCode!==0 && result && (result.dev!==directory.dev || result.ino!==directory.ino)) fail('OUTPUT_EXISTS')
      this.unknownExit=true
      fail('RESULT_STATE_UNKNOWN')
    } finally {
      if (staged && !this.unknownExit) await rm(staged,{ recursive:true,force:true }).catch((error: unknown)=>{
        this.ctx.logger.warn('trajectory.prepare could not remove its workspace staging directory',error)
      })
      await root.close().catch((error: unknown)=>{
        this.ctx.logger.warn('trajectory.prepare could not close its workspace descriptor',error)
      })
    }
  }

  private async runLocal(argv:string[],cwd:string,signal:AbortSignal) {
    const child=this.ctx.subprocess.spawn({ argv,cwd,signal,graceMs:100,env:{},
      stdio:{ stdin:'ignore',stdout:{ maxBytes:16_384 },stderr:{ maxBytes:4096 } } })
    const [done,exit]=await Promise.allSettled([child.done,child.waitForExit()])
    if (exit.status!=='fulfilled' || !exit.value) {
      child.terminate()
      this.unknownExit=true
      fail('RESULT_STATE_UNKNOWN')
    }
    const stdout=child.collected.stdout?.readFrom(0)
    if (done.status!=='fulfilled' || !stdout || stdout.lossy) {
      signal.throwIfAborted()
      fail('BACKEND_UNAVAILABLE')
    }
    return { exitCode:done.value.exitCode,stdout:stdout.text }
  }
}

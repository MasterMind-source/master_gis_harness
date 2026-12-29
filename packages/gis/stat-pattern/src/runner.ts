import { artifactReceipt, governance } from './v8.ts'
import { SandboxError, pinnedPath, usesOci, publishArtifacts, runStaged } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'

import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createHash,randomUUID } from 'node:crypto'
import { constants,type BigIntStats } from 'node:fs'
import { lstat, mkdtemp, open, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname,isAbsolute,join,relative,resolve,sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { analyzeParameters,inspectParameters,workerReply,type AnalyzeArgs,type InspectArgs,type Method } from './contract.ts'
import { decodedReference } from './decoded-source.ts'
import type { Config,Dataset } from './index.ts'

const app=dirname(fileURLToPath(import.meta.url))
const worker=join(app,'backend.py')

const lockName='requirements.cp314-linux-x86_64.lock'
const digest=(bytes:Uint8Array)=>createHash('sha256').update(bytes).digest('hex')
const identifier=/^[A-Za-z_][A-Za-z0-9_]{0,62}$/u
const namePattern=/^[A-Za-z0-9][A-Za-z0-9_-]{0,74}\.json$/u
const statReadback = z.object({
  weights: z.object({ effective_n: z.int().positive(), directed_edges: z.int().nonnegative() }),
  analysis: z.object({ I: z.number(), p_value: z.number().min(0).max(1) }).nullable(),
})
const messages={
  INVALID_INPUT:'Use an approved polygon dataset, registered fields and supported query parameters.',
  INVALID_GEOMETRY:'Provide valid nonempty 2D polygon observations.',
  WEIGHTS_INVALID:'The spatial contiguity graph did not pass the neighborhood checks.',
  ISLANDS_PRESENT:'The effective observation set contains islands. Review weights before inference.',
  CONSTANT_FIELD:'Provide a nonconstant numeric observation field.',
  DEPENDENCY_UNAVAILABLE:'Configure the pinned Python backend from the published wheel lock.',
  INSUFFICIENT_SAMPLE:'Global Moran inference requires at least four eligible observations.',
  RESOURCE_LIMIT:'Use a smaller approved snapshot or a permitted resource budget.',
  UNAUTHORIZED_DATASET:'Use an attached Session and a registered dataset in its approved workspace.',
  INPUT_CHANGED:'Use a stable single-file GeoPackage without active sidecars.',
  OUTPUT_CONFLICT:'Choose an unused JSON receipt filename.',
  QC_FAILED:'The statistical result or receipt did not pass readback.',
  CANCELLED:'The analysis stopped before committing a receipt.',
  TIMEOUT:'The analysis exceeded the deployment deadline.',
  RESULT_STATE_UNKNOWN:'Inspect the worker and any retained receipt before retrying.',
  BUSY:'Wait for the active spatial statistics request to finish.',
} as const
type Code=keyof typeof messages
type Phase='validating'|'weights'|'analyzing'|'writing'|'qc'
function fail(code:Code,phase:Phase='validating'):never {
  throw Object.assign(new Error(`${code} [${phase}]: ${messages[code]}`),{ code })
}

type Request={
  input_ref:InspectArgs['input_ref']
  layer:string
  id_field:string
  value_field?:string
  method:Method
  row_standardize:boolean
  permutations?:number
  seed?:number
  missing_policy?:'exclude'|'reject'
  output_name?:string
}

const probeResult=z.strictObject({ status:z.literal('ready'),lock_sha256:z.string().regex(/^[a-f0-9]{64}$/u) })

function inside(root:string,path:string):boolean {
  const sub=relative(root,path)
  return sub==='' || (!isAbsolute(sub) && sub!=='..' && !sub.startsWith('..'+sep))
}
function fileVersion(a:BigIntStats,b:BigIntStats):boolean {
  return a.dev===b.dev && a.ino===b.ino && a.size===b.size && a.ctimeNs===b.ctimeNs && a.mtimeNs===b.mtimeNs
}
async function maybeStat(path:string):Promise<BigIntStats|undefined> {
  try { return await lstat(path,{ bigint:true }) }
  catch(error) {
    if (error instanceof Error && 'code' in error && error.code==='ENOENT') return undefined
    throw error
  }
}
async function checkSource(path:string,before:BigIntStats):Promise<void> {
  const now=await maybeStat(path)
  if (!now || !fileVersion(now,before) || await realpath(path)!==path) fail('INPUT_CHANGED')
  for (const suffix of ['-wal','-shm','-journal']) if (await maybeStat(path+suffix)) fail('INPUT_CHANGED')
}

async function snapshot(path:string,limit:number,signal:AbortSignal,parquet:boolean) {
  const before=await maybeStat(path)
  if (!before?.isFile() || await realpath(path)!==path) fail('UNAUTHORIZED_DATASET')
  await checkSource(path,before)
  const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    if (await pinnedPath(handle, path)!==path) fail('UNAUTHORIZED_DATASET')
    if (!fileVersion(await handle.stat({ bigint:true }),before)) fail('INPUT_CHANGED')
    if (before.size<512n || before.size>limit) fail('RESOURCE_LIMIT')
    const bytes=Buffer.allocUnsafe(Number(before.size))
    let offset=0
    while(offset<bytes.length) {
      signal.throwIfAborted()
      const { bytesRead }=await handle.read(bytes,offset,Math.min(262_144,bytes.length-offset),offset)
      if (!bytesRead) fail('INPUT_CHANGED')
      offset+=bytesRead
    }
    if (!fileVersion(await handle.stat({ bigint:true }),before)) fail('INPUT_CHANGED')
    await checkSource(path,before)
    if (parquet) {
      if (bytes.subarray(0,4).toString()!=='PAR1' || bytes.subarray(-4).toString()!=='PAR1') fail('INVALID_INPUT')
      return { bytes,before }
    }
    if (bytes.subarray(0,16).toString('latin1')!=='SQLite format 3\0'
      || !['47504b47','47503130','47503131'].includes(bytes.subarray(68,72).toString('hex'))) fail('INVALID_INPUT')
    if (bytes[18]!==1 || bytes[19]!==1) fail('INPUT_CHANGED')
    return { bytes,before }
  } finally { await handle.close() }
}

function validateDataset(dataset:Dataset):void {
  if (!/^[a-z][a-z0-9_-]{0,63}$/u.test(dataset.id) || !/^[^:\\\x00-\x1f]+\.(?:gpkg|(?:geo)?parquet)$/iu.test(dataset.path)
    || dataset.path.split('/').some(part=>!part || part==='.' || part==='..')
    || ![dataset.layer,dataset.idField,...dataset.valueFields].every(field=>identifier.test(field))
    || new Set(dataset.valueFields).size!==dataset.valueFields.length || dataset.valueFields.includes(dataset.idField)
    || dataset.valueFields.length>32) fail('INVALID_INPUT')
}

const limitations=[
  'Exploratory spatial association. The null shuffles values over the eligible observations while holding the contiguity graph fixed.',
  'Exact shared vertices or edges define contiguity within the study boundary. Boundary truncation and spatial unit choice affect inference.',
] as const

/** Controls one isolated PySAL query and its optional atomic receipt publication. */
export class StatRunner {
  private readonly lifetime=new AbortController()
  private readonly datasets=new Map<string,Dataset>()
  private pending?:Promise<unknown>
  private unknownExit=false
  private lockHash=''

  /** @param ctx - native Host services. @param config - workspace, backend and deployment ceilings. */
  constructor(private readonly ctx:Context,private readonly config:Config) {
    const { workspaceRoot, backendRoot, python }=config

    if (![workspaceRoot,backendRoot].every(path=>isAbsolute(path) && path!=='/' && resolve(path)===path)
      || inside(workspaceRoot,backendRoot) || ![python].every(path=>path.startsWith('/usr/bin/') && resolve(path)===path)
      || config.defaultPermutations>config.maxPermutations || config.datasets.length<1 || config.datasets.length>64) fail('INVALID_INPUT')
    for (const data of config.datasets) {
      validateDataset(data)
      if (this.datasets.has(data.id)) fail('INVALID_INPUT')
      this.datasets.set(data.id,structuredClone(data))
    }
  }

  /** Verify the configured fixed runtime before registering either tool. */
  async preflight():Promise<void> {
    for (const path of usesOci() ? [this.config.workspaceRoot] : [this.config.workspaceRoot,this.config.backendRoot]) {
      if (await realpath(path)!==path || !(await stat(path)).isDirectory()) fail('DEPENDENCY_UNAVAILABLE')
    }

    this.lockHash=digest(await readFile(join(app,lockName)))
    const stage=await mkdtemp(join(tmpdir(),'gis-stat-pattern-'))
    try {
      const raw=await this.worker(stage,AbortSignal.timeout(this.config.timeoutMs),true)
      const probe=probeResult.safeParse(raw)
      if (!probe.success || probe.data.lock_sha256!==this.lockHash) fail('DEPENDENCY_UNAVAILABLE')
    } finally {
      if (!this.unknownExit) await rm(stage,{ recursive:true,force:true })
    }
  }

  /**
   * @param args - authorized registered polygon and contiguity request.
   * @param exec - native execution and signal.
   * @returns a bounded weights receipt.
   */
  inspect(args:InspectArgs,exec:ToolRunContext) {
    if (Object.keys(args).some(key=>!Object.hasOwn(inspectParameters,key))) fail('INVALID_INPUT')
    return this.execute({ ...args,row_standardize:args.row_standardize ?? true },exec)
  }

  /** @param args - seeded global Moran request. @param exec - native execution and signal. @returns one global statistic. */
  analyze(args:AnalyzeArgs,exec:ToolRunContext) {
    if (Object.keys(args).some(key=>!Object.hasOwn(analyzeParameters,key))
      || !Number.isSafeInteger(args.seed) || args.seed<0 || args.seed>0xffff_ffff || (args.output_name!==undefined && !namePattern.test(args.output_name))) fail('INVALID_INPUT')
    const permutations=args.permutations ?? this.config.defaultPermutations
    if (!Number.isSafeInteger(permutations) || permutations<99 || permutations>this.config.maxPermutations) fail('RESOURCE_LIMIT')
    const { input_ref,layer,id_field,value_field,output_name,seed,missing_policy }=args
    return this.execute({ input_ref,layer,id_field,value_field,permutations,seed,...args.weights,
      ...(missing_policy===undefined?{}:{ missing_policy }),
      ...(output_name===undefined?{}:{ output_name }) },exec)
  }

  /** Abort outstanding work and await the managed worker. */
  async dispose():Promise<void> {
    this.lifetime.abort()
    await this.pending?.catch(()=>undefined)
  }

  private async execute(args:Request,exec:ToolRunContext) {
    if (this.unknownExit) fail('RESULT_STATE_UNKNOWN')
    if (this.pending) fail('BUSY')
    const operation=this.query(args,exec)
    this.pending=operation
    try { return await operation }
    finally { delete this.pending }
  }

  private async query(args:Request,exec:ToolRunContext) {
    const begin=new Date().toISOString()
    const deadline=AbortSignal.timeout(this.config.timeoutMs)
    const signal=AbortSignal.any([exec.signal,this.lifetime.signal,deadline])
    const session=exec.agent?.session
    const decoded=typeof args.input_ref==='string' ? undefined : decodedReference(args.input_ref)
    const inputPath=decoded?.path ?? args.input_ref
    const direct=typeof inputPath==='string' && !decoded ? this.datasets.get(inputPath) : undefined
    const data=direct ?? [...this.datasets.values()].find(item=>item.path===inputPath &&
      item.layer===args.layer && item.idField===args.id_field &&
      (args.value_field===undefined || item.valueFields.includes(args.value_field)))
    const workspace=this.config.workspaceRoot
    if (!data || !session || session.id!==exec.agent.id || this.ctx.sessions.get(session.id)!==session
      || session.header.cwd!==workspace) fail('UNAUTHORIZED_DATASET')
    if (args.layer!==data.layer || args.id_field!==data.idField
      || (args.value_field!==undefined && !data.valueFields.includes(args.value_field))) fail('INVALID_INPUT')
    const output=args.output_name
    const verifyAccess=()=>{
      if (this.ctx.sessions.get(session.id)!==session) fail('UNAUTHORIZED_DATASET')
      if (output) {
        const policy=this.ctx.sandboxPolicy.resolve({ session })
        if (policy.workspaceRoot!==workspace || policy.mode==='read-only') fail('UNAUTHORIZED_DATASET','writing')
      }
    }
    verifyAccess()
    const sourcePath=join(workspace,data.path)
    const stage=await mkdtemp(join(tmpdir(),'gis-stat-pattern-'))
    try {
      signal.throwIfAborted()
      if (output && await maybeStat(join(workspace,output))) fail('OUTPUT_CONFLICT','writing')
      const parquet=/\.(?:geo)?parquet$/iu.test(data.path)
      const { bytes,before }=await snapshot(sourcePath,this.config.maxSourceBytes,signal,parquet)
      const sha256=digest(bytes)
      if (decoded && decoded.sha256!==sha256) fail('INPUT_CHANGED')
      const source=join(stage,parquet ? 'source.parquet' : 'source.gpkg')
      await writeFile(source,bytes,{ flag:'wx',mode:0o400,signal })
      if (parquet) await runStaged({
        root:stage,output:stage,worker:join(app,'parquet.py'),image:'sci',governance,
        ...this.budget,stdoutBytes:4096,outputBytes:this.config.maxSourceBytes,
        request:{ layer:data.layer,id:args.id_field,value:args.value_field,maxFeatures:this.config.maxFeatures },
      },signal)
      const request={
        layer:args.layer,id_field:args.id_field,value_field:args.value_field,method:args.method,
        row_standardize:args.row_standardize,seed:args.seed,permutations:args.permutations,missing_policy:args.missing_policy,
      }
      await writeFile(join(stage,'job.json'),JSON.stringify({ request,limits:{
        max_features:this.config.maxFeatures,max_vertices:this.config.maxVertices,max_edges:this.config.maxDirectedEdges,
        max_permutations:this.config.maxPermutations,max_edge_traversals:this.config.maxEdgeTraversals,
      } }),{ flag:'wx',mode:0o400,signal })
      const raw=await this.worker(stage,signal,false)
      const parsed=workerReply.safeParse(raw)
      if (!parsed.success) fail('QC_FAILED','qc')
      const response=parsed.data
      if (response.status==='error') fail(response.code,response.phase)
      const { weights,analysis,crs,backend }=response
      if (backend.lock_sha256!==this.lockHash || weights.input_n!==weights.effective_n+weights.excluded_geometry+weights.excluded_value
        || weights.method!==request.method || weights.row_standardize!==request.row_standardize || !weights.symmetric_graph
        || weights.effective_n<1 || weights.directed_edges>this.config.maxDirectedEdges
        || weights.islands>weights.effective_n || weights.components<1 || weights.components>weights.effective_n
        || weights.degree_min>weights.degree_max || weights.degree_max>=weights.effective_n
        || weights.degree_mean!==weights.directed_edges/weights.effective_n
        || Math.abs(weights.s0-(weights.row_standardize ? weights.effective_n-weights.islands : weights.directed_edges))>1e-8
        || (args.value_field===undefined)!==(analysis===null)
        || (analysis && (analysis.expected_I!==-1/(weights.effective_n-1) || analysis.seed!==request.seed
          || analysis.permutations!==request.permutations || weights.islands!==0
          || analysis.extreme>analysis.permutations || analysis.p_value!==(analysis.extreme+1)/(analysis.permutations+1)))) fail('QC_FAILED','qc')
      const common={
        schema_version:'gis-stat-pattern/v1' as const,status:'ok' as const,run_id:randomUUID(),
        tool_id:analysis===null?'spatial.weights.inspect' as const:'spatial.pattern.analyze' as const,
        source:{ id:data.id,sha256,bytes:bytes.length,layer:data.layer,id_field:data.idField,value_field:args.value_field ?? null,crs },
        ...(decoded ? { decodedSources:[decoded] } : {}),
        weights,analysis,backend,qc:'PASS' as const,scientific_validation:'UNVERIFIED' as const,limitations:[...limitations],
      }
      await checkSource(sourcePath,before)
      verifyAccess()
      signal.throwIfAborted()
      const document = output
        ? Buffer.from(JSON.stringify({ ...common, session_id: session.id, call_id: exec.callId,
          started_at: begin, completed_at: new Date().toISOString() }, null, 2)+'\n')
        : Buffer.from(JSON.stringify({
          source: common.source, weights, analysis, backend,
          ...(decoded ? { decodedSources:[decoded] } : {}),
        }))
      if (document.length>this.config.maxOutputBytes) fail('RESOURCE_LIMIT','writing')
      let primary = document
      if (output) {
        const primaryPath = join(stage, 'statistics.json')
        await writeFile(primaryPath, document, { flag: 'wx', mode: 0o600, signal })
        primary = await readFile(primaryPath, { signal })
        if (!primary.equals(document)) fail('QC_FAILED','qc')
      }
      const sha256Readback = digest(primary)
      const readback = statReadback.parse(JSON.parse(primary.toString('utf8')))
      const metrics = [
        ['observations', readback.weights.effective_n, 'observations', 'Observations in the weights graph', 'weights.effective_n'],
        ['edges', readback.weights.directed_edges, 'edges', 'Directed weights entries', 'weights.directed_edges'],
        ...(readback.analysis ? [
          ['moranI', readback.analysis.I, '1', 'Global Moran’s I', 'analysis.I'] as const,
          ['pValue', readback.analysis.p_value, '1', 'Two-sided permutation p-value', 'analysis.p_value'] as const,
        ] : []),
      ] as const
      const evidence = artifactReceipt(sha256Readback, metrics)
      if (output) {
        await this.publish(workspace,output,primary,signal,async()=>{
          await checkSource(sourcePath,before)
          verifyAccess()
        })
      }
      return { ...common, ...evidence, tool: common.tool_id, plugin: 'gis-stat-pattern' as const, pluginVersion: '0.1.0',
        sessionId: String(session.id), callId: String(exec.callId), readbackSha256: sha256Readback,
        ...(output ? { output: { path: output, sha256: sha256Readback, sizeBytes: primary.length, mediaType: 'application/json' } } : {}),
        receipt_path:output ?? null,receipt_sha256:output ? sha256Readback : null }
    } catch(error) {
      if (SandboxError.requiresInspection(error)) {
        this.unknownExit = true
        throw error
      }
      if (error instanceof SandboxError && (error.code !== 'CANCELLED' || !signal.aborted)) throw error
      if (this.unknownExit) fail('RESULT_STATE_UNKNOWN','qc')
      if (signal.aborted) fail(exec.signal.aborted || this.lifetime.signal.aborted?'CANCELLED':'TIMEOUT','analyzing')
      if (error instanceof Error && 'code' in error && typeof error.code==='string' && Object.hasOwn(messages,error.code)) throw error
      fail('QC_FAILED','qc')
    } finally {
      if (!this.unknownExit) await rm(stage,{ recursive:true,force:true }).catch((error: unknown)=>{
        this.ctx.logger.warn('spatial pattern could not remove private staging',error)
      })
    }
  }

  private async publish(workspace:string,output:string,bytes:Buffer,signal:AbortSignal,verifyAccess:()=>Promise<void>) {
    await publishArtifacts(workspace, output, bytes, signal, verifyAccess)
  }

  private get budget() {
    const { memoryTierGiB,stagingBytes }=this.config
    return {
      ...(memoryTierGiB!=null && { memoryTierGiB }),
      ...(stagingBytes!=null && { stagingBytes }),
    }
  }

  private async worker(stage:string,signal:AbortSignal,probe:boolean):Promise<unknown> {
    const text = await runStaged({ governance, deployment: { kind: 'deps', venv: 'stat-pattern', root: this.config.backendRoot },
      root: stage, worker, probe, ...this.budget, exclude: [join(stage,'source.parquet')], cwd: 'input', stdoutBytes: this.config.maxOutputBytes }, signal)
    return JSON.parse(text)
  }
}

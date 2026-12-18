import type { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdtemp, open, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { parameters, sortKey, workerResult, type QueryArgs } from './contract.ts'
import type { Config, Dataset } from './index.ts'

const messages = {
  INVALID_SCHEMA:'Use a registered SQLite table with an INTEGER PRIMARY KEY and its declared timestamp columns.',
  DATASET_UNAUTHORIZED:'Select a dataset registered for the current Session workspace.',
  FIELD_NOT_ALLOWED:'Use the registered timestamp or validity field names for this dataset.',
  INVALID_TIME:'Provide valid RFC3339 timestamps with Z or an explicit known UTC offset and at most six fractional digits.',
  INVALID_INTERVAL:'Use a start strictly before the end of each interval.',
  TEMPORAL_SEMANTICS_UNKNOWN:'Use finite validity ends unless the Host declared NULL as unbounded.',
  BACKEND_UNAVAILABLE:'The local SQLite profile supports temporal attributes only. Check the packaged backend and Host configuration.',
  QUERY_LIMIT_EXCEEDED:'Reduce the page size or use an approved snapshot within the configured limits.',
  CURSOR_STALE:'Start a new query with a null cursor to refresh the dataset or query arguments.',
  INPUT_CHANGED:'Retry from an approved stable database snapshot.',
  BUSY:'Wait for the current temporal query to exit.',
  CANCELLED:'The local temporal query was cancelled.',
  TIMEOUT:'The local temporal query exceeded its deadline.',
  RESULT_STATE_UNKNOWN:'The Host could not confirm worker exit. Inspect the runtime before retrying.',
} as const
type FailureCode = keyof typeof messages

function fail(code: FailureCode): never {
  throw Object.assign(new Error(`${code}: ${messages[code]}`),{ code })
}

const identifier = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/u
const datasetId = /^[a-z][a-z0-9_-]{0,63}$/u
const safePath = /^[^\x00-\x1f\\:]+\.(?:sqlite|gpkg)$/u
const sha = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')
const cursorShape = z.strictObject({ query:z.string(),key:sortKey })
type SortKey = z.infer<typeof sortKey>
const backendPath = fileURLToPath(new URL('./backend.py', import.meta.url))

function validateDataset(d: Dataset): void {
  if (!datasetId.test(d.id) || !safePath.test(d.path)
    || d.path.split('/').some(part=>part==='' || part==='.' || part==='..')) fail('INVALID_SCHEMA')
  if ((d.validFrom === undefined) !== (d.validTo === undefined)
    || (d.timeField === undefined && d.validFrom === undefined)
    || (d.validFrom !== undefined && d.validFrom === d.validTo)
    || (d.allowOpenEnd && d.validTo === undefined)) fail('INVALID_SCHEMA')
  const names = [d.table,d.primaryKey,d.timeField,d.validFrom,d.validTo,...d.returnFields]
  if (names.some(value=>value !== undefined && !identifier.test(value))
    || d.returnFields.length > 24 || new Set(d.returnFields).size !== d.returnFields.length) fail('INVALID_SCHEMA')
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev===b.dev && a.ino===b.ino && a.size===b.size && a.ctimeNs===b.ctimeNs && a.mtimeNs===b.mtimeNs
}

async function maybeStat(file: string): Promise<BigIntStats | undefined> {
  try {
    return await lstat(file,{ bigint:true })
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code==='ENOENT') return undefined
    fail('DATASET_UNAUTHORIZED')
  }
}

async function refuseSidecars(file: string): Promise<void> {
  for (const suffix of ['-wal','-shm','-journal']) {
    const info = await maybeStat(file+suffix)
    if (info !== undefined) fail('INPUT_CHANGED')
  }
}

async function snapshotFile(file: string, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted()
  const status = await maybeStat(file)
  if (!status?.isFile() || await realpath(file) !== file) fail('DATASET_UNAUTHORIZED')
  await refuseSidecars(file)
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    if (await realpath(`/proc/self/fd/${handle.fd}`) !== file) fail('DATASET_UNAUTHORIZED')
    const expected = await handle.stat({ bigint:true })
    if (!expected.isFile() || !sameFile(status,expected)) fail('INPUT_CHANGED')
    if (expected.size < 512n || expected.size > maxBytes) fail('QUERY_LIMIT_EXCEEDED')
    const data = Buffer.allocUnsafe(Number(expected.size))
    let offset = 0
    while (offset < data.length) {
      signal.throwIfAborted()
      const { bytesRead } = await handle.read(data,offset,Math.min(262_144,data.length-offset),offset)
      if (bytesRead === 0) fail('INPUT_CHANGED')
      offset += bytesRead
    }
    const current = await maybeStat(file)
    if (current === undefined || !sameFile(expected,current) || !sameFile(expected,await handle.stat({ bigint:true }))) fail('INPUT_CHANGED')
    await refuseSidecars(file)
    if (data.subarray(0,16).toString('latin1') !== 'SQLite format 3\0') fail('INVALID_SCHEMA')
    if (data[18] !== 1 || data[19] !== 1) fail('INPUT_CHANGED')
    return data
  } finally {
    await handle.close()
  }
}

function validateArgs(args: QueryArgs, dataset: Dataset): void {
  if (Object.keys(args).some(key=>!Object.hasOwn(parameters,key)) || args.limit < 1 || args.limit > 1000
    || args.window.start.length > 40 || args.window.end.length > 40) fail('INVALID_SCHEMA')
  if (args.spatial_filter != null || args.target_crs != null || args.output_ref != null) fail('BACKEND_UNAVAILABLE')
  if (args.temporal_predicate === 'timestamp_in_window') {
    if (args.time_field === null || args.time_field !== dataset.timeField || args.validity_fields !== null) fail('FIELD_NOT_ALLOWED')
  } else if (args.time_field !== null || args.validity_fields === null || args.validity_fields.from !== dataset.validFrom
    || args.validity_fields.to !== dataset.validTo) {
    fail('FIELD_NOT_ALLOWED')
  }
}

/** Owns the launched worker and publishes only a complete verified page. */
export class QueryRunner {
  private readonly lifetime = new AbortController()
  private readonly signingKey = randomBytes(32)
  private readonly datasets = new Map<string, Dataset>()
  private pending?: Promise<unknown>
  private unknownExit = false

  /**
   * @param ctx - native Session, tool and local subprocess services.
   * @param config - validated workspace and resource registration.
   */
  constructor(private readonly ctx: Context, private readonly config: Config) {
    if (process.platform !== 'linux' || !(ctx.subprocess instanceof LocalSubprocessRuntime)) fail('BACKEND_UNAVAILABLE')
    const { workspaceRoot,python,bubblewrap } = config
    if (!isAbsolute(workspaceRoot) || workspaceRoot==='/' || resolve(workspaceRoot)!==workspaceRoot
      || ![python,bubblewrap].every(value=>value.startsWith('/usr/bin/') && resolve(value)===value)) fail('INVALID_SCHEMA')
    if (config.datasets.length<1 || config.datasets.length>64) fail('INVALID_SCHEMA')
    for (const dataset of config.datasets) {
      validateDataset(dataset)
      if (this.datasets.has(dataset.id)) fail('INVALID_SCHEMA')
      this.datasets.set(dataset.id,structuredClone(dataset))
    }
  }

  /** Check the deployment path and backend assets before registration. */
  async preflight(): Promise<void> {
    if (await realpath(this.config.workspaceRoot)!==this.config.workspaceRoot
      || !(await stat(this.config.workspaceRoot)).isDirectory()
      || !(await stat(backendPath)).isFile()) fail('BACKEND_UNAVAILABLE')
    await this.ctx.subprocess.resolveExecutable(this.config.bubblewrap)
    await this.ctx.subprocess.resolveExecutable(this.config.python)
  }

  /**
   * @param args - validated tool arguments.
   * @param exec - native execution identity and cancellation.
   * @returns a bounded result and a cursor when another page exists.
   */
  async execute(args: QueryArgs, exec: ToolRunContext) {
    if (this.unknownExit) fail('RESULT_STATE_UNKNOWN')
    if (this.pending) fail('BUSY')
    const pending = this.query(args,exec)
    this.pending = pending
    try {
      return await pending
    } finally {
      delete this.pending
    }
  }

  /** Abort and drain the current managed worker during plugin disposal. */
  async dispose(): Promise<void> {
    this.lifetime.abort()
    await this.pending?.catch(() => undefined)
  }

  private cursor(token: string, query: string): SortKey {
    if (!/^[A-Za-z0-9_-]{1,400}\.[A-Za-z0-9_-]{43}$/u.test(token)) fail('CURSOR_STALE')
    const point = token.indexOf('.')
    const body = token.slice(0,point)
    const expected = this.sign(body)
    if (!timingSafeEqual(Buffer.from(expected),Buffer.from(token.slice(point+1)))) fail('CURSOR_STALE')
    const decoded = cursorShape.parse(JSON.parse(Buffer.from(body,'base64url').toString('utf8')))
    if (decoded.query !== query) fail('CURSOR_STALE')
    return decoded.key
  }

  private sign(data: string): string {
    return createHmac('sha256',this.signingKey).update(data).digest('base64url')
  }

  private async query(args: QueryArgs, exec: ToolRunContext) {
    const deadline = AbortSignal.timeout(this.config.timeoutMs)
    const signal = AbortSignal.any([exec.signal,this.lifetime.signal,deadline])
    const session = exec.agent?.session
    const dataset = this.datasets.get(args.dataset_ref)
    if (!dataset || !session || session.id!==exec.agent.id || this.ctx.sessions.get(session.id)!==session
      || session.header.cwd!==this.config.workspaceRoot) fail('DATASET_UNAUTHORIZED')
    validateArgs(args,dataset)
    const source = join(this.config.workspaceRoot,dataset.path)
    try {
      const snapshot = await snapshotFile(source,this.config.maxSourceBytes,signal).catch((error: unknown) => {
        if (error instanceof Error && 'code' in error && typeof error.code==='string' && Object.hasOwn(messages,error.code)) {
          throw error
        }
        signal.throwIfAborted()
        fail('DATASET_UNAUTHORIZED')
      })
      const hash = sha(snapshot)
      const spec = [dataset.id,dataset.table,dataset.primaryKey,dataset.returnFields,hash,args.temporal_predicate,args.time_field,
        args.validity_fields?.from,args.validity_fields?.to,dataset.allowOpenEnd,args.window.start,args.window.end]
      const cursorScope = sha(JSON.stringify([session.id,...spec]))
      const after = args.cursor == null ? null : this.cursor(args.cursor,cursorScope)
      const result = await this.runWorker(snapshot,dataset,args,after,signal)
      signal.throwIfAborted()
      if (this.ctx.sessions.get(session.id)!==session) fail('DATASET_UNAUTHORIZED')
      if (result.status==='error') fail(result.code)
      if (result.features.length>args.limit || result.matched_count<result.features.length
        || result.matched_count>result.scanned_rows || result.scanned_rows>this.config.maxRows
        || (result.more && (result.last===null || result.features.length!==args.limit))
        || (after!==null && result.features.length===0)) fail('BACKEND_UNAVAILABLE')
      const body = result.more ? Buffer.from(JSON.stringify({ query:cursorScope,key:result.last })).toString('base64url') : null
      const response = {
        status:'ok' as const,query_id:sha(JSON.stringify([spec,after,args.limit])),
        dataset_identity:{ id:dataset.id,sha256:hash },
        matched_count:result.matched_count,returned:result.features.length,truncated:result.more,
        next_cursor:body===null ? null : `${body}.${this.sign(body)}`,
        features:result.features,
        temporal_semantics:{ predicate:args.temporal_predicate,window_utc:result.window_utc,
          interval:'[start,end)' as const,open_end_allowed:args.time_field===null && dataset.allowOpenEnd },
        spatial_semantics:'none' as const,
        qc:{ status:'PASS' as const,scanned_rows:result.scanned_rows,stable_sort:'utc_microseconds, integer_primary_key',
          features_sha256:sha(JSON.stringify(result.features)) },
        provenance:{ backend:'sqlite' as const,backend_version:result.backend_version,tool_version:'0.1.0',template_version:'1',
          input_window:args.window },
        limitations:['Attribute-only temporal query. Matches reflect the registered source timestamps.'],
      }
      if (Buffer.byteLength(JSON.stringify(response))>this.config.maxResultBytes) fail('QUERY_LIMIT_EXCEEDED')
      return response
    } catch (error) {
      if (this.unknownExit) fail('RESULT_STATE_UNKNOWN')
      if (signal.aborted) fail(exec.signal.aborted || this.lifetime.signal.aborted ? 'CANCELLED' : 'TIMEOUT')
      throw error
    }
  }

  private async runWorker(snapshot: Buffer, dataset: Dataset, request: QueryArgs, after: SortKey | null, signal: AbortSignal) {
    const stage = await mkdtemp(join(tmpdir(),'gis-temporal-'))
    try {
      signal.throwIfAborted()
      await writeFile(join(stage,'source.sqlite'),snapshot,{ flag:'wx',mode:0o400,signal })
      const { maxRows,maxResultBytes,python,bubblewrap } = this.config
      await writeFile(join(stage,'job.json'),JSON.stringify({
        dataset,request:{ time_field:request.time_field,validity_fields:request.validity_fields,
          temporal_predicate:request.temporal_predicate,window:request.window,limit:request.limit },after,maxRows,maxResultBytes,
      }),{ flag:'wx',mode:0o400,signal })
      const argv = [bubblewrap,'--unshare-all','--die-with-parent','--new-session','--cap-drop','ALL',
        '--ro-bind','/usr','/usr','--symlink','usr/lib','/lib','--symlink','usr/lib64','/lib64',
        '--proc','/proc','--dev','/dev','--tmpfs','/tmp','--dir','/app','--ro-bind',backendPath,'/app/backend.py',
        '--ro-bind',stage,'/job','--chdir','/job','--clearenv',python,'-I','-B','/app/backend.py']
      const child = this.ctx.subprocess.spawn({ argv,cwd:stage,signal,graceMs:100,env:{},
        stdio:{ stdin:'ignore',stdout:{ maxBytes:maxResultBytes+512 },stderr:{ maxBytes:4096 } } })
      const [done,exit] = await Promise.allSettled([child.done,child.waitForExit()])
      if (exit.status!=='fulfilled' || !exit.value) {
        this.unknownExit = true
        child.terminate()
        fail('RESULT_STATE_UNKNOWN')
      }
      signal.throwIfAborted()
      const stdout = child.collected.stdout?.readFrom(0)
      if (done.status!=='fulfilled' || done.value.exitCode!==0 || !stdout || stdout.lossy
        || Buffer.byteLength(stdout.text)>maxResultBytes+1) fail('BACKEND_UNAVAILABLE')
      const parsed = workerResult.safeParse(JSON.parse(stdout.text))
      if (!parsed.success) fail('BACKEND_UNAVAILABLE')
      return parsed.data
    } finally {
      if (!this.unknownExit) await rm(stage,{ recursive:true,force:true })
    }
  }
}

/** Register offline 3D viewer preparation in native DSH. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-session'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import schema from '@deepseek-ai/schemastery'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { ViewerDelivery } from './delivery.ts'
export type { ViewerDeliveryResult } from './delivery.ts'
import profile from './backend-profile.json' with { type: 'json' }

/** Canonical plugin identity and native loader name. */
export const name = 'gis-3d-web'
/** Native services required for authorized offline 3D viewer preparation and managed execution. */
export const inject = ['tools', 'sessions', 'sandboxPolicy', 'subprocess']
const tool = 'three_d.web.prepare_viewer'
const app = dirname(fileURLToPath(import.meta.url))
const { limits } = profile
const sourcePattern = /^assets\/(?:[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/){0,4}[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.glb$/u
const runPattern = /^runs\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u
const hashPattern = /^[a-f0-9]{64}$/u
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const jsonBytes = (value: object) => Buffer.from(JSON.stringify(value) + '\n')
const real = (path: string) => realpath(path).catch(() => undefined)
const sameInode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameFile = (a: BigIntStats, b: BigIntStats) => sameInode(a, b)
  && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

const messages = {
  BACKEND_UNAVAILABLE: 'Provision CPython 3.14 and the Linux sandbox on x64.',
  BACKEND_FAILED: 'The isolated GLB admission worker failed.',
  PATH_DENIED: 'Use a deployment-approved GLB and a writable Session runs directory.',
  INVALID_REQUEST: 'Provide an approved GLB path, its exact SHA-256 and a new runs directory.',
  REVISION_MISMATCH: 'Use the exact deployment-approved GLB SHA-256.',
  COPY_NOT_APPROVED: 'Use a model with explicit permission for an embedded offline copy.',
  INPUT_CHANGED: 'Restore the approved file SHA-256 and identity.',
  INVALID_GLB: 'Provide a static GLB with bounded valid binary chunks and accessors.',
  UNSUPPORTED_GLB: 'Use the supported one-mesh, untextured static GLB profile.',
  EXTERNAL_RESOURCE: 'Use an embedded GLB that has no URI dependencies.',
  BUDGET_EXCEEDED: 'Keep the model within the published size and geometry limits.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The viewer or its embedded model failed readback.',
  BUSY: 'Wait for the active viewer preparation to finish.',
  TIMEOUT: 'The preparation deadline expired before publication.',
  CANCELLED: 'The preparation stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit, cleanup or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
type ErrorCode = keyof typeof messages
class ViewerError extends Error {
  constructor(readonly code: ErrorCode, detail?: string) {
    super(code + ': ' + messages[code] + (detail ? ' ' + detail : ''))
  }
}
function fail(code: ErrorCode): never { throw new ViewerError(code) }

const absolutePath = z.string().refine(path => isAbsolute(path) && path === resolve(path) && path !== '/' && !path.includes('\0'))
const metadata = z.string().trim().min(1).max(240)
const digest = z.string().regex(hashPattern)
const frameId = z.string().regex(/^LOCAL:[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u)
const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u)
const axis = z.number().min(-limits.maxOriginM).max(limits.maxOriginM)
const origin = z.array(axis).length(3)
const approval = z.strictObject({
  path: z.string().regex(sourcePattern), sha256: digest, objectId: identifier, frameId,
  originM: origin, upAxis: z.enum(['Y', 'Z']).exactOptional(), allowPreviewCopy: z.boolean(), attribution: metadata,
  source: metadata, sourceVersion: metadata, terms: metadata,
})
const configSpec = z.strictObject({
  workspaceRoot: absolutePath, bwrapPath: absolutePath.optional(), pythonPath: absolutePath.optional(),
  mvPath: absolutePath.optional(), inputs: z.array(approval).min(1).max(32),
}).refine(config => new Set(config.inputs.map(item => item.path.toLowerCase())).size === config.inputs.length)

/** Deployment approval for model bytes, local object placement and permission to embed a copy. */
export type Config = Pick<z.infer<typeof configSpec>, 'workspaceRoot' | 'inputs'> & {
  /** Absolute Bubblewrap executable. */
  bwrapPath?: string
  /** Absolute CPython 3.14 executable with libraries available inside the sandbox. */
  pythonPath?: string
  /** Absolute GNU mv executable for exclusive publication. */
  mvPath?: string
}
/** Native loader deployment schema. */
export const Config: schema<Config> = schema.object({
  workspaceRoot: schema.string().required(),
  bwrapPath: schema.string(),
  pythonPath: schema.string(),
  mvPath: schema.string(),
  inputs: schema.array(schema.object({
    path: schema.string().required(), sha256: schema.string().required(), objectId: schema.string().required(),
    frameId: schema.string().required(), originM: schema.array(schema.number()).required(),
    upAxis: schema.union([schema.const('Y'), schema.const('Z')]),
    allowPreviewCopy: schema.boolean().required(), attribution: schema.string().required(),
    source: schema.string().required(), sourceVersion: schema.string().required(), terms: schema.string().required(),
  })).required(),
})
const requestSpec = z.strictObject({
  schema_version: z.literal('1'), model_ref: z.string().regex(sourcePattern),
  model_sha256: digest, output_dir: z.string().regex(runPattern),
})
type Request = z.infer<typeof requestSpec>
const counts = z.strictObject({
  primitives: z.int().min(1).max(8), vertices: z.int().min(3).max(limits.maxVertices),
  triangles: z.int().min(1).max(limits.maxTriangles),
})
const identity = { python: z.string().regex(/^3\.14\.\d+$/u), version: z.literal(profile.version) }
const workerReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), ...identity }),
  z.strictObject({ status: z.literal('error'), code: z.enum([
    'BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'INVALID_GLB', 'UNSUPPORTED_GLB', 'EXTERNAL_RESOURCE', 'BUDGET_EXCEEDED',
  ]) }),
  z.strictObject({ status: z.literal('ok'), ...identity, counts }),
])

function textAsHtml(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

async function makeViewer(data: object, signal: AbortSignal) {
  const read = (file: string) => readFile(join(app, file), { encoding: 'utf8', signal })
  const [template, script, css, license] = await Promise.all([
    read('viewer.html'), read('viewer.js'), read('viewer.css'), read('three-LICENSE.txt'),
  ])
  if (!template || !script || !css || !license || /<\/script/iu.test(script) || /<\/style/iu.test(css)) return fail('OUTPUT_QC_FAILED')
  const tagHash = (source: string) => createHash('sha256').update(source).digest('base64')
  const embedded = JSON.stringify(data).replaceAll('<', '\\u003c')
  const policy = [
    "default-src 'none'", "connect-src 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'none'",
    "script-src 'sha256-" + tagHash(script) + "'", "style-src 'sha256-" + tagHash(css) + "'",
  ].join('; ')
  const fields = { POLICY: policy, SCRIPT: script, STYLE: css, LICENSE: textAsHtml(license), DATA: embedded }
  const html = Buffer.from(template.replace(/__(POLICY|SCRIPT|STYLE|LICENSE|DATA)__/gu, (_, key: keyof typeof fields) => fields[key]))
  if (html.length > limits.maxViewerBytes || !html.includes(embedded)) return fail('OUTPUT_QC_FAILED')
  return { html, scriptSha256: sha(Buffer.from(script)), styleSha256: sha(Buffer.from(css)),
    licenseSha256: sha(Buffer.from(license)), embeddedDataSha256: sha(Buffer.from(embedded)) }
}

async function stat(path: string) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function snapshot(path: string, expectedHash: string, target: string, maxBytes: number, signal: AbortSignal) {
  signal.throwIfAborted()
  const entry = await stat(path)
  if (!entry?.isFile() || entry.nlink !== 1n || await real(path) !== path) return fail('PATH_DENIED')
  if (entry.size < 1n || entry.size > maxBytes) return fail('BUDGET_EXCEEDED')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => fail('PATH_DENIED'))
  try {
    if (await real('/proc/self/fd/' + String(file.fd)) !== path || !sameFile(entry, await file.stat({ bigint: true }))) return fail('INPUT_CHANGED')
    const bytes = Buffer.alloc(Number(entry.size))
    for (let cursor = 0; cursor < bytes.length;) {
      signal.throwIfAborted()
      const { bytesRead } = await file.read(bytes, cursor, Math.min(bytes.length - cursor, 1024 * 1024), cursor)
      if (!bytesRead) return fail('INPUT_CHANGED')
      cursor += bytesRead
    }
    if (sha(bytes) !== expectedHash || !sameFile(entry, await file.stat({ bigint: true }))) return fail('INPUT_CHANGED')
    await writeFile(target, bytes, { flag: 'wx', mode: 0o400, signal })
    return entry
  } finally { await file.close() }
}

async function executable(ctx: Context, path: string) {
  if (!absolutePath.safeParse(path).success) return fail('BACKEND_UNAVAILABLE')
  try {
    return await ctx.subprocess.resolveExecutable(path)
  } catch {
    throw new ViewerError('BACKEND_UNAVAILABLE', 'Executable is unavailable at ' + path)
  }
}

class Runner {
  private readonly lifetime = new AbortController()
  private pending?: Promise<unknown>
  private uncertain = false

  constructor(private readonly ctx: Context, private readonly delivery: ViewerDelivery, private readonly config: Pick<Config, 'workspaceRoot' | 'inputs'>,
    private readonly paths: {
      bwrap: string
      python: string
      mv: string
    }) {}

  private async local(argv: string[], cwd: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const handle = this.ctx.subprocess.spawn({ argv, cwd, signal, graceMs: 100, env: {},
      stdio: { stdin: 'ignore', stdout: { maxBytes: limits.maxReplyBytes }, stderr: { maxBytes: 8192 } } })
    const [done, exited] = await Promise.allSettled([handle.done, handle.waitForExit()])
    if (exited.status !== 'fulfilled' || !exited.value) {
      handle.terminate()
      this.uncertain = true
      return fail('OUTCOME_UNKNOWN')
    }
    signal.throwIfAborted()
    const out = handle.collected.stdout?.readFrom(0)
    if (done.status !== 'fulfilled' || !out || out.lossy) return fail('BACKEND_FAILED')
    return { code: done.value.exitCode, text: out.text }
  }

  private async worker(stage: string, signal: AbortSignal, probe = false) {
    const inSystemTree = this.paths.python.startsWith('/usr/')
    const python = inSystemTree ? this.paths.python : '/python'
    const reply = await this.local([
      this.paths.bwrap, '--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib64', '/lib64', '--symlink', 'usr/lib', '/lib',
      '--dev', '/dev', '--proc', '/proc', '--size', '16000000', '--tmpfs', '/tmp',
      '--ro-bind', join(stage, 'input'), '/input', '--bind', join(stage, 'result'), '/result',
      '--ro-bind', join(app, 'backend.py'), '/backend.py', '--ro-bind', join(app, 'backend-profile.json'), '/backend-profile.json',
      ...(inSystemTree ? [] : ['--ro-bind', this.paths.python, python]),
      '--clearenv', '--setenv', 'HOME', '/tmp', '--setenv', 'LC_ALL', 'C.UTF-8',
      '--chdir', '/tmp',
      python, '-I', '-B', '/backend.py', ...(probe ? ['--probe'] : []),
    ], stage, signal)
    if (reply.code !== 0) return fail(probe ? 'BACKEND_UNAVAILABLE' : 'BACKEND_FAILED')
    const checked = workerReply.safeParse(JSON.parse(reply.text))
    if (!checked.success) return fail('OUTPUT_QC_FAILED')
    if (checked.data.status === 'error') return fail(checked.data.code)
    return checked.data
  }

  private async stage() {
    const stage = await mkdtemp(join(tmpdir(), name + '-'))
    try {
      await mkdir(join(stage, 'input'), { mode: 0o700 })
      await mkdir(join(stage, 'result'), { mode: 0o700 })
      return stage
    } catch (error) {
      await this.remove(stage)
      throw error
    }
  }

  private async remove(path: string) {
    try { await rm(path, { recursive: true, force: true }) }
    catch (_error) {
      this.uncertain = true
      throw new ViewerError('OUTCOME_UNKNOWN')
    }
  }

  async preflight() {
    const root = this.config.workspaceRoot
    if (await real(root) !== root || !(await stat(root))?.isDirectory()) return fail('PATH_DENIED')
    const stage = await this.stage()
    try {
      const reply = await this.worker(stage, AbortSignal.timeout(limits.timeoutMs), true)
      if (reply.status !== 'ready') return fail('BACKEND_UNAVAILABLE')
    } finally {
      if (!this.uncertain) await this.remove(stage)
    }
  }

  async dispose() {
    this.lifetime.abort()
    await this.pending?.catch(() => undefined)
  }

  async execute(request: Request, exec: ToolRunContext) {
    if (this.uncertain) return fail('OUTCOME_UNKNOWN')
    if (this.pending) return fail('BUSY')
    const call = this.prepare(request, exec)
    this.pending = call
    try { return await call } finally { delete this.pending }
  }

  private async prepare(request: Request, exec: ToolRunContext) {
    const root = this.config.workspaceRoot
    const session = exec.agent?.session
    if (!session || exec.agent.id !== session.id || session.header.cwd !== root) return fail('PATH_DENIED')
    const authorize = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== root || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    authorize()
    const approved = this.config.inputs.find(entry => entry.path === request.model_ref)
    if (!approved) return fail('PATH_DENIED')
    if (approved.sha256 !== request.model_sha256) return fail('REVISION_MISMATCH')
    if (!approved.allowPreviewCopy) return fail('COPY_NOT_APPROVED')
    const parent = join(root, 'runs')
    const target = request.output_dir.slice('runs/'.length)
    const parentIdentity = await stat(parent)
    if (!parentIdentity?.isDirectory() || await real(parent) !== parent) return fail('PATH_DENIED')
    if (await stat(join(parent, target))) return fail('OUTPUT_CONFLICT')
    const timeout = AbortSignal.timeout(limits.timeoutMs)
    const signal = AbortSignal.any([timeout, exec.signal, this.lifetime.signal])
    const stage = await this.stage()
    try {
      const startedAt = new Date().toISOString()
      const source = join(root, approved.path)
      const input = join(stage, 'input/model.glb')
      const original = await snapshot(source, approved.sha256, input, limits.maxInputBytes, signal)
      const reply = await this.worker(stage, signal)
      if (reply.status !== 'ok') return fail('OUTPUT_QC_FAILED')
      const model = await readFile(input, { signal })
      if (sha(model) !== approved.sha256 || model.length !== Number(original.size)) return fail('OUTPUT_QC_FAILED')
      const frame = { id: approved.frameId, kind: 'LOCAL_UNREFERENCED', unit: 'm', upAxis: 'Z', modelUpAxis: approved.upAxis ?? 'Y',
        originM: approved.originM }
      const qc = { inputIntegrity: 'PASS', staticGlbProfile: 'PASS', endpoint: 'OFFLINE_FILE',
        modelAccuracy: 'NOT_EVALUATED', browserExecution: 'REQUIRES_BROWSER' }
      const callId = String(exec.callId)
      const sessionId = String(session.id)
      const data = { schema_id: 'gis-harness/3d-web-viewer-data@1.0', callId, sessionId, frame,
        objectId: approved.objectId, sha256: approved.sha256, attribution: approved.attribution, terms: approved.terms,
        counts: reply.counts, modelBase64: model.toString('base64') }
      const { html, ...viewerDigests } = await makeViewer(data, signal)
      const summary = {
        schema_version: '1', ok: true, tool, call_id: callId, session_id: sessionId, profile: profile.id,
        model_sha256: approved.sha256, objectId: approved.objectId, frame, counts: reply.counts, qc,
        viewer_ref: request.output_dir + '/viewer.html', viewer_sha256: sha(html), receipt_ref: request.output_dir + '/receipt.json',
      }
      const products: Record<string, Buffer> = { 'viewer.html': html, 'summary.json': jsonBytes(summary) }
      products['receipt.json'] = jsonBytes({
        schema_id: 'gis-harness/3d-web-viewer-receipt@1.0', plugin: name, pluginVersion: '0.1.0', tool, callId, sessionId,
        parameters: request, input: { ...approved, bytes: model.length }, frame,
        backend: { name: profile.name, version: reply.version, variant: profile.variant, python: reply.python },
        viewer: { renderer: profile.renderer, webApi: 'WebGL2', interactionSchema: 'gis-harness/3d-web-pick@1.0',
          ...viewerDigests }, qc,
        execution: { state: 'completed', exitCode: 0, startedAt, verifiedAt: new Date().toISOString(), limits,
          taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null,
          attemptId: process.env.GIS_TASK_ATTEMPT_ID ?? null },
        outputs: Object.fromEntries(Object.entries(products).map(([file, contents]) => [
          file, { bytes: contents.length, sha256: sha(contents) },
        ])),
      })
      const identity = await this.publish(parent, parentIdentity, target, products, signal, async () => {
        authorize()
        const current = await stat(source)
        if (!current || !sameFile(current, original) || await real(source) !== source) fail('INPUT_CHANGED')
      })
      this.delivery.record(summary.viewer_ref, sessionId, summary.viewer_sha256, identity)
      if (signal.aborted) throw new ViewerError('OUTPUT_COMMITTED', summary.receipt_ref)
      return summary
    } catch (error) {
      if (error instanceof ViewerError) throw error
      if (signal.aborted) return fail(timeout.aborted && !exec.signal.aborted && !this.lifetime.signal.aborted ? 'TIMEOUT' : 'CANCELLED')
      return fail('OUTPUT_QC_FAILED')
    } finally {
      if (!this.uncertain) await this.remove(stage)
    }
  }

  private async publish(parent: string, approved: BigIntStats, output: string, products: Record<string, Buffer>,
    signal: AbortSignal, verify: () => Promise<void>) {
    const root = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
      .catch(() => fail('PATH_DENIED'))
    const held = '/proc/' + String(process.pid) + '/fd/' + String(root.fd)
    let stage: string | undefined
    try {
      if (!sameInode(await root.stat({ bigint: true }), approved) || await real(held) !== parent) return fail('PATH_DENIED')
      stage = await mkdtemp(join(held, '.' + name + '-'))
      const staged = await stat(stage)
      if (!staged) return fail('OUTPUT_QC_FAILED')
      for (const [file, bytes] of Object.entries(products)) {
        const path = join(stage, file)
        await writeFile(path, bytes, { flag: 'wx', mode: 0o600, signal })
        if (!(await readFile(path, { signal })).equals(bytes)) return fail('OUTPUT_QC_FAILED')
      }
      const viewer = await stat(join(stage, 'viewer.html'))
      if (!viewer) return fail('OUTPUT_QC_FAILED')
      const target = join(held, output)
      await verify()
      if (await real(held) !== parent) return fail('PATH_DENIED')
      if (await stat(target)) return fail('OUTPUT_CONFLICT')
      signal.throwIfAborted()
      // Settle exclusive publication before reporting the outcome of a racing cancellation.
      try {
        const argv = [this.paths.mv, '--no-copy', '--update=none-fail', '-T', '--', stage, target]
        const result = await this.local(argv, parent, AbortSignal.timeout(limits.timeoutMs))
        const atTarget = await stat(target)
        if (result.code === 0 && atTarget?.isDirectory() && sameInode(staged, atTarget) && await real(held) === parent) return viewer
        if (result.code !== 0 && atTarget && !sameInode(staged, atTarget)) return fail('OUTPUT_CONFLICT')
      } catch (error) {
        if (error instanceof ViewerError && error.code === 'OUTPUT_CONFLICT') throw error
      }
      this.uncertain = true
      return fail('OUTCOME_UNKNOWN')
    } finally {
      if (stage && !this.uncertain) await this.remove(stage)
      await root.close()
    }
  }
}

/**
 * Verify the isolated backend and register offline 3D viewer preparation.
 * @param ctx Native DSH context with Session, sandbox policy, tools and subprocess services.
 * @param config Deployment-owned workspace and approved GLB source history.
 * @returns A promise that resolves after registration or rejects an invalid deployment.
 */
export async function apply(ctx: Context, config: Config) {
  if (process.platform !== 'linux' || process.arch !== 'x64' || !(ctx.subprocess instanceof LocalSubprocessRuntime)) return fail('BACKEND_UNAVAILABLE')
  const verified = configSpec.safeParse(config)
  if (!verified.success) return fail('INVALID_REQUEST')
  const [bwrap, python, mv] = await Promise.all([
    executable(ctx, verified.data.bwrapPath ?? (process.env.GIS_3D_WEB_BWRAP || process.env.GIS_BWRAP_BIN || '/usr/bin/bwrap')),
    executable(ctx, verified.data.pythonPath ?? (process.env.GIS_3D_WEB_PYTHON || process.env.GIS_BACKEND_PYTHON || '/usr/bin/python3')),
    executable(ctx, verified.data.mvPath ?? '/usr/bin/mv'),
  ])
  const canonicalPython = await real(python)
  if (!canonicalPython) return fail('BACKEND_UNAVAILABLE')
  const delivery = new ViewerDelivery(verified.data.workspaceRoot)
  const runner = new Runner(ctx, delivery, verified.data, { bwrap, python: canonicalPython, mv })
  await runner.preflight()
  ctx.provide('gisViewerDelivery', delivery)
  const registration = defineTool({
    name: tool,
    description: 'Package an approved static GLB as a self-contained offline WebGL2 viewer with orbit, zoom, local surface picking and a receipt.',
    parameters: {
      schema_version: { type: 'string', required: true, description: 'Request schema version 1' },
      model_ref: { type: 'string', required: true, description: 'Deployment-approved .glb under assets' },
      model_sha256: { type: 'string', required: true, description: 'Exact lowercase SHA-256 of the approved GLB' },
      output_dir: { type: 'string', required: true, description: 'A new runs/name in the Session workspace' },
    },
    output: { schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute(args, exec) {
      const request = requestSpec.safeParse(args)
      if (!request.success) return fail('INVALID_REQUEST')
      return runner.execute(request.data, exec)
    },
  })
  ctx.effect(() => {
    const unregister = ctx.tools.register(registration)
    return async () => { unregister(); await runner.dispose() }
  })
}

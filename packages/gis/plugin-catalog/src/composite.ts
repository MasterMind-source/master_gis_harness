/** Add a single-file sandbox recipe while retaining the original tool executor and validator. */
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type { Context } from '@deepseek-ai/cordis'
import { withSandbox, SandboxError } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { readFile } from 'node:fs/promises'
import { extname, isAbsolute, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { auditedProducer } from './capabilities.ts'
import { emitReceiptV2 } from './facts.ts'

interface Limits {
  workspaceRoot?: string
  trustedRoots?: string[]
  maxFileBytes: number
  maxOutputBytes: number
  timeoutMs: number
  maxBatchBytes?: number
  memoryBytes?: number
  maxFeatures?: number
  maxCells?: number
  python?: string
  runtimeManifest?: string
  outputRoot?: string
  /** Additional recipe constraints shared by the model schema and executor. */
  recipeSchema?: z.ZodObject
  authorize?: (exec: ToolRunContext, inputs: string[], options: Record<string, unknown>) => string[] | undefined
}

const path = z.string().min(1).max(512).refine(p => !isAbsolute(p) && !/[\\:\x00-\x1f]/u.test(p)
  && p.split('/').every(part => part && !part.startsWith('.')))
const request = z.strictObject({ composite: z.strictObject({
  inputs: z.array(path).min(1).max(32), output: path, options: z.record(z.string(), z.json()),
}) })
const media: Record<string, string> = {
  gpkg: 'application/geopackage+sqlite3', geojson: 'application/geo+json',
  html: 'text/html', json: 'application/json', tif: 'image/tiff',
}

/**
 * Attach a plugin-owned worker and wait for active readback or rollback on disposal.
 * @param ctx - Owning plugin context.
 * @param original - Existing registered tool definition.
 * @param moduleUrl - Owner module beside composite.py.
 * @param description - Accepted inputs, options and output suffix.
 * @param limits - Deployment grants and budgets. An authorization hook must approve every input.
 * @returns A definition accepting either the unchanged legacy arguments or only composite.
 */
export function withComposite(ctx: Context, original: ToolDefinition, moduleUrl: string,
  description: string, limits: Limits): ToolDefinition {
  const producer = auditedProducer(original.name)
  if (!producer?.composite) throw new SandboxError('CONFIG')
  const { composite, id, version } = producer
  const lifetime = new AbortController()
  let active: Promise<unknown> | undefined
  let uncertain = false
  ctx.effect(() => async () => {
    lifetime.abort()
    await active?.catch(() => undefined)
  })
  const parameters = original.parameters
  const output = original.output.schema
  const legacy = parameters.properties
  if (!legacy || typeof legacy !== 'object') throw new SandboxError('CONFIG')
  function invalidComposite(): never {
    const error = new SandboxError('INVALID_REQUEST')
    error.message = 'INVALID_REQUEST — Supply only composite.inputs, composite.output and composite.options. ' + description
    throw error
  }
  const recipe = limits.recipeSchema && z.toJSONSchema(limits.recipeSchema, { target: 'draft-7' })
  const properties = { ...legacy, composite: recipe ? { description, type: 'object', properties: recipe.properties,
    required: recipe.required, additionalProperties: false } : {
    type: 'object', description, required: ['inputs', 'output', 'options'], additionalProperties: false,
    properties: { inputs: { type: 'array', items: { type: 'string' } }, output: { type: 'string' },
      options: { type: 'object', additionalProperties: true } },
  } }
  return {
    ...original, description: original.description + ' Alternatively supply only composite. ' + description,
    parameters: { type: 'object', properties },
    output: { ...original.output, schema: output.additionalProperties === true ? output : {
      oneOf: [output, { type: 'object', properties: { composite: { type: 'string', const: composite },
        receiptVersion: { type: 'string', const: 'gis.receipt.v2' } }, required: ['composite', 'receiptVersion'] }],
    } },
    async execute(args, exec) {
      if (!args || typeof args !== 'object' || !Object.hasOwn(args, 'composite')) return original.execute(args, exec)
      if (active || uncertain) throw new SandboxError(uncertain ? 'OUTCOME_UNKNOWN' : 'BUSY')
      const spec = request.safeParse(args)
      if (!spec.success || (limits.recipeSchema && !limits.recipeSchema.safeParse(spec.data.composite).success)) {
        invalidComposite()
      }
      const { inputs, output: target, options } = spec.data.composite
      if (!exec.agent) throw new SandboxError('PATH_DENIED')
      const { session } = exec.agent
      const root = session.header.cwd
      if (!root || session.id !== exec.agent.id || !isAbsolute(root) ||
        !(limits.workspaceRoot === root || limits.trustedRoots?.some((dir) => {
          const rel = relative(dir, root)
          return !isAbsolute(rel) && !rel.startsWith('..')
        }))) throw new SandboxError('PATH_DENIED')
      const policy = ctx.get('sandboxPolicy')?.resolve({ session })
      if (!policy || !['workspace-write', 'danger-full-access'].includes(policy.mode) || policy.workspaceRoot !== root ||
        (policy.sessionId !== undefined && policy.sessionId !== session.id) ||
        (limits.outputRoot && !target.startsWith(limits.outputRoot + '/'))) throw new SandboxError('PATH_DENIED')
      const hashes = limits.authorize?.(exec, inputs, options)
      if (limits.authorize && (!hashes || hashes.length !== inputs.length)) throw new SandboxError('PATH_DENIED')
      const suffix = extname(target).slice(1)
      const name = 'result.' + suffix
      if (!Object.hasOwn(media, suffix) || inputs.some(p => !/\.(?:csv|xlsx?|geojson|gpkg|tiff?|json)$/i.test(p))) {
        invalidComposite()
      }
      const sources = inputs.map((path, i) => ({ path, name: String(i) + extname(path).toLowerCase(),
        maxBytes: limits.maxFileBytes, exactBytes: true, ...(hashes?.[i] ? { sha256: hashes[i] } : {}) }))
      const signal = AbortSignal.any([exec.signal, lifetime.signal, AbortSignal.timeout(limits.timeoutMs)])
      const resources = []
      if (limits.maxCells && !limits.runtimeManifest) resources.push(fileURLToPath(new URL('./grid.py', import.meta.url)))
      if (limits.runtimeManifest) resources.push(fileURLToPath(new URL('./runtime.py', moduleUrl)))
      const task = withSandbox({
        root, worker: fileURLToPath(new URL('./composite.py', moduleUrl)), inputs: sources,
        resources,
        inputBytes: limits.maxBatchBytes ?? inputs.length * limits.maxFileBytes, outputBytes: limits.maxOutputBytes,
        stdoutBytes: 65536, ...(limits.memoryBytes && { memoryBytes: limits.memoryBytes }),
        ...(limits.python && { python: limits.python }), destination: { path: target, directory: false, files: [name] },
      }, signal, async (job) => {
        const command = { inputs: sources.map(s => '/input/' + s.name), output: '/output/' + name, options,
          maxCells: limits.maxCells, maxFeatures: limits.maxFeatures }
        if (limits.runtimeManifest) {
          const manifest = await readFile(limits.runtimeManifest, { signal })
          if (manifest.length > 4194304) throw new SandboxError('CONFIG')
          await job.prepare('runtime.json', manifest)
        }
        const first = await job.run(command)
        const file = first.outputs[name]
        if (!file || Object.keys(first.outputs).length !== 1) throw new SandboxError('OUTPUT_QC_FAILED')
        const checked = await job.run({ ...command, verify: true })
        await job.sourceHashes()
        const current = ctx.get('sandboxPolicy')?.resolve({ session })
        if (current?.workspaceRoot !== root || current.mode !== policy.mode || current.sessionId !== policy.sessionId) {
          throw new SandboxError('PATH_DENIED')
        }
        const readback: unknown = JSON.parse(checked.stdout)
        return emitReceiptV2({
          success: true, tool: original.name, plugin: id, pluginVersion: version, composite, sessionId: session.id, callId: exec.callId,
          inputs: sources.map((source) => {
            const input = job.inputs[source.name]
            if (!input) throw new SandboxError('INPUT_CHANGED')
            return { path: source.path, sha256: input.sourceSha256, sizeBytes: input.bytes }
          }),
          output: { path: target, sha256: file.sha256, sizeBytes: file.bytes, mediaType: media[suffix] },
          execution: { state: 'completed' }, qc: { status: 'PASSED', readbackPassed: true },
          readback,
        })
      })
      active = task
      try { return await task } catch (error) {
        if (SandboxError.requiresInspection(error)) uncertain = true
        throw error
      } finally { active = undefined }
    },
  }
}

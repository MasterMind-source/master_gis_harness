/** Job-file adapters retain their relative workspace names inside a disposable Linux filesystem. */
import { createHash } from 'node:crypto'
import { lstat, open, readFile, readdir, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { SandboxError, withSandbox, type SandboxSpec } from './index.ts'

interface Stage {
  governance?: SandboxSpec['governance']
  worker: string
  root: string
  output?: string
  args?: string[]
  stdoutBytes: number
  outputBytes?: number
  memoryBytes?: number
  cwd?: SandboxSpec['cwd']
  image?: SandboxSpec['image']
  extensionSnapshot?: SandboxSpec['extensionSnapshot']
  probe?: boolean
  grassCrs?: string
  deployment?: SandboxSpec['deployment']
  checks?: SandboxSpec['checks']
  solver?: 'rnx2rtkp' | 'gama-local'
  cgal60?: boolean
  request?: object
  exclude?: string[]
  reserved?: string
}

async function assets(worker: string) {
  const dir = dirname(worker)
  return (await readdir(dir)).filter(name => name !== basename(worker) &&
    (name.endsWith('.py') || name.endsWith('.lock') || ['gps-single.conf', 'backend-profile.json', 'backend-files.json', 'graph-contract.json', 'model-contract.json'].includes(name)))
    .map(name => join(dir, name))
}

/**
 * Consume a private, adapter-prepared dataset. Return only verified scratch files
 * for application-specific readback. The adapter publishes the complete set separately.
 * @param stage - Packaged backend, private directories and resource bounds.
 * @param signal - Cancellation and deadline.
 * @returns Bounded stdout after clean exit.
 */
export async function runStaged(stage: Stage, signal: AbortSignal): Promise<string> {
  const inputs: SandboxSpec['inputs'] = []
  let size = 1
  async function visit(dir: string) {
    for (const name of await readdir(dir)) {
      const path = join(dir, name)
      if (path === stage.output || path === stage.reserved || stage.exclude?.includes(path)) continue
      const stat = await lstat(path)
      if (stat.isDirectory()) await visit(path)
      else {
        if (!stat.isFile() || stat.size === 0 || stat.nlink !== 1) throw new SandboxError('PATH_DENIED')
        const alias = relative(stage.root, path).split(sep).join('/')
        inputs.push({ path: alias, name: alias, maxBytes: stat.size, executable: stage.solver === alias, exactBytes: true })
        size += stat.size
      }
    }
  }
  if (!stage.probe || stage.solver) await visit(stage.root)
  const resources = await assets(stage.worker)
  if (stage.cgal60) {
    const profile = resources.indexOf(join(dirname(stage.worker), 'backend-profile.json'))
    if (profile < 0) throw new SandboxError('CONFIG')
    resources[profile] = join(dirname(stage.worker), 'backend-cgal60.json')
  }
  if (stage.deployment?.kind === 'whitebox') resources.push(join(dirname(stage.worker), 'settings.json'))
  return withSandbox({
    ...(stage.governance && { governance: stage.governance }),
    root: stage.root, worker: stage.worker, inputs, inputBytes: size, resources,
    ...(stage.extensionSnapshot !== undefined && { extensionSnapshot: stage.extensionSnapshot }),
    ...(stage.deployment && { deployment: stage.deployment }), ...(stage.checks && { checks: stage.checks }),
    stdoutBytes: stage.stdoutBytes, outputBytes: stage.outputBytes ?? 512 * 2 ** 20,
    memoryBytes: stage.memoryBytes ?? 2 ** 31, image: stage.image ?? 'gis-oci-cpu',
    ...(stage.cwd && { cwd: stage.cwd }), ...(stage.grassCrs && { grassCrs: stage.grassCrs }),
  }, signal, async (job) => {
    const { stdout, outputs } = await job.run(stage.request ?? {}, stage.args ?? (stage.probe ? ['--probe'] : []))
    if (Object.keys(outputs).length) {
      if (!stage.output) throw new SandboxError('OUTPUT_QC_FAILED')
      await job.readback()
      for (const [file, record] of Object.entries(outputs)) {
        const bytes = await readFile(join(job.output, file), { signal })
        if (createHash('sha256').update(bytes).digest('hex') !== record.sha256) throw new SandboxError('OUTPUT_CHANGED')
        const path = join(stage.output, file)
        if (stage.reserved) {
          if (path !== stage.reserved) throw new SandboxError('OUTPUT_CHANGED')
          const before = await lstat(path)
          const handle = await open(path, 'r+')
          try {
            const held = await handle.stat()
            if (!before.isFile() || before.nlink !== 1 || before.size || before.dev !== held.dev || before.ino !== held.ino) {
              throw new SandboxError('OUTPUT_CHANGED')
            }
            await handle.writeFile(bytes, { signal })
          } finally { await handle.close() }
        } else await writeFile(path, bytes, { signal, flag: 'wx', mode: 0o600 })
      }
    }
    return stdout
  })
}

interface Workspace {
  governance?: SandboxSpec['governance']
  worker: string
  runtime?: string
  image?: SandboxSpec['image']
  extensionSnapshot?: SandboxSpec['extensionSnapshot']
  positional?: boolean
  fields: string[]
  target: string
  directory?: boolean
  extras?: string[]
  stdoutBytes: number
  maxBytes?: number
  exactBytes?: boolean
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}

function budget(value: unknown, fallback: number) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback
}

function collectPaths(value: unknown, add: (path: string, entry: Record<string, unknown>) => void) {
  if (Array.isArray(value)) {
    for (const item of value) collectPaths(item, add)
  } else if (typeof value === 'string') add(value, {})
  else if (value && typeof value === 'object') {
    const entry = record(value)
    if (typeof entry.path === 'string') add(entry.path, entry)
    else for (const item of Object.values(entry)) collectPaths(item, add)
  }
}

/**
 * Run a job-file worker and verify its parsed receipt against an independent
 * read-only scan before committing the named file or directory.
 * @param spec - Adapter-owned path fields and worker.
 * @param payload - Authorized JSON job with Session root and limits.
 * @param signal - Caller, teardown and timeout cancellation.
 * @param parse - Business checks on bounded stdout. Rejection discards all outputs.
 * @returns Validated receipt after settlement.
 */
export async function withWorkspace<T>(spec: Workspace, payload: object, signal: AbortSignal,
  parse: (text: string, output: string) => T | Promise<T>): Promise<T> {
  const data = record(payload)
  const root = data.root
  if (typeof root !== 'string' || !isAbsolute(root) || resolve(root) !== root) throw new SandboxError('WORKSPACE')
  const limits = record(data.limits)
  const roots = data.trustedRoots ?? limits.trustedRoots
  if (roots !== undefined && (!Array.isArray(roots) || !roots.some((dir: unknown) =>
    typeof dir === 'string' && isAbsolute(dir) && (dir === root || root.startsWith(dir + sep))))) throw new SandboxError('WORKSPACE')
  const args = record(data.args ?? data.request)
  const names = new Set<string>()
  for (const field of spec.fields) {
    const value = args[field]
    if (field === 'items' && Array.isArray(value)) {
      for (const item of value) collectPaths(record(item).input, path => names.add(path))
    } else collectPaths(value, path => names.add(path))
  }
  for (const path of names) {
    if (/\.dat$/i.test(path)) names.add(path.slice(0, -4) + '.hdr')
    if (path === args.flow_bundle) {
      for (const file of ['filled.tif', 'conditioned.tif', 'direction.tif', 'accumulation.tif', 'boundary-flags.tif']) {
        names.add(path.slice(0, path.lastIndexOf('/') + 1) + file)
      }
    }
  }
  if (!names.size || names.size > 256) throw new SandboxError('PATH_DENIED')
  const paths: Record<string, string> = {}
  const maxBytes = budget(limits.maxFileBytes ?? data.maxFileBytes, spec.maxBytes ?? 512 * 2 ** 20)
  const inputs = [...names].map((path, i) => {
    const name = String(i) + extname(path).toLowerCase()
    paths[name] = path
    return { path, name, maxBytes, exactBytes: !!spec.exactBytes }
  })
  const output = spec.target === 'compliance-report.json' ? spec.target : args[spec.target]
  const target = typeof output === 'string' && args.operation !== 'inspect' ? output : undefined
  const workspace: NonNullable<SandboxSpec['workspace']> = {
    paths, invocation: spec.runtime ? 'raster' : spec.positional ? 'positional' : 'job', ...(target && { target }),
  }
  const files = target && !spec.directory ? [basename(target)] : []
  const resources = await assets(spec.worker)
  if (spec.runtime) resources.push(spec.worker)
  const adjusted = { ...data, root: '/output/.workspace',
    ...('trustedRoots' in data && { trustedRoots: ['/output/.workspace'] }),
    ...('tempRoot' in data && { tempRoot: '/output/.scratch' }),
    ...('trustedRoots' in limits && { limits: { ...limits, trustedRoots: ['/output/.workspace'] } }),
  }
  const jobBytes = JSON.stringify(adjusted)
  return withSandbox({
    ...(spec.governance && { governance: spec.governance }),
    ...(spec.image !== undefined && { image: spec.image }),
    ...(spec.extensionSnapshot !== undefined && { extensionSnapshot: spec.extensionSnapshot }),
    root, worker: spec.runtime ?? spec.worker, resources, inputs, workspace,
    inputBytes: budget(limits.maxBatchBytes, (names.size + 3) * maxBytes) + Buffer.byteLength(jobBytes),
    outputBytes: Math.max(2 ** 20, maxBytes, budget(limits.maxOutputBytes, maxBytes), budget(limits.maxTempBytes, maxBytes)),
    stdoutBytes: spec.stdoutBytes, memoryBytes: budget(limits.memoryBytes, 2 ** 31),
    ...(target && { destination: { path: target, directory: !!spec.directory, files } }),
  }, signal, async (job) => {
    await job.prepare('job.json', jobBytes)
    const { stdout, outputs } = await job.run({})
    const receipt = await parse(stdout, job.output)
    if (target) {
      const declared = new Set(spec.extras)
      const verified = new Set<string>()
      collectPaths(receipt, (path, entry) => {
        if (spec.directory ? !path.startsWith(target + '/') : path !== target) return
        const file = basename(path)
        const observed = outputs[file]
        if (!observed || (entry.sha256 !== undefined && entry.sha256 !== observed.sha256)
          || (entry.sizeBytes ?? entry.bytes ?? entry.size_bytes ?? observed.bytes) !== observed.bytes) {
          throw new SandboxError('OUTPUT_QC_FAILED')
        }
        declared.add(file)
        if (entry.sha256 === observed.sha256) verified.add(file)
      })
      if (!spec.directory && !verified.has(basename(target))) throw new SandboxError('OUTPUT_QC_FAILED')
      if (spec.directory) files.push(...declared)
      if (!files.length || files.some(file => !outputs[file]) || files.length !== Object.keys(outputs).length) {
        throw new SandboxError('OUTPUT_QC_FAILED')
      }
      await job.readback()
    } else if (Object.keys(outputs).length) throw new SandboxError('OUTPUT_QC_FAILED')
    return receipt
  })
}

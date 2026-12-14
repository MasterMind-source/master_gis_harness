/** Export one authorized recorded GIS artifact with bounded lineage and QC. */
import { GisHarnessError } from '@deepseek-ai/dsh-gis-workbench-policy'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import type { WorkspaceFileScope } from '@deepseek-ai/dsh-api-workspace-files'
import type {} from '@deepseek-ai/dsh-fs'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-session-persistence'
import z from '@deepseek-ai/schemastery'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdtemp, link, lstat, open, realpath, unlink, rmdir } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32 } from 'node:zlib'

export interface Config { python: string; workspaceRoot: string; maxSourceBytes: number; timeoutMs: number }
export const Config = z.object({
  python: z.string().required(), workspaceRoot: z.string().required(),
  maxSourceBytes: z.number().required(), timeoutMs: z.number().required(),
})
export const name = 'gis-delivery-export'
export const inject = ['tools', 'subprocess', 'workspaceFiles', 'fs', 'sandboxPolicy']
const worker = fileURLToPath(new URL('./zip-worker.py', import.meta.url))
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const artifacts = {
  gpkg: { packagePath: 'data/source.gpkg', mediaType: 'application/geopackage+sqlite3' },
  png: { packagePath: 'map/map.png', mediaType: 'image/png' },
} as const
type ArtifactKind = keyof typeof artifacts
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex')
const pngBitDepths = new Map([
  [0, [1, 2, 4, 8, 16]], [2, [8, 16]], [3, [1, 2, 4, 8]], [4, [8, 16]], [6, [8, 16]],
])
class ExportError extends GisHarnessError {
  constructor(code: string) { super(`GIS_DELIVERY_${code}: export refused`, `GIS_DELIVERY_${code}`) }
}
function fail(code: string): never { throw new ExportError(code) }
function inside(root: string, path: string) { const rel = relative(root, path); return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) }
function object(value: unknown): Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {} }

async function canonicalDirectory(path: string): Promise<string> {
  if (path === '/' || !isAbsolute(path) || resolve(path) !== path || await realpath(path) !== path || !(await lstat(path)).isDirectory()) fail('CONFIG')
  return path
}
function artifactKind(path: string): ArtifactKind {
  if (/\.gpkg$/i.test(path)) return 'gpkg'
  if (/\.png$/i.test(path)) return 'png'
  return fail('PATH')
}

async function checkedPath(root: string, value: string, purpose: 'source' | 'output'): Promise<string> {
  if (!value || value.length > 1024 || isAbsolute(value) || /[\\:\0|]/.test(value) || value.split('/').some(x => !x || x === '.' || x === '..')) fail('PATH')
  if (purpose === 'output' && !/^[A-Za-z][A-Za-z0-9_-]{0,80}\.zip$/.test(value)) fail('PATH')
  const full = resolve(root, value)
  if (!inside(root, full) || full === root) fail('PATH')
  let cursor = root
  const parts = relative(root, full).split(sep)
  for (const [i, part] of parts.entries()) {
    cursor = join(cursor, part)
    try {
      const stat = await lstat(cursor)
      if (stat.isSymbolicLink() || (i < parts.length - 1 && !stat.isDirectory())) fail('PATH')
      if (i === parts.length - 1) {
        if (purpose === 'output') fail('OUTPUT_EXISTS')
        if (!stat.isFile()) fail('PATH')
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; if (i !== parts.length - 1) fail('PATH') }
  }
  return full
}
async function readSource(
  ctx: Context, scope: WorkspaceFileScope, path: string, kind: ArtifactKind | 'json', expected: string, maxBytes: number, signal: AbortSignal,
): Promise<Buffer> {
  const full = await checkedPath(scope.workspaceRoot, path, 'source')
  if (kind === 'gpkg') await refuseSidecars(full)
  const stat = await ctx.workspaceFiles.stat(scope, full, signal)
  if (stat.absolutePath !== full || stat.bytes === undefined || stat.bytes < 1 || stat.bytes > maxBytes || stat.bytes > 67108864) fail('SOURCE_LIMIT')
  const hash = createHash('sha256'), parts: Buffer[] = []
  let offset = 0
  while (offset < stat.bytes) {
    signal.throwIfAborted()
    await checkedPath(scope.workspaceRoot, path, 'source')
    const range = { offset, length: Math.min(65536, stat.bytes - offset) }
    const chunk = await ctx.workspaceFiles.readBytes(scope, full, { range }, signal)
    if (chunk.version !== stat.version || chunk.absolutePath !== full || chunk.offset !== offset || !chunk.data.length || offset + chunk.data.length > stat.bytes) fail('SOURCE_CHANGED')
    const bytes = Buffer.from(chunk.data); parts.push(bytes); hash.update(bytes); offset += bytes.length
  }
  await checkedPath(scope.workspaceRoot, path, 'source')
  const after = await ctx.workspaceFiles.stat(scope, full, signal)
  const digest = hash.digest('hex')
  if (after.version !== stat.version || after.bytes !== stat.bytes || after.absolutePath !== full || digest !== expected) fail('SOURCE_CHANGED')
  if (kind === 'gpkg') await refuseSidecars(full)
  const buffer = Buffer.concat(parts, stat.bytes)
  if (kind === 'png') validatePngHeader(buffer)
  else if (kind === 'gpkg' && (buffer.length < 100 || buffer.subarray(0, 16).toString('latin1') !== 'SQLite format 3\0'
    || ![0x47504b47, 0x47503130, 0x47503131].includes(buffer.readUInt32BE(68)))) fail('GPKG_FORMAT')
  return buffer
}

function validatePngHeader(bytes: Buffer): void {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(pngSignature)
    || bytes.readUInt32BE(8) !== 13 || bytes.toString('latin1', 12, 16) !== 'IHDR'
    || crc32(bytes.subarray(12, 29)) !== bytes.readUInt32BE(29)
    || !pngBitDepths.get(bytes.readUInt8(25))?.includes(bytes.readUInt8(24))
    || bytes[26] !== 0 || bytes[27] !== 0 || (bytes[28] !== 0 && bytes[28] !== 1)) fail('PNG_FORMAT')

  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20)
  if (width === 0 || height === 0 || width > 16384 || height > 16384 || width * height > 67108864) fail('PNG_DIMENSIONS')
}

async function refuseSidecars(path: string): Promise<void> {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try { await lstat(path + suffix) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error }
    fail('SOURCE_SIDECAR')
  }
}

async function publish(cwd: string, output: string, archive: Buffer, signal: AbortSignal): Promise<void> {
  const directory = await open(cwd, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  const pinned = `/proc/self/fd/${directory.fd}`
  let temporary: string | undefined
  let staged: string | undefined
  try {
    if (await realpath(pinned) !== cwd) fail('PATH_CHANGED')
    temporary = await mkdtemp(join(pinned, '.gis-delivery-'))
    staged = join(temporary, 'archive.zip')
    const file = await open(staged, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    try { await file.writeFile(archive); await file.sync() } finally { await file.close() }
    if (await realpath(pinned) !== cwd) fail('PATH_CHANGED')
    signal.throwIfAborted()
    try { await link(staged, join(pinned, output)) }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') fail('OUTPUT_EXISTS'); throw error }
    if (await realpath(pinned) !== cwd) fail('PUBLICATION_UNKNOWN')
  } finally {
    if (staged) await unlink(staged).catch(() => {})
    if (temporary) await rmdir(temporary).catch(() => {})
    await directory.close()
  }
}

function safeMetadata(record: Record<string, unknown>, kind: ArtifactKind, path: string, hash: string, sizeBytes: number) {
  const versions = object(record.versions), output: Record<string, unknown> = {}
  for (const key of ['toolVersion', 'pluginVersion', 'algorithmVersion', 'ruleSetVersion', 'engine.gdal', 'engine.qgis']) if (typeof versions[key] === 'string') output[key] = String(versions[key]).slice(0, 128)
  const claims = Array.isArray(record.claims) ? record.claims.slice(0, 8).map((item) => {
    const c = object(item), observations = object(c.observations), clean: Record<string, unknown> = {}
    for (const key of ['readbackPassed', 'geometryPreserved', 'fieldSchemaMatches', 'featureCountMatches', 'passed', 'status']) {
      const value = observations[key]
      if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') clean[key] = typeof value === 'string' ? value.slice(0, 80) : value
    }
    return { producer: typeof c.producer === 'string' ? c.producer.slice(0, 100) : null, scope: typeof c.scope === 'string' ? c.scope.slice(0, 80) : null, status: typeof c.status === 'string' ? c.status.slice(0, 80) : 'UNKNOWN', observations: clean }
  }) : []
  const { packagePath, mediaType } = artifacts[kind]
  return { schemaId: 'gis-harness/delivery-manifest', schemaVersion: 1, createdAt: new Date().toISOString(), completeness: 'COMPLETE', entries: [{ packagePath, role: 'recorded-artifact', mediaType, sizeBytes, sha256: hash, source: { callId: String(object(record.source).callId).slice(0, 128), tool: String(record.tool).slice(0, 128), recordedPath: path.slice(0, 512), state: 'VERIFIED' } }], provenance: { independentQc: record.independentQc === 'NOT_VERIFIED' ? 'NOT_VERIFIED' : 'UNKNOWN', scientificCertification: record.scientificCertification === 'NOT_VERIFIED' ? 'NOT_VERIFIED' : 'UNKNOWN', versions: output, producerQc: claims }, limitations: ['PACKAGING_INTEGRITY_ONLY', 'SCIENTIFIC_VALIDITY_NOT_CERTIFIED'] }
}

type VerifiedLink = { path: string; sha256: string }
type PackageInput = VerifiedLink & {
  packagePath: string
  mediaType: string
  kind: ArtifactKind | 'json'
  callId: string
  tool: string
  role: 'recorded-input' | 'recorded-artifact'
}

function verifiedLink(value: unknown, cwd: string): VerifiedLink {
  const item = object(value)
  if (typeof item.path !== 'string' || typeof item.recordedHash !== 'string'
    || !/^[a-f0-9]{64}$/.test(item.recordedHash) || item.integrity !== 'HASH_MATCH'
    || item.currentHash !== item.recordedHash) fail('INPUT_NOT_VERIFIED')
  const full = resolve(cwd, item.path)
  if (!inside(cwd, full) || full === cwd) fail('INPUT_PATH')
  return { path: relative(cwd, full).split(sep).join('/'), sha256: item.recordedHash }
}

function oneOutput(record: Record<string, unknown>, cwd: string): VerifiedLink {
  if (!Array.isArray(record.outputs) || record.outputs.length !== 1) fail('RECEIPT_OUTPUT')
  const link = verifiedLink(record.outputs[0], cwd)
  if (!link.path.toLowerCase().endsWith('.json')) fail('RECEIPT_OUTPUT')
  return link
}

function sameFile(a: VerifiedLink, b: VerifiedLink): boolean {
  return a.path === b.path && a.sha256 === b.sha256
}

async function readThematicBundle(
  ctx: Context, scope: WorkspaceFileScope, map: Record<string, unknown>, stats: Record<string, unknown>,
  style: Record<string, unknown>, primary: VerifiedLink, maxBytes: number, signal: AbortSignal,
) {
  const cwd = scope.workspaceRoot
  if (!Array.isArray(map.inputs) || map.inputs.length !== 3) fail('MAP_INPUTS')
  const [zones, statistics, styling] = map.inputs.map(item => verifiedLink(item, cwd))
  if (!zones || !statistics || !styling || !zones.path.toLowerCase().endsWith('.gpkg')
    || new Set([primary.path, zones.path, statistics.path, styling.path]).size !== 4
    || !sameFile(statistics, oneOutput(stats, cwd)) || !sameFile(styling, oneOutput(style, cwd))) {
    fail('MAP_INPUTS')
  }
  const zonalSources = Array.isArray(stats.inputs) ? stats.inputs.map(object)
    .filter(item => typeof item.path === 'string' && item.path.toLowerCase().endsWith('.gpkg')) : []
  if (zonalSources.length !== 1 || !sameFile(zones, verifiedLink(zonalSources[0], cwd))) fail('STATS_SOURCE_MISMATCH')
  const from = (record: Record<string, unknown>) => ({ callId: String(object(record.source).callId), tool: String(record.tool) })
  const inputs: PackageInput[] = [
    { ...primary, ...artifacts.png, ...from(map), kind: 'png', role: 'recorded-artifact' },
    { ...zones, ...from(stats), kind: 'gpkg', mediaType: artifacts.gpkg.mediaType,
      packagePath: 'data/zones.gpkg', role: 'recorded-input' },
    { ...statistics, ...from(stats), kind: 'json', mediaType: 'application/json',
      packagePath: 'data/zonal-statistics.json', role: 'recorded-artifact' },
    { ...styling, ...from(style), kind: 'json', mediaType: 'application/json',
      packagePath: 'map/style.json', role: 'recorded-artifact' },
  ]
  const entries = []
  let remaining = maxBytes
  for (const input of inputs) {
    const bytes = await readSource(ctx, scope, input.path, input.kind, input.sha256, remaining, signal)
    remaining -= bytes.length
    entries.push({ ...input, bytes })
  }
  return entries
}

/** Register only the Native export Tool. @param ctx - Host providers. @param config - bounded local runtime settings. */
export function apply(ctx: Context, config: Config): void {
  if (!(ctx.subprocess instanceof LocalSubprocessRuntime) || !isAbsolute(config.python) || !isAbsolute(config.workspaceRoot) || !Number.isSafeInteger(config.maxSourceBytes) || config.maxSourceBytes < 1 || config.maxSourceBytes > 67108864 || !Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 1 || config.timeoutMs > 30000) fail('CONFIG')
  const lifetime = new AbortController(), active = new Set<Promise<unknown>>()
  ctx.effect(() => async () => { lifetime.abort(); await Promise.allSettled([...active]) })
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'gis.delivery.export',
    description: 'Package a recorded GeoPackage or map PNG with hashes and optional companion receipts.',
    parameters: {
      path: { type: 'string', required: true, description: 'Exact recorded Session-relative .gpkg or .png output path.' },
      callId: { type: 'string', required: true, description: 'Exact completed producer call ID in this Session.' },
      output: { type: 'string', required: true, description: 'New Session-relative ZIP filename; existing files are never overwritten.' },
      validationCallId: { type: 'string', description: 'GeoPackage only. Exact completed dataset.schema_validate call ID to include its recorded summary.' },
      statisticsCallId: { type: 'string', description: 'PNG only. Exact completed raster.zonal_statistics call ID.' },
      styleCallId: { type: 'string', description: 'PNG only. Exact completed map.create_style call ID.' },
    },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      const session = exec.agent?.session
      if (!session || session.id !== exec.agent?.id || !session.header.cwd) fail('SESSION')
      const signal = AbortSignal.any([exec.signal, lifetime.signal, AbortSignal.timeout(config.timeoutMs)])
      const cwd = await canonicalDirectory(session.header.cwd)
      const deployment = await canonicalDirectory(config.workspaceRoot)
      if (!inside(deployment, cwd)) fail('SESSION_SCOPE')
      const requireWrite = () => {
        const policy = ctx.sandboxPolicy.resolve({ session })
        if (policy.mode === 'read-only' || policy.workspaceRoot !== cwd) fail('WRITE_PERMISSION')
      }
      requireWrite()
      const sourcePath = String(args.path), callId = String(args.callId), outputName = String(args.output)
      const kind = artifactKind(sourcePath)
      const sourceFull = await checkedPath(cwd, sourcePath, 'source')
      await checkedPath(cwd, outputName, 'output')
      if (kind === 'png' && args.validationCallId !== undefined) fail('PNG_SCHEMA_VALIDATION')
      if ((args.statisticsCallId === undefined) !== (args.styleCallId === undefined)
        || kind !== 'png' && args.statisticsCallId !== undefined) fail('PNG_RECEIPT_PAIR')
      const scope: WorkspaceFileScope = { sessionId: session.id, workspaceRoot: cwd }
      const invoke = async (kind: string, exactCallId: string, path?: string) => {
        const result = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: `delivery-${randomUUID()}` as ToolCallId, name: 'gis.provenance.query', arguments: JSON.stringify({ kind, callId: exactCallId, ...(path ? { path } : {}), limit: 2 }) }], agent: exec.agent as NonNullable<typeof exec.agent>, signal })
        const item = result.results[0]?.result
        if (!item || item.isError || item.value === undefined) fail('PROVENANCE_UNAVAILABLE')
        return item.value
      }
      const pending = (async () => {
        signal.throwIfAborted()
        const view = object(await invoke('artifact', callId, sourcePath)), records = Array.isArray(view.records) ? view.records : []
        if (view.status !== 'RECORDED_VIEW' || records.length !== 1) fail('SOURCE_NOT_RECORDED')
        const record = object(records[0]), outputs = Array.isArray(record.outputs) ? record.outputs : []
        const link = outputs.map(object).find(item => item.path === sourceFull || item.path === sourcePath)
        if (record.execution !== 'COMPLETED' || record.receiptBinding !== 'RECORDED_IDENTITY_MATCH' || object(record.source).callId !== callId || !link || link.integrity !== 'HASH_MATCH' || typeof link.recordedHash !== 'string' || !/^[0-9a-f]{64}$/.test(link.recordedHash) || link.currentHash !== link.recordedHash) fail('SOURCE_NOT_TRUSTED')
        if (object(record.source).sessionId !== session.id) fail('SOURCE_SESSION')
        if (kind === 'png' && record.tool !== 'map.export_layout' && record.tool !== 'map.produce') fail('SOURCE_NOT_TRUSTED')
        const sourceHash = link.recordedHash
        const companion = async (id: string, tool: string) => {
          const view = object(await invoke('tool', id))
          if (view.status !== 'RECORDED_VIEW' || !Array.isArray(view.records) || view.records.length !== 1) fail('RECEIPT_NOT_RECORDED')
          const entry = object(view.records[0]), identity = object(entry.source)
          if (entry.tool !== tool || entry.execution !== 'COMPLETED' || entry.receiptBinding !== 'RECORDED_IDENTITY_MATCH'
            || identity.callId !== id || identity.sessionId !== session.id) fail('COMPANION_NOT_TRUSTED')
          return entry
        }
        const multiEntries = args.statisticsCallId !== undefined && args.styleCallId !== undefined
          ? await readThematicBundle(ctx, scope, record, await companion(args.statisticsCallId, 'raster.zonal_statistics'),
            await companion(args.styleCallId, 'map.create_style'), { path: sourcePath, sha256: sourceHash }, config.maxSourceBytes, signal)
          : undefined
        let validation: Record<string, unknown> | undefined
        if (args.validationCallId !== undefined) {
          const v = object(await invoke('tool', String(args.validationCallId))), rs = Array.isArray(v.records) ? v.records : []
          if (v.status !== 'RECORDED_VIEW' || rs.length !== 1) fail('QC_NOT_RECORDED')
          const qc = object(rs[0])
          if (qc.execution !== 'COMPLETED' || qc.receiptBinding !== 'RECORDED_IDENTITY_MATCH' || qc.tool !== 'dataset.schema_validate' || object(qc.source).callId !== args.validationCallId || object(qc.source).sessionId !== session.id) fail('QC_NOT_TRUSTED')
          const inputs = Array.isArray(qc.inputs) ? qc.inputs.map(object) : []
          if (!inputs.some(item => (item.path === sourcePath || item.path === sourceFull)
            && item.recordedHash === link.recordedHash && item.currentHash === link.recordedHash && item.integrity === 'HASH_MATCH')) fail('QC_SOURCE_MISMATCH')
          validation = { callId: args.validationCallId, tool: qc.tool, outcome: 'RECORDED',
            claims: safeMetadata(qc, kind, sourcePath, sourceHash, 0).provenance.producerQc }

        }
        const bytes = multiEntries?.[0]?.bytes ?? await readSource(ctx, scope, sourcePath, kind, sourceHash, config.maxSourceBytes, signal)
        const manifest = { ...safeMetadata(record, kind, sourcePath, sourceHash, bytes.length),
          deliveryId: randomUUID(), ...(validation ? { validation } : {}),
          ...(multiEntries ? {
            entries: multiEntries.map(item => ({
              packagePath: item.packagePath, mediaType: item.mediaType, role: item.role,
              sizeBytes: item.bytes.length, sha256: item.sha256,
              source: { callId: item.callId.slice(0, 128), tool: item.tool, recordedPath: item.path.slice(0, 512), state: 'VERIFIED' },
            })),
            mapReceipt: { callId: callId.slice(0, 128), tool: record.tool, inputHashes: multiEntries.slice(1).map(item => item.sha256) },
          } : {}),
        }
        const manifestText = JSON.stringify(manifest, null, 2) + '\n'
        const stdin = JSON.stringify(multiEntries ? { mode: 'png-multi', entries: multiEntries.map(item => ({ packagePath: item.packagePath, payload: item.bytes.toString('base64'), sha256: item.sha256, sizeBytes: item.bytes.length })), manifest: manifestText } : { packagePath: artifacts[kind].packagePath, payload: bytes.toString('base64'), sourceHash, manifest: manifestText })
        const h = ctx.subprocess.spawn({ argv: [config.python, '-I', '-B', worker], cwd, signal, graceMs: 100, stdio: { stdin: { data: stdin }, stdout: { maxBytes: Math.min(config.maxSourceBytes * 2 + 1048576, 140000000) }, stderr: { maxBytes: 4096 } }, env: { PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1', HOME: cwd, TMPDIR: cwd } })
        const [done, exited] = await Promise.all([h.done, h.waitForExit()])
        if (!exited) fail('OUTCOME_UNKNOWN')
        signal.throwIfAborted()
        const stdout = h.collected.stdout?.readFrom(0)
        if (done.exitCode !== 0 || !stdout || stdout.lossy) fail('ZIP_FAILED')
        const workerResult = object(JSON.parse(stdout.text)), zip = Buffer.from(String(workerResult.zip), 'hex')
        if (zip.length < 22 || sha(zip) !== workerResult.sha256) fail('ZIP_INVALID')
        if (kind === 'gpkg') await refuseSidecars(sourceFull)
        if (multiEntries) {
          for (const item of multiEntries) {
            if (item.kind === 'gpkg') await refuseSidecars(await checkedPath(cwd, item.path, 'source'))
          }
        }
        requireWrite()
        await publish(cwd, basename(outputName), zip, signal)
        return { success: true, sessionId: session.id, callId: exec.callId, tool: 'gis.delivery.export', output: { path: outputName, sha256: String(workerResult.sha256), sizeBytes: zip.length, mediaType: 'application/zip' }, manifestSha256: sha(Buffer.from(manifestText)), source: { path: sourcePath, sha256: sourceHash }, qc: { packaging: 'PASS', byteIntegrity: 'PASS', producerQc: Array.isArray(record.claims) ? 'RECORDED' : 'UNKNOWN', independentQc: 'NOT_VERIFIED', scientificCertification: 'NOT_VERIFIED' } }
      })()
      active.add(pending)
      try { return await pending } finally { active.delete(pending) }
    },
  })))
}

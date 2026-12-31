/** Admit, render and atomically publish one unified cartography job. */
import type { Context } from '@deepseek-ai/cordis'
import { preservesLayoutQuality } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { publishArtifacts, SandboxError, withSandbox, type Sandbox, type SandboxSpec } from '@deepseek-ai/dsh-gis-sandbox-runner'
import {
  defineTool, validateJsonSchemaValue, valueSchemaSpecToJsonSchema, type InferArgs, type InferValue,
} from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import type { Config, MapSemanticQaHost } from './index.ts'
import type { manifestSchema, pipelineParameters, PlannedPages } from './pipeline-spec.ts'
import type { SemanticQaInput, SemanticQaOutcome, SemanticQaTask } from './semantic-qa.ts'
import { selectedFeatures, type SelectionPolicy } from './selection.ts'
import {
  atlasQaFilename, atlasQaLimitError, atlasQaPageIndices, atlasQaPolicyOptions, matchesAtlasQa,
  matchesVisualQa, resolveAtlasQaPolicy, visualQaFacts, visualQaRoundLimit,
} from './visual-qa.ts'

const plugin = 'gis-map-production'
const worker = fileURLToPath(new URL('./pipeline.py', import.meta.url))
const manifestName = 'production.json'
const receiptName = 'receipt.json'
const manifestLimit = 128 * 1024
const observationLimit = 100_000
const observationFile = 'observations.json'
const observationBytes = 3 * 1024 * 1024
const observationSchema = { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
  id: { type: 'string', required: true },
  values: { type: 'array', items: { type: 'number' }, required: true },
  nullCount: { type: 'integer', required: true },
} } } as const
const layoutName = 'layout.qpt'
const baselineLayoutName = 'baseline.qpt'
const pipelineTool = 'map.produce_cartography'
type Request = InferArgs<typeof pipelineParameters>
type Manifest = InferValue<typeof manifestSchema>
type FileIdentity = { sha256: string; bytes: number }
type SinglePage = Extract<SemanticQaInput['layout'], { kind: 'single-page' }>
type Candidate = {
  baseline: SinglePage
  delta: NonNullable<ReturnType<SemanticQaTask['takeCandidate']>>
}
type RevisionInputs = { qpt: Buffer; payload: string }
type Evidence = NonNullable<Manifest['baselineEvidence']>
type Audit = Pick<Manifest, 'requiredFiles' | 'atlasFormats' | 'baselineEvidence' | 'semanticCritiqueSha256' | 'candidateEvidence' | 'selectedBundle' | 'semanticQaSkippedReason'>
type PipelineIO = {
  withSandbox: <T>(spec: SandboxSpec, signal: AbortSignal, inspect: (job: Sandbox) => Promise<T>) => Promise<T>
  runCartographyWorker: typeof import('@deepseek-ai/dsh-gis-map-labeling').runCartographyWorker
  publishArtifacts: typeof publishArtifacts
  mkdtemp: (prefix: string) => Promise<string>
}

function workerFailure(error: unknown): never {
  if (!(error instanceof SandboxError)) throw error
  if (!error.diagnostic && error.code !== 'PROCESS_FAILED') throw error
  const failure = new SandboxError(error.diagnostic ?? { code: 'PROCESS_FAILED', phase: 'execute', reason: 'FAILED' })
  const diagnostic = failure.diagnostic
  if (diagnostic?.fieldRole === 'attribute') {
    failure.message += failure.code === 'RESOURCE_LIMIT'
      ? ' Limit the total to 100000 observations across styled fields, including NULLs.'
      : ' Choose an existing numeric vector field with finite, representable values or NULL.'
  } else if (failure.code === 'PROCESS_FAILED' || failure.code === 'RESOURCE_LIMIT' || failure.code === 'RENDER_FAILED') {
    failure.message += ' Check the QGIS runtime and memory grant. Reduce page dimensions or DPI for large exports.'
  } else if (diagnostic?.code === 'INVALID_LAYOUT' && diagnostic.reason === 'RULE_VIOLATION') {
    failure.message += ' Remove URI prefixes such as "data:" from title and metadata. Use plain text.'
  } else if (diagnostic?.phase === 'layout' && diagnostic.fieldRole === 'crs') {
    failure.message += ' Use a valid EPSG frame CRS and matching extent. A scale bar requires a projected metre CRS.'
  } else if (diagnostic?.code === 'INVALID_LAYER') {
    failure.message += ' Check the dataset format and exact GeoPackage layerName. Omit layerName for GeoJSON.'
  } else if (diagnostic?.fieldRole === 'geometry') {
    failure.message += ' Match the style geometry to the layer geometry family.'
  }
  throw failure
}

function identify(data: Buffer): FileIdentity {
  return { bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') }
}

async function sourceVersion(path: string): Promise<string | undefined> {
  try {
    const info = await lstat(path, { bigint: true })
    return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/')
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return
    throw error
  }
}

/**
 * A broker RESOURCE_BUSY refusal before final publication starts is returned unchanged and leaves the Session usable.
 * An uncertain publication stops further jobs until the operator inspects the destination and reloads the plugin.
 * @param ctx - Tool registry and Session sandbox policy.
 * @param config - Opted-in PyQGIS runtime, roots and budgets.
 * @param resolveSemanticQa - Trusted Session services for explicitly requested critique.
 * @param io - Host sandbox, staging and publication operations. Defaults to the local GIS runner.
 * @returns Completion of dependency loading and tool registration.
 */
export async function registerCartographyPipeline(ctx: Context, config: Config,
  resolveSemanticQa: MapSemanticQaHost['resolve'],
  io?: PipelineIO,
): Promise<void> {
  const [
    { cartographyLayerResources, createCartographySession, runCartographyWorker, stageCartographyLayers },
    studio,
    { resolveSymbolPin },
    { CartographyError, cartographyReceipt, compileStyle, parseCartographyReply, prepareCartographyOutput },
    { freezeCartographyAssets, freezeSymbols },
    { atlasFiles, manifestSchema, pipelineOutput, pipelineParameters, planSchema, resolveSemanticQaPolicy },
  ] = await Promise.all([
    import('@deepseek-ai/dsh-gis-map-labeling'),
    import('@deepseek-ai/dsh-gis-qgis-studio'),
    import('@deepseek-ai/dsh-gis-map-assets'),
    import('@deepseek-ai/dsh-gis-map-styling'),
    import('./assets.ts'),
    import('./pipeline-spec.ts'),
  ])
  const planCheck = valueSchemaSpecToJsonSchema(planSchema)
  const manifestCheck = valueSchemaSpecToJsonSchema(manifestSchema)
  const receiptCheck = valueSchemaSpecToJsonSchema(pipelineOutput)
  const observationCheck = valueSchemaSpecToJsonSchema(observationSchema)
  const host = io ?? { withSandbox, runCartographyWorker, publishArtifacts, mkdtemp }
  const semanticTasks = new Map<string, SemanticQaTask>()

  function qc(): never {
    throw new CartographyError('OUTPUT_QC_FAILED', 'The frozen map inputs or output files differ from the checked export.')
  }

  function checkAtlasLimits(policy: NonNullable<ReturnType<typeof resolveAtlasQaPolicy>>, total: number, projectedBytes = 0) {
    const code = atlasQaLimitError(policy, total, projectedBytes)
    if (code === 'ATLAS_QA_PAGE_LIMIT') throw new CartographyError(code, 'All-page Atlas QA supports at most 24 pages.')
    if (code) throw new CartographyError(code, 'All-page Atlas QA previews and summary must fit in 128 KiB.')
  }

  function sameBindings(observed: Manifest['boundAssets'], expected: Manifest['boundAssets']): boolean {
    if (!observed || !expected) return observed === expected
    return observed.length === expected.length && observed.every((row, i) => {
      const entry = expected[i]
      return entry && row.target === entry.target && row.format === entry.format && row.asset_id === entry.asset_id
        && row.snapshot_digest === entry.snapshot_digest && row.version === entry.version && row.sha256 === entry.sha256
    })
  }

  function tweaks(args: Request, policy?: SelectionPolicy) {
    const rows = args.tweaks ?? []
    const snapshotIds = args.layers.flatMap(row => row.snapshot ? [row.snapshot.layerId] : [])
    if (rows.length > args.layers.length || new Set(rows.map(row => row.target)).size !== rows.length
      || new Set(snapshotIds).size !== snapshotIds.length) {
      throw new CartographyError('INVALID_SELECTION', 'Use distinct Studio layer bindings and at most one tweak per layer.')
    }
    return rows.map(({ target, selection, mode, color, stroke, size }) => {
      const layer = args.layers.find(row => row.id === target)
      const fids = selectedFeatures(layer?.snapshot, selection, policy)
      if (!layer || !fids) {
        throw new CartographyError('SELECTION_DRIFT', 'Refresh the selection for the exact target layer and revision.')
      }
      if (!/^#[a-f0-9]{6}$/iu.test(color) || (stroke !== undefined && !/^#[a-f0-9]{6}$/iu.test(stroke))
        || (size !== undefined && (!Number.isFinite(size) || size < 0.1 || size > 30))) {
        throw new CartographyError('INVALID_STYLE', 'Use #RRGGBB colors and a size from 0.1 to 30 mm.')
      }
      return { target, selection, fids, mode, symbol: { color, stroke, size } }
    })
  }

  function labelIds(layers: Request['layers']) {
    return layers.filter(row => row.labels || row.rules || row.labelingQml || row.obstacleWeight !== undefined).map(row => row.id)
  }

  function plan(value: unknown, policy: NonNullable<ReturnType<typeof resolveAtlasQaPolicy>>): PlannedPages {
    if (validateJsonSchemaValue(planCheck, value, '').length) return qc()
    const { pages } = value as InferValue<typeof planSchema>
    checkAtlasLimits(policy, pages.length)
    if (pages.length < 1 || pages.length > 24 || pages.some((row, i) => row.pageIndex !== i + 1
      || !/^-?[0-9]{1,19}$/u.test(row.featureId) || !row.pageName.length || Array.from(row.pageName).length > 120)
      || new Set(pages.map(row => row.featureId)).size !== pages.length) return qc()
    return pages
  }

  async function readArtifact(folder: string, name: string, identity: FileIdentity, signal: AbortSignal,
    limit = runtime.maxOutputBytes) {
    const path = join(folder, name)
    try {
      const info = await lstat(path)
      if (!info.isFile() || info.size !== identity.bytes || info.size > limit) return qc()
      const data = await readFile(path, { signal })
      if (data.length !== identity.bytes || identify(data).sha256 !== identity.sha256) return qc()
      return data
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        throw new CartographyError('OUTPUT_QC_FAILED', 'A checked map artifact is missing.', { cause: error })
      }
      throw error
    }
  }

  async function stageJson(folder: string, name: string, data: Buffer, signal: AbortSignal) {
    await writeFile(join(folder, name), data, { flag: 'wx', mode: 0o600, signal })
    return readArtifact(folder, name, identify(data), signal)
  }

  async function checkedManifest(stdout: string, job: Sandbox, outputs: Record<string, FileIdentity>) {
    const value = parseCartographyReply(stdout)
    const output = outputs[manifestName]
    if (!output || output.bytes < 1 || output.bytes > manifestLimit
      || !value || typeof value !== 'object' || !('manifestSha256' in value) || value.manifestSha256 !== output.sha256) return qc()
    const data = await readArtifact(job.output, manifestName, output, job.signal)
    let parsed: unknown
    try {
      parsed = JSON.parse(data.toString('utf8'))
    } catch (error) {
      throw new CartographyError('OUTPUT_QC_FAILED', 'The production manifest is invalid JSON.', { cause: error })
    }
    if (validateJsonSchemaValue(manifestCheck, parsed, '').length
      || parsed === null || typeof parsed !== 'object'
      || ['requiredFiles', 'atlasFormats', 'baselineEvidence', 'semanticCritiqueSha256', 'candidateEvidence', 'selectedBundle', 'semanticQaSkippedReason']
        .some(key => Object.hasOwn(parsed, key))) return qc()
    return { manifest: parsed as Manifest, output, itemIds: 'itemIds' in value ? value.itemIds : undefined }
  }

  function baselineLayout(itemIds: unknown, baseDigest: string, revision: number): SinglePage {
    if (!Array.isArray(itemIds) || itemIds.length > 128) return qc()
    const observed: readonly unknown[] = itemIds
    const ids: string[] = []
    for (const id of observed) {
      if (typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(id)) return qc()
      ids.push(id)
    }
    if (new Set(ids).size !== ids.length) return qc()
    return { kind: 'single-page', baseDigest, revision, layoutId: 'layout', itemIds: ids }
  }

  const { registryRoot } = config
  if (registryRoot !== undefined && (!isAbsolute(registryRoot) || registryRoot === sep
    || resolve(registryRoot) !== registryRoot || registryRoot.includes('\0'))) {
    throw new CartographyError('CONFIG', 'Configure a canonical absolute asset registry root.')
  }
  const atlasModule = import.meta.resolve('@deepseek-ai/dsh-gis-map-atlas')
  const labelingModule = import.meta.resolve('@deepseek-ai/dsh-gis-map-labeling')
  const assetsModule = import.meta.resolve('@deepseek-ai/dsh-gis-map-assets')
  const resources = [...cartographyLayerResources,
    fileURLToPath(new URL('./atlas_worker.py', atlasModule)),
    fileURLToPath(new URL('./label_worker.py', labelingModule)),
    fileURLToPath(new URL('./style_worker.py', import.meta.resolve('@deepseek-ai/dsh-gis-map-styling'))),
    fileURLToPath(new URL('./symbol_worker.py', assetsModule)),
    fileURLToPath(new URL('./backend-profile.json', assetsModule)),
    studio.qgisAssetBindings,
  ]
  const session = createCartographySession(ctx, config)
  const { runtime } = session
  ctx.effect(() => {
    const stop = ctx.tools.register(defineTool({
      name: pipelineTool,
      description: 'Compose styled and labeled vector and raster layers into a print layout or coverage atlas. '
        + 'Publish checked files together.',
      parameters: { ...pipelineParameters, atlasQaPolicy: atlasQaPolicyOptions },
      output: { schema: pipelineOutput, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute(args, exec) {
        return session.run(exec, async (signal) => {
          const { root, ...call } = session.authorize(exec)
          const print = Boolean(args.layout || args.layoutTemplate)
          if ((!print && !args.atlas) || (args.layout && args.layoutTemplate) || (args.atlasTemplate && !args.atlas)) {
            throw new CartographyError('INVALID_REQUEST', 'Supply a print layout or template, an atlas with optional template, or both.')
          }
          const maxRounds = visualQaRoundLimit(args.visualQa)
          if (maxRounds === undefined) {
            throw new CartographyError('INVALID_VISUAL_QA', 'Use only maxRounds from 1 to 3. Other adjustments require human approval.')
          }
          const atlasQaPolicy = resolveAtlasQaPolicy(args.atlasQaPolicy)
          if (!atlasQaPolicy || (args.atlasQaPolicy !== undefined && !args.atlas)) {
            throw new CartographyError('INVALID_ATLAS_QA_POLICY', 'Choose smart, even or all and an integer maxPages from 1 to 24.')
          }
          const qa = args.semanticQa?.enabled ? resolveSemanticQa(exec) : undefined
          const qaPolicy = qa && resolveSemanticQaPolicy(qa.policy)
          if (qa && qa.host.sessionId !== call.sessionId) {
            throw new CartographyError('PERMISSION', 'Map critique requires Host authorization for this Session.')
          }
          const preview = ctx.get('gisDataPreview') as { readonly selectionPolicy: SelectionPolicy } | undefined
          const selectionPolicy = preview?.selectionPolicy
          const changes = tweaks(args, selectionPolicy)
          const staged = stageCartographyLayers(args.layers, args.output, runtime.maxFileBytes)
          using target = prepareCartographyOutput(root, args.output)
          const taskKey = JSON.stringify([call.sessionId, resolve(root, args.output)])
          let task = semanticTasks.get(taskKey)
          task?.throwIfFailed()
          if (!task && qa && qaPolicy) {
            const { SemanticQaTask } = await import('./semantic-qa.ts')
            task = new SemanticQaTask()
            semanticTasks.set(taskKey, task)
          }
          const labeled = labelIds(args.layers)
          const styleRefs = staged.layers.flatMap(({ id, styleAlias, styleAsset }, index) => {
            if (!styleAsset) return []
            if (styleAlias) throw new CartographyError('INVALID_STYLE', 'Choose either a workspace QML or a registry QML for each layer.')
            return [{ ref: styleAsset, target: id, name: `registry-style-${index}.qml`, format: 'qml' as const }]
          })
          const layers = staged.layers.map(({ styleAsset, ...row }, index) => ({
            ...row, labelRequested: labeled.includes(row.id), obstacleWeight: row.obstacleWeight ?? 1,
            ...(styleAsset && { styleAlias: `registry-style-${index}.qml` }),
          }))
          const planRequest = { operation: 'plan',
            layers: layers.map(({ id, title, alias, layerName }) => ({ id, title, alias, layerName })), spec: args.atlas,
            atlasQaPolicy, qgisPrefix: runtime.qgisPrefix, qgisVersion: runtime.qgisVersion }
          const planBytes = Buffer.byteLength(JSON.stringify(planRequest))
          const requestedStyles = args.styles ?? []
          if (requestedStyles.length > 32 || new Set(requestedStyles.map(row => row.id.toLowerCase())).size !== requestedStyles.length) {
            throw new CartographyError('INVALID_STYLE', 'Supply at most 32 styles with distinct layer IDs.')
          }
          if (requestedStyles.some(style => !layers.some(row => row.id === style.id && !row.styleAlias))) {
            throw new CartographyError('INVALID_STYLE', 'Bind each renderer to a layer without an existing QML style.')
          }
          const sandboxRuntime = {
            root, worker, resources, python: runtime.python, memoryBytes: runtime.memoryBytes,
            memoryTierGiB: runtime.memoryBytes <= 2 ** 30 ? 1 : runtime.memoryBytes <= 2 ** 31 ? 2 : 4,
          } satisfies Pick<SandboxSpec, 'root' | 'worker' | 'resources' | 'python' | 'memoryBytes' | 'memoryTierGiB'>
          const fields = requestedStyles.flatMap((style) => {
            if (style.kind !== 'graduated' || ('values' in style && typeof style.values !== 'undefined')) return []
            const layer = planRequest.layers.find(row => row.id === style.id)
            if (!layer) return qc()
            return [{ ...layer, field: style.field }]
          })
          const fieldAliases = new Set(fields.map(row => row.alias))
          const observationRequest = JSON.stringify({
            operation: 'observe', fields, maxObservations: observationLimit,
            qgisPrefix: runtime.qgisPrefix, qgisVersion: runtime.qgisVersion,
          })
          const observationRequestBytes = Buffer.byteLength(observationRequest)
          if (observationRequestBytes > 64 * 1024) {
            throw new CartographyError('INVALID_REQUEST', 'The field inspection request exceeds 64 KiB.')
          }
          const observed = fields.length ? await host.withSandbox({
            ...sandboxRuntime,
            inputs: staged.inputs.filter(input => fieldAliases.has(input.name)).map(input => ({ ...input, exactBytes: true })),
            inputBytes: staged.inputBytes + observationRequestBytes, outputBytes: observationBytes, stdoutBytes: 64 * 1024,
          }, signal, async (job) => {
            await job.prepare('request.json', observationRequest)
            const { stdout, outputs } = await job.run({})
            parseCartographyReply(stdout)
            const output = outputs[observationFile]
            if (!output || Object.keys(outputs).length !== 1) return qc()
            await job.readback()
            const bytes = await readArtifact(job.output, observationFile, output, job.signal, observationBytes)
            const value = parseCartographyReply(bytes.toString('utf8'))
            if (validateJsonSchemaValue(observationCheck, value, 'observations').length) return qc()
            const list = value as InferValue<typeof observationSchema>
            if (list.length !== fields.length || list.some((row, i) => row.id !== fields[i]?.id
              || row.nullCount < 0 || !row.values.every(Number.isFinite))
              || list.reduce((count, row) => count + row.nullCount + row.values.length, 0) > observationLimit) return qc()
            return { list, inputs: job.inputs }
          }).catch(workerFailure) : undefined
          session.authorize(exec)
          const styles = requestedStyles.length ? compileStyle(requestedStyles.map((style) => {
            if (style.kind !== 'graduated' || ('values' in style && typeof style.values !== 'undefined')) return style
            const field = observed?.list.find(row => row.id === style.id) ?? qc()
            return { ...style, values: field.values,
              ...(field.nullCount > 0 && style.noDataLabel === undefined && style.noDataColor === undefined
                && { noDataLabel: 'No data' }) }
          })) : { layers: [], selectors: [] }
          const classifications = observed?.list.map((field) => {
            const style = styles.layers.find(row => row.id === field.id)
            if (!style || style.kind !== 'graduated' || style.method === 'jenks' || style.method === 'stddev') return qc()
            const first = style.classes[0] ?? qc()
            const classCounts = style.classes.map(row => row.count)
            const validCount = classCounts.reduce((count, classCount) => count + classCount, 0)
            const breaks = [first.lower, ...style.classes.map(row => row.upper)].map(value => value === 0 ? 0 : value)
            return { layerId: style.id, field: style.field, method: style.method, validCount, nullCount: field.nullCount,
              nodataCount: field.values.length - validCount, breaks, classCounts }
          })
          const workflow = exec.toolSet && 'gisWorkflow' in exec.toolSet ? exec.toolSet.gisWorkflow : undefined
          const selected = resolveSymbolPin(args.assetSnapshotDigest, workflow)
          if (!selected) throw new CartographyError('ASSET_SNAPSHOT_DRIFT', 'Use the asset snapshot pinned by the workflow.')
          const xml = await freezeCartographyAssets(selected.builtinOnly ? undefined : registryRoot, [
            ...styleRefs,
            ...(args.layoutTemplate
              ? [{ ref: args.layoutTemplate, target: 'layout', name: 'registry-layout.qpt', format: 'qpt' as const }] : []),
            ...(args.atlasTemplate
              ? [{ ref: args.atlasTemplate, target: 'atlas', name: 'registry-atlas.qpt', format: 'qpt' as const }] : []),
          ], selected.pin, signal)
          const boundAssets = xml.length ? xml.map(({ metadata }) => metadata) : undefined
          const symbols = await freezeSymbols(registryRoot, args.assetSnapshotDigest, workflow, styles.selectors, signal)
          const request = { layers, styles: styles.layers, tweaks: changes, symbols: styles.selectors,
            assetSnapshotDigest: symbols.assetSnapshotDigest, layout: args.layout, atlas: args.atlas,
            ...(classifications && { classifications }),
            ...(xml.length && { boundAssets, assetFiles: xml.map(({ name, metadata }) => ({ name, sha256: metadata.sha256 })),
              layoutTemplate: args.layoutTemplate ? 'registry-layout.qpt' : undefined,
              atlasTemplate: args.atlasTemplate ? 'registry-atlas.qpt' : undefined }),
            visualQa: { maxRounds }, atlasQaPolicy, selectionPolicy, ...(qaPolicy && !args.atlas && { revisionBaseline: true }),
            qgisPrefix: runtime.qgisPrefix, qgisVersion: runtime.qgisVersion, outputBytes: runtime.maxOutputBytes }
          const payload = JSON.stringify(request)
          const requestBytes = Buffer.byteLength(payload)
          if (requestBytes > 64 * 1024 || planBytes > 64 * 1024) {
            throw new CartographyError('INVALID_REQUEST', 'The production request exceeds 64 KiB.')
          }
          const selectedAliases = new Set(layers.filter(row => changes.some(change => change.target === row.id)).map(row => row.alias))
          // Field observations, Atlas planning and export must see the same SQLite and GeoJSON bytes.
          const inputs = staged.inputs.map((input) => {
            if (fieldAliases.has(input.name)) {
              const frozen = observed?.inputs[input.name] ?? qc()
              return { ...input, sha256: frozen.sourceSha256 }
            }
            return args.atlas || selectedAliases.has(input.name) ? { ...input, exactBytes: true } : input
          })
          // PyQGIS maps native libraries in addition to its working set. Keep the configured physical grant.
          const sandbox = {
            ...sandboxRuntime, inputs, inputBytes: staged.inputBytes + Math.max(requestBytes, planBytes),
            outputBytes: runtime.maxOutputBytes,
          } satisfies Omit<SandboxSpec, 'stdoutBytes'>
          const planned = args.atlas ? await host.runCartographyWorker(sandbox, planRequest, signal, (value, outputs, frozen) => {
            if (Object.keys(outputs).length) return qc()
            return { pages: plan(value, atlasQaPolicy), frozen }
          }).catch(workerFailure) : undefined
          session.authorize(exec)
          const pages = planned?.pages ?? []
          const atlas = args.atlas
          const formats = atlas?.formats ?? []
          const atlasPages = atlas ? pages.map(page => atlasFiles(atlas, page.pageIndex)) : []
          const atlasPreviews = atlasQaPageIndices(pages.length, atlasQaPolicy).map(atlasQaFilename)
          const qaPng = print ? 'layout.png' : atlasQaFilename(0)
          const files = [
            ...styles.layers.map(row => row.id + '.qml'),
            ...(styles.layers.length ? ['style.sld'] : []),
            ...symbols.rows.map((_row, i) => `symbol-${i}.svg`),
            ...labeled.map(id => 'labels-' + id + '.qml'),
            ...changes.map(row => 'tweak-' + row.target + '.qml'),
            ...(print ? ['layout.png', layoutName] : []),
            ...atlasPreviews,
            ...atlasPages.flat(),
          ]
          if (new Set(files.map(file => file.toLowerCase())).size !== files.length) {
            throw new CartographyError('INVALID_REQUEST', 'Use layer IDs that produce distinct artifact names.')
          }
          const exportSandbox = {
            ...sandbox, inputs: inputs.map((input) => {
              if (!planned) return input
              const frozen = planned.frozen[input.name]
              if (!frozen) return qc()
              return { ...input, sha256: frozen.sourceSha256 }
            }),
            inputBytes: sandbox.inputBytes + Buffer.byteLength(symbols.index)
              + [...symbols.files, ...xml].reduce((size, file) => size + file.bytes.length, 0),
            stdoutBytes: 64 * 1024,
          }
          const names = [manifestName, ...files]
          const sourcePaths = inputs.flatMap(({ path }) => [
            path, ...(path.toLowerCase().endsWith('.gpkg') ? ['-wal', '-shm', '-journal'].map(suffix => path + suffix) : []),
            ...(/\.tiff?$/iu.test(path) ? ['.msk', '.aux.xml', '.ovr'].map(suffix => path + suffix) : []),
          ]).map(path => join(root, path))
          const scratch = await realpath(tmpdir())
          const captureComparison = process.env.GIS_E2E_MAP_CAPTURE === '1'
          const staging = await host.mkdtemp(join(scratch, 'gis-cartography-'))
          const frozenRoot = join(staging, 'inputs')
          const baselineFolder = join(staging, 'baseline')
          const candidateFolder = join(staging, 'candidate')

          const checkSize = (manifest: Manifest, manifestBytes: number, receiptBytes: number) => {
            const total = manifest.files.reduce((n, file) => n + file.bytes, manifestBytes + receiptBytes)
            if (manifestBytes > manifestLimit || total > runtime.maxOutputBytes) {
              throw new CartographyError('BUDGET_EXCEEDED', 'The checked map bundle and receipt exceed the output limit.')
            }
            checkAtlasLimits(atlasQaPolicy, pages.length, manifestBytes
              + (manifest.visualQa.atlas?.pages.reduce((sum, page) => sum + page.artifact.bytes, 0) ?? 0))
          }

          function makeReceipt(manifest: Manifest, output: FileIdentity) {
            const receipt = cartographyReceipt({ ...call, plugin, tool: pipelineTool }, {
              path: args.output + '/' + manifestName, sha256: output.sha256, sizeBytes: output.bytes, mediaType: 'application/json',
            }, [
              ['layerCount', manifest.layerCount, 'layers', 'Frozen layers in the production manifest'],
              ['selectedFeatureCount', manifest.selectedFeatureCount, 'features',
                'Selection feature IDs verified against their frozen layers'],
              ['layoutFrameCount', manifest.frameCount, 'frames', 'Read-back QPT map frames'],
              ['layoutPlacedLabelCount', manifest.placedLabelCount, 'labels', 'Checked label placements on the print layout'],
              ['atlasPageCount', pages.length, 'pages', 'Coverage pages verified against the plan'],
              ['fileCount', files.length, 'files', 'Checked cartography files in the production manifest'],
              ...visualQaFacts(manifest.visualQa),
            ])
            const result = { manifest, ...receipt }
            if (validateJsonSchemaValue(receiptCheck, result, '').length) return qc()
            return result
          }

          const stagePass = async (job: Sandbox, folder: string, revision?: RevisionInputs) => {
            if (planned && inputs.some(input => job.inputs[input.name]?.sha256 !== planned.frozen[input.name]?.sha256)) {
              throw new CartographyError('INPUT_CHANGED', 'Frozen layers changed between atlas planning and export.')
            }
            await job.prepare('request.json', payload)
            await job.prepare('snapshot.json', symbols.index)
            for (const file of [...symbols.files, ...xml]) await job.prepare(file.name, file.bytes)
            if (revision) {
              await job.prepare(baselineLayoutName, revision.qpt)
              await job.prepare('layout-revision.json', revision.payload)
            }
            const { stdout, outputs } = await job.run({}).catch((error: unknown) => {
              if (revision && error instanceof SandboxError && error.code === 'OUTPUT_LIMIT') {
                throw new CartographyError('BUDGET_EXCEEDED', 'The candidate export exceeded its output limit.', { cause: error })
              }
              return workerFailure(error)
            })
            const { manifest, output, itemIds } = await checkedManifest(stdout, job, outputs).catch(workerFailure)
            checkSize(manifest, output.bytes, 0)
            const expected = new Set(files)
            if (manifest.assetSnapshotDigest !== symbols.assetSnapshotDigest || manifest.layerCount !== layers.length
              || manifest.styledLayerCount !== styles.layers.length + styleRefs.length || manifest.labeledLayerCount !== labeled.length
              || manifest.selectedFeatureCount !== changes.reduce((n, row) => n + row.fids.length, 0)
              || (args.layoutTemplate ? manifest.frameCount < 1 : manifest.frameCount !== (args.layout?.frames.length ?? 0))
              || manifest.placedLabelCount < 0
              || !sameBindings(manifest.boundAssets, boundAssets)
              || !isDeepStrictEqual(manifest.classifications, classifications)
              || manifest.selections.length !== changes.length
              || manifest.pages.length !== pages.length || manifest.files.length !== files.length
              || Object.keys(outputs).length !== files.length + 1) return qc()
            for (const [i, row] of manifest.selections.entries()) {
              const change = changes[i]
              if (!change || row.target !== change.target || row.mode !== change.mode
                || row.revision !== change.selection.revision || row.layerId !== change.selection.layerId
                || row.dataDigest !== change.selection.dataDigest || row.fid !== String(change.selection.fid)
                || row.fids.length !== change.fids.length || row.fids.some((fid, j) => fid !== change.fids[j])) return qc()
            }
            for (const file of manifest.files) {
              const observed = outputs[file.file]
              if (!expected.delete(file.file) || !observed || file.bytes <= 0
                || observed.bytes !== file.bytes || observed.sha256 !== file.sha256) return qc()
            }
            const observedPng = outputs[qaPng]
            if (!observedPng || !matchesVisualQa(manifest.visualQa, { file: qaPng, ...observedPng }, maxRounds,
              !revision && (print ? !args.layoutTemplate : !args.atlasTemplate))) return qc()
            const selected = manifest.visualQa.rounds[manifest.visualQa.selectedRound - 1]
            if (!selected || (print && (selected.metrics.placedLabelCount !== manifest.placedLabelCount
              || selected.metrics.mapExtents.length !== manifest.frameCount))) return qc()
            if (!matchesAtlasQa(manifest.visualQa.atlas, atlasQaPolicy, pages.length, outputs)) return qc()
            for (const [i, page] of manifest.pages.entries()) {
              const atlasQa = manifest.visualQa.atlas
              if (atlasQa?.rounds[atlasQa.selectedRound - 1]?.pages[i]?.featureId !== page.featureId) return qc()
              const expectedPage = pages[i]
              if (!expectedPage || page.pageIndex !== expectedPage.pageIndex || page.featureId !== expectedPage.featureId
                || page.pageName !== expectedPage.pageName || page.files.length !== formats.length) return qc()
              for (const [j, entry] of page.files.entries()) {
                const format = formats[j]
                if (!format || entry.format !== format || entry.file !== atlasPages[i]?.[j]
                  || outputs[entry.file]?.sha256 !== entry.sha256 || outputs[entry.file]?.bytes !== entry.bytes) return qc()
              }
            }
            for (const [i, symbol] of symbols.rows.entries()) {
              if (outputs[`symbol-${i}.svg`]?.sha256 !== symbol.sha256) return qc()
            }
            await job.readback()
            let dimensions = ''
            await mkdir(folder, { mode: 0o700 })
            for (const name of names) {
              const identity = outputs[name]
              if (!identity) return qc()
              const data = await readArtifact(job.output, name, identity, job.signal)
              if (name === qaPng) {
                if (data.length < 33 || data.toString('hex', 0, 16) !== '89504e470d0a1a0a0000000d49484452'
                  || !data.readUInt32BE(16) || !data.readUInt32BE(20)
                  || data.toString('hex', data.length - 12) !== '0000000049454e44ae426082') return qc()
                dimensions = data.toString('hex', 16, 24)
              }
              if (name === layoutName) {
                const xml = data.toString('utf8').trim()
                if (!/^(?:<\?xml[^>]*>\s*)?<Layout[\s>]/u.test(xml) || !xml.endsWith('</Layout>')) return qc()
              }
              await writeFile(join(folder, name), data, { flag: 'wx', mode: 0o600, signal: job.signal })
            }
            const result = makeReceipt(manifest, output)
            const bytes = Buffer.from(JSON.stringify(result))
            checkSize(manifest, output.bytes, bytes.length)
            await stageJson(folder, receiptName, bytes, job.signal)
            const evidence: Evidence = { preview: manifest.visualQa.selectedArtifact, metrics: selected.metrics, files: manifest.files }
            return { folder, manifest, evidence, outputs, itemIds, receipt: identify(bytes), dimensions }
          }

          type Bundle = Awaited<ReturnType<typeof stagePass>>

          async function publication(bundle: Bundle, audit: Audit, visualQa: Manifest['visualQa']) {
            const { folder, outputs } = bundle
            const manifest = { ...bundle.manifest, visualQa, ...audit }
            const original = outputs[manifestName]
            if (!original) return qc()
            const raw = await readArtifact(folder, manifestName, original, signal)
            const receipt = await readArtifact(folder, receiptName, bundle.receipt, signal)
            const data = manifest.selectedBundle ? Buffer.from(JSON.stringify(manifest)) : raw
            const result = makeReceipt(manifest, identify(data))
            const bytes = Buffer.from(JSON.stringify(result))
            checkSize(manifest, data.length, bytes.length)
            const products: Record<string, Buffer> = {}
            products[manifestName] = manifest.selectedBundle ? await stageJson(folder, 'final-' + manifestName, data, signal) : raw
            products[receiptName] = manifest.selectedBundle ? await stageJson(folder, 'final-' + receiptName, bytes, signal) : receipt
            // Only the winner's full artifact set enters the publication buffer.
            for (const file of manifest.files) products[file.file] = await readArtifact(folder, file.file, file, signal)
            return { products, result }
          }

          async function preparePublication() {
            try {
              const baseline = await host.withSandbox(exportSandbox, signal, async (job) => {
                const bundle = await stagePass(job, baselineFolder)
                const sources = await Promise.all(sourcePaths.map(sourceVersion))
                if (!task || !qa || !qaPolicy) {
                  const semantic: SemanticQaOutcome = { semanticQaSkippedReason: qa ? 'egress-denied' : 'offline' }
                  return { ...bundle, sources, semantic }
                }
                session.authorize(exec)
                const preview = bundle.outputs[qaPng]
                const qpt = bundle.outputs[layoutName]
                if (!preview) return qc()
                const layout: SemanticQaInput['layout'] = atlas ? { kind: 'atlas' }
                  : baselineLayout(bundle.itemIds, qpt?.sha256 ?? qc(), bundle.manifest.visualQa.selectedRound)
                // Only declarative text labels support font changes in the QPT revision worker.
                const attributes = []
                if (captureComparison && args.layout && layout.kind === 'single-page') {
                  const data = await readArtifact(baselineFolder, layoutName, qpt ?? qc(), job.signal)
                  for (const [tag] of data.toString('utf8').matchAll(/<LayoutItem\s[^>]*>/gu)) {
                    const itemId = /\suuid="\{([a-f0-9-]{36})\}"/u.exec(tag)?.[1]
                    const role = /\sid="dsh-(title|metadata|legend|scaleBar|northArrow|neatline|map-)[^"]*"/u.exec(tag)?.[1]
                    if (role && itemId && layout.itemIds.includes(itemId)) {
                      attributes.push({ itemId, role: role === 'map-' ? 'map' : role,
                        fontSizeDeltaPtAllowed: role === 'title' || role === 'metadata' })
                    }
                  }
                }
                const semantic = await task.critique(qa.host, qaPolicy, {
                  layout,
                  ...(attributes.length && { mapData: { attributes } }),
                  signal: job.signal,
                  async readPng(maxBytes, active) {
                    if (preview.bytes > maxBytes) return
                    return await readArtifact(baselineFolder, qaPng, preview, active)
                  },
                })
                const delta = task.takeCandidate()
                if (!delta || layout.kind === 'atlas') return { ...bundle, sources, semantic }
                await mkdir(frozenRoot, { mode: 0o700 })
                const frozen: SandboxSpec['inputs'] = []
                for (const { name } of inputs) {
                  job.signal.throwIfAborted()
                  const input = job.inputs[name]
                  if (!input) return qc()
                  await copyFile(join(job.input, name), join(frozenRoot, name))
                  frozen.push({ path: name, name, maxBytes: input.bytes, sizeBytes: input.bytes, sha256: input.sha256 })
                }
                const candidate: Candidate = { baseline: layout, delta }
                return { ...bundle, sources, semantic, candidate, frozen }
              })

              const { semanticCritique, semanticQaSkippedReason } = baseline.semantic
              const audit: Audit = args.semanticQa?.enabled ? {
                baselineEvidence: baseline.evidence, selectedBundle: 'baseline', requiredFiles: files,
                atlasFormats: formats, ...(semanticQaSkippedReason && { semanticQaSkippedReason }),
              } : {}
              if (semanticCritique && qa) {
                const digest = createHash('sha256').update(semanticCritique).digest('hex')
                await qa.host.recordResult(semanticCritique, digest, signal)
                audit.semanticCritiqueSha256 = digest
              }
              if ('candidate' in baseline) {
                session.authorize(exec)
                const revisionWorker: unknown = Reflect.get(studio, 'qgisLayoutRevisionWorker')
                if (typeof revisionWorker !== 'string') {
                  throw new CartographyError('CONFIG', 'Install QGIS Studio with layout revision support.')
                }
                const qpt = baseline.outputs[layoutName]
                if (!qpt) return qc()
                const revision = {
                  qpt: await readArtifact(baselineFolder, layoutName, qpt, signal),
                  payload: JSON.stringify(baseline.candidate),
                }
                const candidateSandbox = {
                  ...exportSandbox, resources: [...resources, revisionWorker],
                  sourceRoot: frozenRoot, inputs: baseline.frozen,
                  inputBytes: exportSandbox.inputBytes + revision.qpt.length + Buffer.byteLength(revision.payload),
                }
                let candidate: Bundle | undefined
                try {
                  candidate = await host.withSandbox(candidateSandbox, signal, job => stagePass(job, candidateFolder, revision))
                } catch (error) {
                  signal.throwIfAborted()
                  const diagnostic = error instanceof SandboxError ? error.diagnostic : undefined
                  if (diagnostic?.code === 'INVALID_LAYOUT' && diagnostic.phase === 'layout' && diagnostic.reason === 'INVALID') {
                    audit.semanticQaSkippedReason = 'invalid-revision'
                  } else if ((error instanceof CartographyError && error.code === 'BUDGET_EXCEEDED')
                    || (diagnostic?.code === 'RESOURCE_LIMIT' && diagnostic.phase === 'export' && diagnostic.reason === 'LIMIT_EXCEEDED')) {
                    audit.semanticQaSkippedReason = 'budget'
                  } else throw error
                }
                if (candidate) {
                  if (candidate.dimensions !== baseline.dimensions || candidate.manifest.frameCount !== baseline.manifest.frameCount) {
                    return qc()
                  }
                  audit.candidateEvidence = candidate.evidence
                  // The E2E host owns the private scratch tree through teardown, including failed captures.
                  if (captureComparison) {
                    const owner = await lstat(scratch)
                    if (!owner.isDirectory() || owner.uid !== process.getuid?.() || (owner.mode & 0o077)) return qc()
                    const capture = await mkdtemp(join(scratch, 'gis-map-comparison-'))
                    for (const [prefix, bundle] of [['before', baseline], ['after', candidate]] as const) {
                      for (const file of ['layout.png', layoutName]) {
                        const data = await readArtifact(bundle.folder, file, bundle.outputs[file] ?? qc(), signal)
                        await writeFile(join(capture, prefix + file.slice('layout'.length)), data, { flag: 'wx', mode: 0o600, signal })
                      }
                    }
                    await stageJson(capture, 'revision.json', Buffer.from(revision.payload), signal)
                  }
                  if (preservesLayoutQuality(baseline.evidence.metrics, candidate.evidence.metrics)) {
                    const winner = await publication(candidate, { ...audit, selectedBundle: 'candidate' }, baseline.manifest.visualQa)
                    return { ...winner, sources: baseline.sources }
                  }
                }
              }
              return { ...await publication(baseline, audit, baseline.manifest.visualQa), sources: baseline.sources }
            } finally {
              try {
                await rm(staging, { force: true, recursive: true })
              } catch (error) {
                throw new SandboxError('CLEANUP_FAILED', undefined, error)
              }
            }
          }
          const { products, result, sources } = await preparePublication()
          signal.throwIfAborted()
          session.authorize(exec)
          const verify = async () => {
            const versions = await Promise.all(sourcePaths.map(sourceVersion))
            if (versions.some((version, i) => version !== sources[i])) {
              throw new CartographyError('INPUT_CHANGED', 'Frozen layers changed before cartography publication.')
            }
            if (session.authorize(exec).root !== root) throw new SandboxError('PATH_CHANGED')
            target.verify()
          }
          try {
            target.verify()
            await host.publishArtifacts(root, args.output, products, signal, verify)
          } catch (error) {
            if (SandboxError.isResourceBusy(error)) throw error
            // The runner may have committed before losing its acknowledgment. Latch the Session until inspection.
            if (SandboxError.requiresInspection(error)
              || (error instanceof SandboxError && ['OUTPUT_EXISTS', 'PATH_CHANGED'].includes(error.code))) throw error
            throw new SandboxError('PUBLICATION_UNKNOWN', undefined, error)
          }
          return result
        })
      },
    }))
    return async () => {
      stop()
      await session.dispose()
      semanticTasks.clear()
    }
  })
}

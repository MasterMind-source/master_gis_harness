/** Admit, render and atomically publish one unified cartography job. */
import type { Context } from '@deepseek-ai/cordis'
import { withSandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { defineTool, validateJsonSchemaValue, valueSchemaSpecToJsonSchema, type InferArgs, type InferValue } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Config } from './index.ts'
import type { manifestSchema, pipelineParameters, PlannedPages } from './pipeline-spec.ts'
import { selectedFeatures, type SelectionPolicy } from './selection.ts'
import {
  atlasQaFilename, atlasQaLimitError, atlasQaPageIndices, atlasQaPolicyOptions, matchesAtlasQa,
  matchesVisualQa, resolveAtlasQaPolicy, visualQaFacts, visualQaRoundLimit,
} from './visual-qa.ts'

const plugin = 'gis-map-production'
const worker = fileURLToPath(new URL('./pipeline.py', import.meta.url))
const manifestName = 'production.json'
const pipelineTool = 'map.produce_cartography'
type Request = InferArgs<typeof pipelineParameters>
type Manifest = InferValue<typeof manifestSchema>

/**
 * @param ctx - Tool registry and Session sandbox policy.
 * @param config - Opted-in PyQGIS runtime, roots and budgets.
 * @returns Completion of dependency loading and tool registration.
 */
export async function registerCartographyPipeline(ctx: Context, config: Config): Promise<void> {
  const [
    { cartographyLayerResources, createCartographySession, runCartographyWorker, stageCartographyLayers },
    { qgisAssetBindings },
    { resolveSymbolPin },
    { CartographyError, cartographyReceipt, compileStyle },
    { freezeCartographyAssets, freezeSymbols },
    { atlasFiles, manifestSchema, pipelineOutput, pipelineParameters, planSchema },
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

  async function checkedManifest(
    stdout: string, folder: string, outputs: Record<string, { sha256: string; bytes: number }>, signal: AbortSignal,
  ) {
    let value: unknown
    try {
      value = JSON.parse(stdout)
    } catch (error) {
      throw new CartographyError('OUTPUT_QC_FAILED', 'The cartography worker returned invalid JSON.', { cause: error })
    }
    if (value && typeof value === 'object' && 'error' in value && 'message' in value
      && typeof value.error === 'string' && /^[A-Z_]{1,40}$/u.test(value.error)
      && typeof value.message === 'string' && value.message.length <= 256) throw new CartographyError(value.error, value.message)
    const output = outputs[manifestName]
    if (!output || output.bytes < 1 || output.bytes > 128 * 1024
      || !value || typeof value !== 'object' || !('manifestSha256' in value) || value.manifestSha256 !== output.sha256) return qc()
    const data = await readFile(join(folder, manifestName), { signal })
    if (data.length !== output.bytes || createHash('sha256').update(data).digest('hex') !== output.sha256) return qc()
    let parsed: unknown
    try {
      parsed = JSON.parse(data.toString('utf8'))
    } catch (error) {
      throw new CartographyError('OUTPUT_QC_FAILED', 'The production manifest is invalid JSON.', { cause: error })
    }
    if (validateJsonSchemaValue(manifestCheck, parsed, '').length) return qc()
    return { manifest: parsed as Manifest, output }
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
    qgisAssetBindings,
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
          const preview = ctx.get('gisDataPreview') as { readonly selectionPolicy: SelectionPolicy } | undefined
          const selectionPolicy = preview?.selectionPolicy
          const changes = tweaks(args, selectionPolicy)
          const staged = stageCartographyLayers(args.layers, args.output, runtime.maxFileBytes)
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
          const styles = args.styles?.length ? compileStyle(args.styles) : { layers: [], selectors: [] }
          if (styles.layers.some(style => !layers.some(row => row.id === style.id && !row.styleAlias))) {
            throw new CartographyError('INVALID_STYLE', 'Bind each renderer to a layer without an existing QML style.')
          }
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
            ...(xml.length && { boundAssets, assetFiles: xml.map(({ name, metadata }) => ({ name, sha256: metadata.sha256 })),
              layoutTemplate: args.layoutTemplate ? 'registry-layout.qpt' : undefined,
              atlasTemplate: args.atlasTemplate ? 'registry-atlas.qpt' : undefined }),
            visualQa: { maxRounds }, atlasQaPolicy, selectionPolicy,
            qgisPrefix: runtime.qgisPrefix, qgisVersion: runtime.qgisVersion, outputBytes: runtime.maxOutputBytes }
          const payload = JSON.stringify(request)
          const requestBytes = Buffer.byteLength(payload)
          if (requestBytes > 64 * 1024 || planBytes > 64 * 1024) {
            throw new CartographyError('INVALID_REQUEST', 'The production request exceeds 64 KiB.')
          }
          const selectedAliases = new Set(layers.filter(row => changes.some(change => change.target === row.id)).map(row => row.alias))
          // The export pins source bytes. Plan against the same bytes, including for SQLite layers.
          const inputs = staged.inputs.map(input => args.atlas || selectedAliases.has(input.name) ? { ...input, exactBytes: true } : input)
          const sandbox = { root, worker, resources, inputs, inputBytes: staged.inputBytes + Math.max(requestBytes, planBytes),
            python: runtime.python, memoryBytes: runtime.memoryBytes, outputBytes: runtime.maxOutputBytes }
          const planned = args.atlas ? await runCartographyWorker(sandbox, planRequest, signal, (value, outputs, frozen) => {
            if (Object.keys(outputs).length) return qc()
            return { pages: plan(value, atlasQaPolicy), frozen }
          }) : undefined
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
            ...(print ? ['layout.png', 'layout.qpt'] : []),
            ...atlasPreviews,
            ...atlasPages.flat(),
          ]
          if (new Set(files.map(file => file.toLowerCase())).size !== files.length) {
            throw new CartographyError('INVALID_REQUEST', 'Use layer IDs that produce distinct artifact names.')
          }
          return await withSandbox({
            ...sandbox, inputs: inputs.map((input) => {
              if (!planned) return input
              const frozen = planned.frozen[input.name]
              if (!frozen) return qc()
              return { ...input, sha256: frozen.sourceSha256 }
            }),
            inputBytes: sandbox.inputBytes + Buffer.byteLength(symbols.index)
              + [...symbols.files, ...xml].reduce((size, file) => size + file.bytes.length, 0),
            stdoutBytes: 64 * 1024,
            destination: { path: args.output, directory: true, files: [manifestName, ...files] },
          }, signal, async (job) => {
            if (planned && inputs.some(input => job.inputs[input.name]?.sha256 !== planned.frozen[input.name]?.sha256)) {
              throw new CartographyError('INPUT_CHANGED', 'Frozen layers changed between atlas planning and export.')
            }
            await job.prepare('request.json', payload)
            await job.prepare('snapshot.json', symbols.index)
            for (const file of [...symbols.files, ...xml]) await job.prepare(file.name, file.bytes)
            const { stdout, outputs } = await job.run({})
            const { manifest, output } = await checkedManifest(stdout, job.output, outputs, signal)
            checkAtlasLimits(atlasQaPolicy, pages.length,
              output.bytes + atlasPreviews.reduce((bytes, file) => bytes + (outputs[file]?.bytes ?? 0), 0))
            const expected = new Set(files)
            if (manifest.assetSnapshotDigest !== symbols.assetSnapshotDigest || manifest.layerCount !== layers.length
              || manifest.styledLayerCount !== styles.layers.length + styleRefs.length || manifest.labeledLayerCount !== labeled.length
              || manifest.selectedFeatureCount !== changes.reduce((n, row) => n + row.fids.length, 0)
              || (args.layoutTemplate ? manifest.frameCount < 1 : manifest.frameCount !== (args.layout?.frames.length ?? 0))
              || manifest.placedLabelCount < 0
              || !sameBindings(manifest.boundAssets, boundAssets)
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
              print ? !args.layoutTemplate : !args.atlasTemplate)) return qc()
            if (!matchesAtlasQa(manifest.visualQa.atlas, atlasQaPolicy, pages.length, outputs)) return qc()
            for (const [i, page] of manifest.pages.entries()) {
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
            session.authorize(exec)
            return { manifest, ...cartographyReceipt({ ...call, plugin, tool: pipelineTool }, {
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
            ]) }
          })
        })
      },
    }))
    return async () => {
      stop()
      await session.dispose()
    }
  })
}

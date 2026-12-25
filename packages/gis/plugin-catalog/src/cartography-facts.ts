/** Recompute cartography receipt facts from the producer's bounded readback fields. */
import { z } from 'zod'

const count = z.int().nonnegative()
const positive = z.int().positive()
const text = z.string().min(1)
const digest = z.string().regex(/^[a-f0-9]{64}$/u)
const file = z.object({ path: text, sha256: digest, sizeBytes: positive })
const artifact = file.extend({ mediaType: text })
const manifestFile = z.object({ file: text, sha256: digest, bytes: positive })
const atlasPage = z.object({ files: z.array(manifestFile.extend({
  format: z.enum(['png', 'tiff', 'geotiff', 'pdf', 'svg', 'geopdf']),
})).min(1).max(6) })
type QaMetric = [name: string, value: number | boolean | string, unit: string, definition: string]
type Metric = [...QaMetric, hash?: string, source?: string]

const symbolReadback = z.object({
  assetSnapshotDigest: digest, activePackCount: count, importedSymbols: positive,
  assets: z.array(z.object({ ref: text, sha256: digest })).min(1),
}).refine(row => row.importedSymbols === row.assets.length)
const thematicReadback = z.object({
  validCount: positive, missingCount: count, actualClasses: positive,
  classes: z.array(z.object({})).min(1), gvf: z.number().min(0).max(1).optional(),
}).refine(row => row.actualClasses === row.classes.length)
const styleReadback = z.object({ format: z.enum(['qml', 'sld']), layerCount: positive,
  renderers: z.array(text).min(1), assetSnapshotDigest: digest.optional(),
}).refine(row => row.layerCount === row.renderers.length)
const pixels = z.object({ width: positive, height: positive })
const layoutReadback = pixels.extend({ frameCount: positive.max(8), insetCount: count, template: file })
  .refine(row => row.frameCount === row.insetCount + 1 && row.template.path.endsWith('.qpt'))
const labelsReadback = pixels.extend({ placedCount: count, unplacedCount: count, overlapCount: z.literal(0) })
const atlasReadback = z.object({ manifest: z.object({
  overview: z.boolean(), dpi: positive, pages: z.array(atlasPage).min(1).max(24),
}) })
const ratio = z.number().min(0).max(1)
const edges = ['top', 'right', 'bottom', 'left'] as const
const pngMetrics = z.strictObject({
  blankRatio: ratio, edgeClipRatio: ratio, clippedEdges: z.array(z.enum(edges)).max(4),
  contrastRatio: z.number().min(1).max(21), labelOverlapRate: ratio,
})

function visualPenalty({ blankRatio, edgeClipRatio, contrastRatio, labelOverlapRate }: z.infer<typeof pngMetrics>) {
  return Math.max(0, blankRatio - 0.995) + edgeClipRatio + Math.max(0, 1.5 - contrastRatio) / 1.5 + labelOverlapRate
}

function validEdges({ clippedEdges, edgeClipRatio }: z.infer<typeof pngMetrics>) {
  return clippedEdges.join() === edges.filter(edge => clippedEdges.includes(edge)).join()
    && (clippedEdges.length === 0) === (edgeClipRatio === 0)
}

const atlasQaReadback = z.strictObject({
  mode: z.enum(['smart', 'even', 'all']),
  maxPages: positive.max(24),
  totalPageCount: positive.max(24),
  coverage: z.strictObject({ inspectedPageCount: positive.max(24), ratio, complete: z.boolean() }),
  pages: z.array(z.strictObject({
    pageIndex: count.max(23), pageNumber: positive.max(24), artifact: manifestFile.strict(), metrics: pngMetrics,
  })).min(1).max(24),
  passed: z.boolean(),
}).refine((qa) => {
  const { mode, maxPages, totalPageCount: total, pages, coverage } = qa
  const limit = mode === 'smart' ? Math.min(3, maxPages) : maxPages
  const inspected = mode === 'all' ? total : Math.min(limit, total)
  if (pages.length !== inspected || coverage.inspectedPageCount !== inspected
    || coverage.ratio !== inspected / total || coverage.complete !== (inspected === total)) return false
  if (mode === 'all' && Buffer.byteLength(JSON.stringify(qa))
    + pages.reduce((bytes, page) => bytes + page.artifact.bytes, 0) > 128 * 1024) return false
  return pages.every(({ pageIndex, pageNumber, artifact, metrics }, i) => {
    const expected = inspected === 1 ? 0 : Math.floor(i * (total - 1) / (inspected - 1))
    const file = expected === 0 ? 'atlas-preview.png' : `atlas-qa-${String(expected + 1).padStart(3, '0')}.png`
    return pageIndex === expected && pageNumber === expected + 1 && artifact.file === file && validEdges(metrics)
  }) && qa.passed === pages.every(page => visualPenalty(page.metrics) === 0)
})

/** Bounded visual QA metadata retained in production manifests and workflow receipts. */
export const visualQaReadback = z.strictObject({
  maxRounds: positive.max(3),
  selectedRound: positive.max(3),
  selectedArtifact: manifestFile.extend({ file: z.enum(['layout.png', 'atlas-preview.png']) }),
  stopReason: z.enum(['passed', 'no_improvement', 'max_rounds_reached', 'no_whitelisted_adjustment']),
  rounds: z.array(z.strictObject({
    round: positive.max(3), pngSha256: digest,
    metrics: pngMetrics,
    adjustments: z.strictObject({ canvasPaddingMm: z.union([z.literal(1), z.literal(2)]).optional() }),
  })).min(1).max(3),
  atlas: atlasQaReadback.optional(),
})
const productionReadback = z.object({ manifest: z.object({
  assetSnapshotDigest: digest, layerCount: positive, selectedFeatureCount: count,
  frameCount: count, placedLabelCount: count, labeledLayerCount: count, styledLayerCount: count,
  files: z.array(manifestFile).min(1), pages: z.array(atlasPage).max(24),
  visualQa: visualQaReadback.optional(),
}) })

function visualQaMetrics(qa: z.infer<typeof visualQaReadback>, files: z.infer<typeof manifestFile>[]): Metric[] | undefined {
  const { selectedArtifact, selectedRound, stopReason, rounds, maxRounds } = qa
  if (rounds.length > maxRounds || rounds[selectedRound - 1]?.pngSha256 !== selectedArtifact.sha256
    || !files.some(file => file.file === selectedArtifact.file && file.sha256 === selectedArtifact.sha256
      && file.bytes === selectedArtifact.bytes)) return

  let best = Infinity
  let selected = 0
  for (const [i, { round, adjustments, metrics }] of rounds.entries()) {
    if (round !== i + 1 || adjustments.canvasPaddingMm !== (i || undefined)
      || (i > 0 && rounds[i - 1]?.metrics.edgeClipRatio === 0) || !validEdges(metrics)) return
    const penalty = visualPenalty(metrics)
    const improved = penalty < best
    if (improved) {
      best = penalty
      selected = round
    }
    if (i < rounds.length - 1 && (!improved || penalty === 0)) return
  }
  const expected = best === 0 ? 'passed' : selected !== rounds.length ? 'no_improvement'
    : rounds.length === maxRounds ? 'max_rounds_reached' : 'no_whitelisted_adjustment'
  if (stopReason !== expected || selectedRound !== selected) return
  return visualQaFacts(qa)
}

/** Project only measurements that workflow checkpoints can store.
 * @param qa - Validated production manifest QA record.
 * @returns Preview measurements and Atlas coverage facts.
 */
export function visualQaFacts(
  qa: Pick<z.infer<typeof visualQaReadback>, 'maxRounds' | 'selectedRound' | 'rounds' | 'stopReason' | 'atlas'>,
): QaMetric[] {
  const { maxRounds, selectedRound, rounds, stopReason, atlas } = qa
  const facts: QaMetric[] = [
    ['visualQa.maxRounds', maxRounds, 'rounds', 'Approved visual QA round limit'],
    ['visualQa.selectedRound', selectedRound, 'round', 'Visual QA round selected for publication'],
    ['visualQa.roundCount', rounds.length, 'rounds', 'Visual QA rounds rendered'],
    ['visualQa.passed', stopReason === 'passed', 'boolean', 'Selected PNG met all visual QA thresholds'],
    ...rounds.flatMap(({ round, metrics, adjustments }): QaMetric[] => {
      const prefix = `visualQa.round${round}.`
      return [
        [prefix + 'blankRatio', metrics.blankRatio, '1', 'Fraction of PNG pixels matching the page background'],
        [prefix + 'edgeClipRatio', metrics.edgeClipRatio, '1', 'Fraction of border pixels occupied by foreground'],
        [prefix + 'clippedEdgeCount', metrics.clippedEdges.length, 'edges', 'Number of canvas edges touched by foreground'],
        [prefix + 'contrastRatio', metrics.contrastRatio, '1', 'Mean foreground to page background luminance contrast'],
        [prefix + 'labelOverlapRate', metrics.labelOverlapRate, '1', 'Fraction of placed labels sharing a footprint intersection'],
        [prefix + 'canvasPaddingMm', adjustments.canvasPaddingMm ?? 0, 'mm', 'Canvas padding added on each side of the original page'],
      ]
    }),
  ]
  if (!atlas) return facts
  const { mode, maxPages, totalPageCount, coverage, pages, passed } = atlas
  return [...facts,
    ['visualQa.atlas.mode', mode, 'mode', 'Atlas sampling mode'],
    ['visualQa.atlas.maxPages', maxPages, 'pages', 'Configured page cap for sampled Atlas QA'],
    ['visualQa.atlas.totalPageCount', totalPageCount, 'pages', 'Total pages in the verified Atlas'],
    ['visualQa.atlas.coverage.inspectedPageCount', coverage.inspectedPageCount, 'pages', 'Independently inspected Atlas pages'],
    ['visualQa.atlas.coverage.ratio', coverage.ratio, '1', 'Fraction of Atlas pages inspected'],
    ['visualQa.atlas.coverage.complete', coverage.complete, 'boolean', 'Every Atlas page was inspected'],
    ['visualQa.atlas.pageIndices', pages.map(page => page.pageIndex).join(','), 'indices', 'Inspected zero-based Atlas page indices'],
    ['visualQa.atlas.pageNumbers', pages.map(page => page.pageNumber).join(','), 'pages', 'Inspected one-based Atlas page numbers'],
    ['visualQa.atlas.passed', passed, 'boolean', 'All inspected Atlas pages met the visual QA thresholds'],
  ]
}

const dimensions = (row: z.infer<typeof pixels>, subject: string): Metric[] => [
  ['width', row.width, 'px', subject === 'PNG' ? 'Width of the decoded PNG' : 'Decoded labeling preview width'],
  ['height', row.height, 'px', subject === 'PNG' ? 'Height of the decoded PNG' : 'Decoded labeling preview height'],
]

function metrics(tool: string, value: unknown, output: z.infer<typeof artifact>): Metric[] | undefined {
  switch (tool) {
    case 'map.assets.resolve_symbols': {
      const row = symbolReadback.safeParse(value)
      if (row.success && output.mediaType === 'application/json' && output.path.endsWith('/manifest.json')) return [
        ['importedSymbols', row.data.importedSymbols, 'symbols', 'Published static SVG symbols'],
        ['activePackCount', row.data.activePackCount, 'packs', 'Active packs in the verified snapshot'],
      ]
      return
    }
    case 'map.statistics.classify': {
      const row = thematicReadback.safeParse(value)
      if (row.success && output.mediaType === 'application/json' && output.path.endsWith('/legend.json')) return [
        ['validCount', row.data.validCount, 'observations', 'Finite observations classified'],
        ['missingCount', row.data.missingCount, 'observations', 'Observations excluded'],
        ['actualClasses', row.data.actualClasses, 'classes', 'Published intervals'],
        ...row.data.gvf === undefined ? [] : [
          ['gvf', row.data.gvf, '1', 'Fraction of variance explained by Fisher–Jenks'] satisfies Metric,
        ],
      ]
      return
    }
    case 'map.styling.export':
    case 'map.styling.inspect': {
      const row = styleReadback.safeParse(value)
      if (!row.success || output.mediaType !== 'application/xml' || !output.path.endsWith('.' + row.data.format)) return
      const { assetSnapshotDigest, layerCount, format } = row.data
      const exported = tool === 'map.styling.export'
      if (exported && (format !== 'sld' || assetSnapshotDigest === undefined)) return
      return [
        ['layerCount', layerCount, 'layers',
          exported ? 'Named layers parsed from the exported SLD' : 'Layers parsed from the frozen style XML'],
        ...assetSnapshotDigest === undefined ? [] : [
          ['assetSnapshotDigest', assetSnapshotDigest, 'sha256', exported
            ? 'Immutable snapshot used by the style worker' : 'Snapshot digest recorded in the frozen style XML'] satisfies Metric,
        ],
      ]
    }
    case 'map.layout.render': {
      const row = layoutReadback.safeParse(value)
      if (row.success && output.mediaType === 'image/png' && output.path.endsWith('.png')) return [
        ...dimensions(row.data, 'PNG'),
        ['frameCount', row.data.frameCount, 'frames', 'Map frames in the verified portable QPT', row.data.template.sha256],
        ['insetCount', row.data.insetCount, 'frames', 'Inset frames in the verified portable QPT', row.data.template.sha256],
      ]
      return
    }
    case 'map.labeling.render': {
      const row = labelsReadback.safeParse(value)
      if (row.success && output.mediaType === 'image/png' && output.path.endsWith('.png')) return [
        ...dimensions(row.data, 'labeling'),
        ['placedCount', row.data.placedCount, 'labels', 'Labels placed by the native engine in the preview'],
        ['unplacedCount', row.data.unplacedCount, 'labels', 'Labels rejected by the native engine in the preview'],
        ['overlapCount', row.data.overlapCount, 'pairs', 'Intersecting placed label footprints in the preview'],
      ]
      return
    }
    case 'map.atlas.export': {
      const row = atlasReadback.safeParse(value)
      if (!row.success || output.mediaType !== 'application/json' || !output.path.endsWith('/atlas.json')) return
      const { overview, dpi, pages } = row.data.manifest
      const files = pages.flatMap(page => page.files)
      return [
        ['pageCount', pages.length, 'pages', 'Coverage features in the verified atlas manifest'],
        ['exportCount', files.length, 'files', 'Exported page files checked against the manifest'],
        ['dpi', dpi, 'dpi', 'Layout resolution recorded in the manifest'],
        ['indexMap', overview, 'boolean', 'Each verified page extent is linked to the index map'],
        ['geoPdfCount', files.filter(file => file.format === 'geopdf').length, 'files', 'GeoPDF files with GDAL-readable georeferencing'],
      ]
    }
    case 'map.produce_cartography': {
      const row = productionReadback.safeParse(value)
      if (!row.success || output.mediaType !== 'application/json' || !output.path.endsWith('/production.json')) return
      const manifest = row.data.manifest
      const visualMetrics = manifest.visualQa ? visualQaMetrics(manifest.visualQa, manifest.files) : []
      if (!visualMetrics) return
      const atlas = manifest.visualQa?.atlas
      if (atlas && (atlas.totalPageCount !== manifest.pages.length
        || manifest.visualQa?.selectedArtifact.file !== (manifest.frameCount > 0 ? 'layout.png' : 'atlas-preview.png')
        || (atlas.mode === 'all' && output.sizeBytes + atlas.pages.reduce((bytes, page) => bytes + page.artifact.bytes, 0) > 128 * 1024)
        || !atlas.pages.every(({ artifact }) => manifest.files.some(file => file.file === artifact.file
          && file.bytes === artifact.bytes && file.sha256 === artifact.sha256)))) return
      return [
        ['layerCount', manifest.layerCount, 'layers', 'Frozen layers in the production manifest'],
        ['selectedFeatureCount', manifest.selectedFeatureCount, 'features', 'Selection feature IDs verified against their frozen layers'],
        ['layoutFrameCount', manifest.frameCount, 'frames', 'Read-back QPT map frames'],
        ['layoutPlacedLabelCount', manifest.placedLabelCount, 'labels', 'Checked label placements on the print layout'],
        ['atlasPageCount', manifest.pages.length, 'pages', 'Coverage pages verified against the plan'],
        ['fileCount', manifest.files.length, 'files', 'Checked cartography files in the production manifest'],
        ...visualMetrics,
      ]
    }
    default: return
  }
}

const compliance = z.object({
  success: z.literal(true), sessionId: text, callId: text,
  report: file.extend({ path: z.literal('compliance-report.json'), mediaType: z.literal('application/json') }),
  execution: z.object({ state: z.literal('completed') }),
  summary: z.object({
    legalStatus: z.literal('UNKNOWN'), reviewRequired: z.literal(true),
    checks: z.array(z.object({ category: z.enum(['technical', 'legal']), result: z.enum(['PASS', 'FAIL', 'WARN', 'UNKNOWN']),
      reviewRequired: z.boolean() }))
      .refine(rows => rows.every(row => row.category === 'technical' || (row.result === 'UNKNOWN' && row.reviewRequired))),
  }),
})

/**
 * Read an audited cartography producer's v2 facts and card text.
 * @param raw - Native receipt with the audited identity, excluding any workbench wrapper.
 * @param tool - Exact producer tool name.
 * @returns Recomputed metadata, absent for unsupported or invalid results.
 */
export function cartographyFacts(raw: unknown, tool: string) {
  let facts: Metric[] | undefined
  let sha256: string
  if (tool === 'map.compliance_check') {
    const checked = compliance.safeParse(raw)
    if (!checked.success) return
    const { report, summary } = checked.data
    sha256 = report.sha256
    const checks = summary.checks.filter(row => row.category === 'technical')
    facts = [
      ['technicalPassCount', checks.filter(row => row.result === 'PASS').length, 'checks',
        'Technical findings reported as PASS', sha256, 'summary.checks'],
      ['technicalFailCount', checks.filter(row => row.result === 'FAIL').length, 'checks',
        'Technical findings reported as FAIL', sha256, 'summary.checks'],
      ['technicalWarnCount', checks.filter(row => row.result === 'WARN').length, 'checks',
        'Technical findings reported as WARN', sha256, 'summary.checks'],
    ]
  } else {
    const checked = z.object({ success: z.literal(true), sessionId: text, callId: text, output: artifact,
      execution: z.object({ state: z.literal('completed'), exitCode: z.literal(0) }),
      qc: z.object({ status: z.literal('PASSED'), readbackPassed: z.literal(true) }),
    }).safeParse(raw)
    if (!checked.success) return
    sha256 = checked.data.output.sha256
    facts = metrics(tool, raw, checked.data.output)
  }
  if (facts === undefined) return
  const verifiedFacts = facts.map(([name, value, unit, definition, hash = sha256, sourceField = name]) => ({
    name, value, unit, definition, formulaVersion: '1', sourceField, readbackHash: hash,
  }))
  const deliveryCard = verifiedFacts.map(fact => `${fact.name}=${fact.value} ${fact.unit} (${fact.definition})`).join('\n')
  return { verifiedFacts, deliveryCard }
}

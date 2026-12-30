/** Recompute cartography receipt facts from the producer's bounded readback fields. */
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'

const count = z.int().nonnegative()
const positive = z.int().positive()
const text = z.string().min(1)
const digest = z.string().regex(/^[a-f0-9]{64}$/u)
const file = z.object({ path: text, sha256: digest, sizeBytes: positive })
const artifact = file.extend({ mediaType: text })
const manifestFile = z.object({ file: text, sha256: digest, bytes: positive })
/** Filename suffixes for the requested Atlas delivery formats. */
export const atlasFormatExtensions = {
  png: 'png', tiff: 'tif', geotiff: 'geo.tif', pdf: 'pdf', svg: 'svg', geopdf: 'geo.pdf',
} as const
const atlasFormat = z.enum(['png', 'tiff', 'geotiff', 'pdf', 'svg', 'geopdf'])
const atlasPage = z.object({ files: z.array(manifestFile.extend({
  format: atlasFormat,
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
const featureId = z.string().regex(/^-?[0-9]{1,19}$/u)
const component = z.strictObject({
  required: z.boolean(), present: z.boolean(), valid: z.boolean(), clipped: z.boolean(),
}).refine(row => row.present ? row.required : !row.valid && !row.clipped)
const extent = z.array(z.number()).refine(bounds => bounds.length === 0
  || (bounds.length === 4 && bounds.slice(0, 2).every((min, i) => {
    const max = bounds[i + 2]
    return max !== undefined && min < max
  })))
const pngFields = z.strictObject({
  blankRatio: ratio, edgeClipRatio: ratio, clippedEdges: z.array(z.enum(edges)).max(4),
  contrastRatio: z.number().min(1).max(21), labelOverlapRate: ratio,
  placedLabelCount: count, unplacedLabelCount: count, labelRetentionRatio: ratio,
  legend: component, scaleBar: component, mapExtents: z.array(extent).max(32), mapExtentClipped: z.boolean(),
})
type PngMetrics = z.infer<typeof pngFields>
const pngMetrics = pngFields.refine((metrics) => {
  const { placedLabelCount: placed, unplacedLabelCount: unplaced, labelRetentionRatio, labelOverlapRate } = metrics
  const total = placed + unplaced
  return labelRetentionRatio === (total ? placed / total : 1) && (placed > 0 || labelOverlapRate === 0)
    && validEdges(metrics)
})

function validMapExtents(mapExtents: PngMetrics['mapExtents']) {
  return mapExtents.length > 0 && mapExtents.every(extent => extent.length > 0)
}

function integrityFailures({ legend, scaleBar, mapExtents, mapExtentClipped }: PngMetrics) {
  return [
    legend.required && !legend.present, legend.present && !legend.valid, legend.clipped,
    scaleBar.required && !scaleBar.present, scaleBar.present && !scaleBar.valid, scaleBar.clipped,
    !validMapExtents(mapExtents), mapExtentClipped,
  ]
}

function pixelLabelDeficits({ blankRatio, edgeClipRatio, contrastRatio, labelOverlapRate }: PngMetrics) {
  return [Math.max(0, blankRatio - 0.995), edgeClipRatio, Math.max(0, 1.5 - contrastRatio) / 1.5, labelOverlapRate] as const
}

function visualPenalty(metrics: PngMetrics) {
  const [blank, edge, contrast, overlap] = pixelLabelDeficits(metrics)
  return blank + edge + contrast + overlap + (1 - metrics.labelRetentionRatio) + integrityFailures(metrics).filter(Boolean).length
}

function validEdges({ clippedEdges, edgeClipRatio }: PngMetrics) {
  return clippedEdges.join() === edges.filter(edge => clippedEdges.includes(edge)).join()
    && (clippedEdges.length === 0) === (edgeClipRatio === 0)
}

function preservesMetrics(current: PngMetrics, previous: PngMetrics) {
  const failures = integrityFailures(previous)
  return current.placedLabelCount >= previous.placedLabelCount && current.unplacedLabelCount <= previous.unplacedLabelCount
    && current.labelRetentionRatio >= previous.labelRetentionRatio
    && (!previous.legend.required || current.legend.required) && (!previous.scaleBar.required || current.scaleBar.required)
    && current.mapExtents.length === previous.mapExtents.length
    && previous.mapExtents.every((extent, i) => extent.length === 0 || extent.join() === current.mapExtents[i]?.join())
    && integrityFailures(current).every((failed, i) => !failed || failures[i])
}

/**
 * Compare a single-page revision with the selected deterministic round.
 * @param before - Validated baseline measurements.
 * @param after - Validated candidate measurements.
 * @returns Whether the revision retains labels, layout components, map extents and pixel quality.
 */
export function preservesLayoutQuality(before: PngMetrics, after: PngMetrics): boolean {
  const intact = (key: 'legend' | 'scaleBar') => {
    const item = after[key]
    return item.required === before[key].required && !item.clipped && (!item.required || (item.present && item.valid))
  }
  return after.placedLabelCount >= before.placedLabelCount && after.unplacedLabelCount <= before.unplacedLabelCount
    && after.placedLabelCount + after.unplacedLabelCount >= before.placedLabelCount + before.unplacedLabelCount
    && after.labelRetentionRatio >= before.labelRetentionRatio && after.labelOverlapRate <= before.labelOverlapRate
    && after.edgeClipRatio <= before.edgeClipRatio && after.clippedEdges.every(edge => before.clippedEdges.includes(edge))
    && after.blankRatio <= before.blankRatio && after.contrastRatio >= before.contrastRatio
    && intact('legend') && intact('scaleBar') && !after.mapExtentClipped
    && after.mapExtents.length === before.mapExtents.length && after.mapExtents.length > 0
    && after.mapExtents.every((extent, i) => extent.length === 4 && extent.every((v, j) => v === before.mapExtents[i]?.[j]))
}

const stopReason = z.enum(['passed', 'no_improvement', 'max_rounds_reached', 'no_whitelisted_adjustment'])
type Selection = { selectedRound: number; maxRounds: number; stopReason: z.infer<typeof stopReason> }

function improvesPages(pages: PngMetrics[], best: PngMetrics[], atlas: boolean) {
  if (pages.length !== best.length) return false
  let improved = false
  for (const [i, old] of best.entries()) {
    const current = pages[i]
    if (!current || !preservesMetrics(current, old)) return false
    const penalty = visualPenalty(current)
    const last = visualPenalty(old)
    if (penalty > last) return false
    if (atlas) {
      const limits = pixelLabelDeficits(old)
      if (pixelLabelDeficits(current).some((value, j) => value > (limits[j] ?? 0))) return false
    }
    improved ||= penalty < last
  }
  return improved
}

function validSelection(
  { selectedRound, maxRounds, stopReason }: Selection,
  rounds: { pages: PngMetrics[]; sameIdentity: boolean }[],
  atlas = false,
) {
  if (rounds.length > maxRounds) return false
  let best: PngMetrics[] = []
  let selected = 0
  for (const [i, { pages, sameIdentity }] of rounds.entries()) {
    if (i > 0 && !best.some(page => page.edgeClipRatio > 0)) return false
    const improved = i === 0 || (sameIdentity && improvesPages(pages, best, atlas))
    if (improved) {
      best = pages
      selected = i + 1
    }
    if (i < rounds.length - 1 && (!improved || best.every(page => visualPenalty(page) === 0))) return false
  }
  const expected = best.every(page => visualPenalty(page) === 0) ? 'passed'
    : selected !== rounds.length ? 'no_improvement'
      : rounds.length === maxRounds ? 'max_rounds_reached' : 'no_whitelisted_adjustment'
  return stopReason === expected && selectedRound === selected
}

const atlasObservation = z.strictObject({ pageIndex: count.max(23), featureId, metrics: pngMetrics })
const atlasQaReadback = z.strictObject({
  mode: z.enum(['smart', 'even', 'all']),
  maxPages: positive.max(24),
  totalPageCount: positive.max(24),
  coverage: z.strictObject({ inspectedPageCount: positive.max(24), ratio, complete: z.boolean() }),
  pages: z.array(atlasObservation.extend({ pageNumber: positive.max(24), artifact: manifestFile.strict() })).min(1).max(24),
  maxRounds: positive.max(3),
  selectedRound: positive.max(3),
  stopReason,
  rounds: z.array(z.strictObject({
    totalPageCount: positive.max(24), pngSha256: digest, pages: z.array(atlasObservation).min(1).max(24),
  })).min(1).max(3),
  passed: z.boolean(),
}).refine((qa) => {
  const { mode, maxPages, totalPageCount: total, pages, coverage } = qa
  const limit = mode === 'smart' ? Math.min(3, maxPages) : maxPages
  const inspected = mode === 'all' ? total : Math.min(limit, total)
  if (pages.length !== inspected || coverage.inspectedPageCount !== inspected
    || coverage.ratio !== inspected / total || coverage.complete !== (inspected === total)) return false
  if (mode === 'all' && Buffer.byteLength(JSON.stringify(qa))
    + pages.reduce((bytes, page) => bytes + page.artifact.bytes, 0) > 128 * 1024) return false
  const selected = qa.rounds[qa.selectedRound - 1]
  if (!selected || selected.totalPageCount !== total || selected.pngSha256 !== pages[0]?.artifact.sha256
    || qa.passed !== (qa.stopReason === 'passed')) return false
  const baseline = qa.rounds[0]
  if (!baseline || qa.rounds.some(round => round.pages.length !== round.totalPageCount
    || new Set(round.pages.map(page => page.featureId)).size !== round.pages.length
    || round.pages.some((page, i) => page.pageIndex !== i))) return false
  return pages.every(({ pageIndex, featureId, pageNumber, artifact, metrics }, i) => {
    const expected = inspected === 1 ? 0 : Math.floor(i * (total - 1) / (inspected - 1))
    const file = expected === 0 ? 'atlas-preview.png' : `atlas-qa-${String(expected + 1).padStart(3, '0')}.png`
    const observation = selected.pages[expected]
    return pageIndex === expected && pageNumber === expected + 1 && artifact.file === file
      && observation?.pageIndex === pageIndex && observation.featureId === featureId
      && JSON.stringify(observation.metrics) === JSON.stringify(metrics)
  }) && validSelection(qa, qa.rounds.map(round => ({
    pages: round.pages.map(page => page.metrics),
    sameIdentity: round.totalPageCount === baseline.totalPageCount && round.pages.length === baseline.pages.length
      && round.pages.every((page, i) => {
        const original = baseline.pages[i]
        return page.pageIndex === original?.pageIndex && page.featureId === original.featureId
      }),
  })), true)
})

/** Bounded visual QA metadata retained in production manifests and workflow receipts. */
export const visualQaReadback = z.strictObject({
  maxRounds: positive.max(3),
  selectedRound: positive.max(3),
  selectedArtifact: manifestFile.extend({ file: z.enum(['layout.png', 'atlas-preview.png']) }),
  stopReason,
  rounds: z.array(z.strictObject({
    round: positive.max(3), pngSha256: digest,
    metrics: pngMetrics,
    adjustments: z.strictObject({ canvasPaddingMm: z.union([z.literal(1), z.literal(2)]).optional() }),
  })).min(1).max(3),
  atlas: atlasQaReadback.optional(),
}).refine((qa) => {
  const { atlas, rounds, selectedRound, selectedArtifact, maxRounds, stopReason } = qa
  if (rounds[selectedRound - 1]?.pngSha256 !== selectedArtifact.sha256
    || rounds.some((entry, i) => entry.round !== i + 1 || entry.adjustments.canvasPaddingMm !== (i || undefined))
    || (atlas && atlas.maxRounds !== maxRounds)) return false
  if (selectedArtifact.file === 'layout.png') {
    return validSelection(qa, rounds.map(round => ({ pages: [round.metrics], sameIdentity: true })))
  }
  return atlas !== undefined && atlas.selectedRound === selectedRound && atlas.stopReason === stopReason
    && atlas.rounds.length === rounds.length && atlas.pages[0]?.artifact.bytes === selectedArtifact.bytes
    && rounds.every(({ metrics, pngSha256 }, i) => {
      const attempt = atlas.rounds[i]
      return attempt?.pngSha256 === pngSha256 && JSON.stringify(attempt.pages[0]?.metrics) === JSON.stringify(metrics)
    })
})

const bundleEvidence = z.strictObject({
  preview: manifestFile.strict(),
  metrics: pngMetrics,
  files: z.array(manifestFile.strict()).min(1),
}).refine(({ preview, files }) => new Set(files.map(file => file.file)).size === files.length
  && files.some(file => isDeepStrictEqual(file, preview)))

const productionReadback = z.object({ manifest: z.object({
  assetSnapshotDigest: digest, layerCount: positive, selectedFeatureCount: count,
  frameCount: count, placedLabelCount: count, labeledLayerCount: count, styledLayerCount: count,
  files: z.array(manifestFile.strict()).min(1).refine(files =>
    new Set(files.map(row => row.file.toLowerCase())).size === files.length
    && files.every(row => !/[/\\\x00-\x1f]/u.test(row.file) && row.file !== '.' && row.file !== '..')),
  pages: z.array(atlasPage.extend({
    pageIndex: positive.max(24).optional(), featureId: featureId.optional(),
  })).max(24),
  visualQa: visualQaReadback.optional(),
  requiredFiles: z.array(text).min(1).optional(),
  atlasFormats: z.array(atlasFormat).max(6).optional(),
  semanticCritiqueSha256: digest.optional(),
  semanticQaSkippedReason: text.optional(),
  selectedBundle: z.enum(['baseline', 'candidate']).optional(),
  baselineEvidence: bundleEvidence.optional(),
  candidateEvidence: bundleEvidence.optional(),
}) })

type ProductionManifest = z.infer<typeof productionReadback>['manifest']

function matchesDelivery(manifest: ProductionManifest) {
  const { requiredFiles, atlasFormats, pages, frameCount, files, visualQa } = manifest
  if (!requiredFiles || !atlasFormats || !visualQa || (!!visualQa.atlas !== !!pages.length)
    || (!!pages.length !== !!atlasFormats.length) || new Set(atlasFormats).size !== atlasFormats.length) return false
  const required = new Set(requiredFiles)
  const byName = new Map(files.map(file => [file.file, file]))
  if (required.size !== requiredFiles.length || byName.size !== required.size
    || files.some(file => !required.has(file.file))) return false
  if (frameCount) {
    if (!required.delete('layout.png') || !required.delete('layout.qpt') || visualQa.selectedArtifact.file !== 'layout.png') return false
  } else if (!pages.length || visualQa.selectedArtifact.file !== 'atlas-preview.png') return false
  for (const { artifact } of visualQa.atlas?.pages ?? []) {
    if (!required.delete(artifact.file) || !isDeepStrictEqual(byName.get(artifact.file), artifact)) return false
  }
  for (const [i, page] of pages.entries()) {
    if (page.pageIndex !== i + 1 || page.files.length !== atlasFormats.length) return false
    for (const [j, { format, ...file }] of page.files.entries()) {
      const name = `page-${String(i + 1).padStart(3, '0')}.${atlasFormatExtensions[format]}`
      if (format !== atlasFormats[j] || file.file !== name || !required.delete(name)
        || !isDeepStrictEqual(byName.get(name), file)) return false
    }
  }
  return [...required].every(name => /^(?:[A-Za-z0-9_-]+\.qml|symbol-[0-9]+\.svg|style\.sld)$/u.test(name))
}

function visualQaMetrics(manifest: ProductionManifest): Metric[] | undefined {
  const { visualQa: qa, files, selectedBundle, baselineEvidence: baseline, candidateEvidence: candidate } = manifest
  if (!selectedBundle) {
    if (baseline || candidate || manifest.requiredFiles || manifest.atlasFormats
      || manifest.semanticCritiqueSha256 || manifest.semanticQaSkippedReason) return
    if (!qa) return []
    return files.some(file => isDeepStrictEqual(file, qa.selectedArtifact)) ? visualQaFacts(qa) : undefined
  }
  if (!qa || !baseline || !isDeepStrictEqual(baseline.preview, qa.selectedArtifact)
    || !isDeepStrictEqual(baseline.metrics, qa.rounds[qa.selectedRound - 1]?.metrics)) return
  const published = selectedBundle === 'candidate' ? candidate : baseline
  if (!published || !matchesDelivery(manifest) || !isDeepStrictEqual(published.files, files)) return
  if (manifest.frameCount && (published.metrics.placedLabelCount !== manifest.placedLabelCount
    || published.metrics.mapExtents.length !== manifest.frameCount)) return
  if (candidate) {
    const expected = new Set(files.map(file => file.file))
    if (qa.atlas || manifest.pages.length || manifest.semanticQaSkippedReason || !manifest.semanticCritiqueSha256
      || candidate.preview.file !== 'layout.png' || baseline.preview.file !== 'layout.png'
      || [baseline, candidate].some(bundle => bundle.files.length !== expected.size
        || bundle.files.some(file => !expected.has(file.file)))
      || (selectedBundle === 'candidate') !== preservesLayoutQuality(baseline.metrics, candidate.metrics)) return
  }
  return visualQaFacts(qa)
}

function integrityFacts(prefix: string, metrics: PngMetrics): QaMetric[] {
  return [
    [prefix + 'placedLabelCount', metrics.placedLabelCount, 'labels', 'Logical labels placed by the native engine'],
    [prefix + 'unplacedLabelCount', metrics.unplacedLabelCount, 'labels', 'Logical labels rejected by the native engine'],
    [prefix + 'labelRetentionRatio', metrics.labelRetentionRatio, '1', 'Fraction of native label candidates placed'],
    [prefix + 'legendPresent', metrics.legend.present, 'boolean', 'A legend was visible in the export'],
    [prefix + 'legendNonEmpty', metrics.legend.valid, 'boolean', 'Every declared legend was visible and contained entries'],
    [prefix + 'legendClipped', metrics.legend.clipped, 'boolean', 'A visible legend exceeded its layout bounds'],
    [prefix + 'scaleBarPresent', metrics.scaleBar.present, 'boolean', 'A scale bar was visible in the export'],
    [prefix + 'scaleBarValid', metrics.scaleBar.valid, 'boolean', 'Every declared scale bar was visible with a valid scale and positive width'],
    [prefix + 'scaleBarClipped', metrics.scaleBar.clipped, 'boolean', 'A visible scale bar exceeded its layout bounds'],
    [prefix + 'mapExtentValid', validMapExtents(metrics.mapExtents), 'boolean', 'Every map frame had a finite extent with positive area'],
    [prefix + 'mapExtentClipped', metrics.mapExtentClipped, 'boolean', 'A map frame or its Atlas extent exceeded its containing bounds'],
  ]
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
    ['visualQa.passed', stopReason === 'passed' && (atlas?.passed ?? true), 'boolean',
      'The selected print layout and every evaluated Atlas page met all applicable visual QA thresholds'],
    ...rounds.flatMap(({ round, metrics, adjustments }): QaMetric[] => {
      const prefix = `visualQa.round${round}.`
      return [
        [prefix + 'blankRatio', metrics.blankRatio, '1', 'Fraction of PNG pixels matching the page background'],
        [prefix + 'edgeClipRatio', metrics.edgeClipRatio, '1', 'Fraction of border pixels occupied by foreground'],
        [prefix + 'clippedEdgeCount', metrics.clippedEdges.length, 'edges', 'Number of canvas edges touched by foreground'],
        [prefix + 'contrastRatio', metrics.contrastRatio, '1', 'Mean foreground to page background luminance contrast'],
        [prefix + 'labelOverlapRate', metrics.labelOverlapRate, '1', 'Fraction of placed labels sharing a footprint intersection'],
        ...integrityFacts(prefix, metrics),
        [prefix + 'canvasPaddingMm', adjustments.canvasPaddingMm ?? 0, 'mm', 'Canvas padding added on each side of the original page'],
      ]
    }),
  ]
  if (!atlas) return facts
  const { mode, maxPages, totalPageCount, coverage, pages, passed } = atlas
  const evaluated = atlas.rounds[atlas.selectedRound - 1]?.pages ?? []
  return [...facts,
    ['visualQa.atlas.mode', mode, 'mode', 'Atlas sampling mode'],
    ['visualQa.atlas.maxPages', maxPages, 'pages', 'Configured page cap for sampled Atlas QA'],
    ['visualQa.atlas.totalPageCount', totalPageCount, 'pages', 'Total pages in the verified Atlas'],
    ['visualQa.atlas.evaluatedPageCount', evaluated.length, 'pages', 'Pages evaluated in the selected Atlas round'],
    ['visualQa.atlas.coverage.inspectedPageCount', coverage.inspectedPageCount, 'pages', 'Atlas pages with retained QA previews'],
    ['visualQa.atlas.coverage.ratio', coverage.ratio, '1', 'Fraction of Atlas pages with retained QA previews'],
    ['visualQa.atlas.coverage.complete', coverage.complete, 'boolean', 'Every Atlas page has a retained QA preview'],
    ['visualQa.atlas.pageIndices', pages.map(page => page.pageIndex).join(','), 'indices', 'Zero-based Atlas page indices with previews'],
    ['visualQa.atlas.pageNumbers', pages.map(page => page.pageNumber).join(','), 'pages', 'One-based Atlas page numbers with previews'],
    ['visualQa.atlas.featureIds', evaluated.map(page => page.featureId).join(','), 'ids', 'Coverage feature IDs in evaluated Atlas page order'],
    ['visualQa.atlas.worstLabelRetentionRatio', Math.min(1, ...evaluated.map(page => page.metrics.labelRetentionRatio)), '1',
      'Lowest label retention across all Atlas pages'],
    ['visualQa.atlas.passed', passed, 'boolean', 'All Atlas pages met the visual QA thresholds'],
    ...pages.flatMap(page => integrityFacts(`visualQa.atlas.page${page.pageNumber}.`, page.metrics)),
  ]
}

const dimensions = (row: z.infer<typeof pixels>, subject: string): Metric[] => [
  ['width', row.width, 'px', subject === 'PNG' ? 'Width of the decoded PNG' : 'Decoded labeling preview width'],
  ['height', row.height, 'px', subject === 'PNG' ? 'Height of the decoded PNG' : 'Decoded labeling preview height'],
]

function matchesManifest(value: unknown, output: z.infer<typeof artifact>, audited: boolean, readback?: Uint8Array) {
  if (!value || typeof value !== 'object' || !('manifest' in value) || output.sizeBytes > 128 * 1024) return false
  const matches = (bytes: Uint8Array) => bytes.byteLength === output.sizeBytes
    && createHash('sha256').update(bytes).digest('hex') === output.sha256
  // Only the Host's semantic QA publication has a reproducible JavaScript serialization.
  if (audited) {
    const published = Buffer.from(JSON.stringify(value.manifest))
    return matches(published) && (readback === undefined || published.equals(readback))
  }
  if (readback === undefined) return true
  if (!matches(readback)) return false
  try {
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(readback)
    const parsed: unknown = JSON.parse(raw)
    // JSON.parse drops duplicate keys. Compare field counts outside string literals as well as all values.
    const fields = (json: string) => json.replace(/"(?:[^"\\]|\\.)*"/gu, '').split(':').length
    return isDeepStrictEqual(parsed, value.manifest) && fields(raw) === fields(JSON.stringify(value.manifest))
  } catch (_invalidManifest) {
    return false
  }
}

function metrics(tool: string, value: unknown, output: z.infer<typeof artifact>, readback?: Uint8Array): Metric[] | undefined {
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
      const visualMetrics = visualQaMetrics(manifest)
      if (!visualMetrics) return
      if (!matchesManifest(value, output, manifest.selectedBundle !== undefined, readback)) return
      const atlas = manifest.visualQa?.atlas
      if (atlas && (atlas.totalPageCount !== manifest.pages.length
        || manifest.visualQa?.selectedArtifact.file !== (manifest.frameCount > 0 ? 'layout.png' : 'atlas-preview.png')
        || (atlas.mode === 'all' && output.sizeBytes + atlas.pages.reduce((bytes, page) => bytes + page.artifact.bytes, 0) > 128 * 1024)
        || !atlas.rounds[atlas.selectedRound - 1]?.pages.every(({ pageIndex, featureId }) => {
          const page = manifest.pages[pageIndex]
          return page?.pageIndex === pageIndex + 1 && page.featureId === featureId
        }) || !atlas.pages.every(({ artifact }) => manifest.files.some(file => file.file === artifact.file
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
 * @param readback - Published production.json bytes when checking the file against the receipt.
 * @returns Recomputed metadata, absent for unsupported or invalid results.
 */
export function cartographyFacts(raw: unknown, tool: string, readback?: Uint8Array) {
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
    facts = metrics(tool, raw, checked.data.output, readback)
  }
  if (facts === undefined) return
  const verifiedFacts = facts.map(([name, value, unit, definition, hash = sha256, sourceField = name]) => ({
    name, value, unit, definition, formulaVersion: '1', sourceField, readbackHash: hash,
  }))
  const deliveryCard = verifiedFacts.map(fact => `${fact.name}=${fact.value} ${fact.unit} (${fact.definition})`).join('\n')
  return { verifiedFacts, deliveryCard }
}

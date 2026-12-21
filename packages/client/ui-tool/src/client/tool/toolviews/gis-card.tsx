/** GIS chat cards registered by wire tool name. */
import { useId, useMemo } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { resolveWorkspacePath } from '@deepseek-ai/dsh-util-workspace-path'
import type { ToolCallViewProps } from '../../contract/slots.ts'
import { detailJson, detailRecord } from '../models/detail-model-shared.ts'
import { capabilityReadback, gisReceiptSummary, visualQaReadback } from '../models/gis-receipt.ts'
import { toolRowModel } from '../models/tool-call-model.ts'
import { en, GIS_NS, zh } from '../../locales.ts'
import css from './gis-card.module.css'

const toolsByFamily = {
  data: ['workspace.discover', 'workspace.initializeDirectory', 'workspace.reference', 'workspace.resolve',
    'gis_metadata_index.query', 'gis_io_convert.batch', 'gis_format_decode', 'dataset.schema_validate', 'raster.registration.evaluate'],
  vector: ['vector.buffer', 'vector.geometry.measure', 'vector.geometry.repair', 'vector.geometry.simplify',
    'vector.overlay.difference', 'vector.overlay.erase', 'vector.overlay.intersection', 'vector.overlay.union', 'spatial.relate'],
  terrain: ['terrain.derive', 'terrain.surface_model', 'terrain.visibility',
    'hydro.terrainflow', 'hydro.watershed', 'hydro.flood_scenario'],
  qgis: ['gis_ext_qgis_processing.run', 'gis.qgis.handover', 'gis.qgis.inspect', 'gis.qgis.sync'],
  map: ['map.produce', 'map.produce_cartography', 'map.export_layout', 'map.layout.render', 'map.labeling.render',
    'map.atlas.export', 'map.compliance_check', 'map.statistics.classify', 'map.statistics.area_legend', 'map.statistics.chart',
    'map.assets.resolve_symbols', 'map.styling.export', 'map.styling.inspect'],
  workflow: ['gis.workflow.approve', 'gis.workflow.control', 'gis.workflow.create', 'gis.workflow.import_v1',
    'gis.workflow.propose_revision', 'gis.workflow.run', 'gis.workflow.run_node', 'gis.workflow.status', 'gis.workflow.validate'],
  delivery: ['gis.delivery.export'],
  geoai: ['geoai.run_python', 'geoai.plan_hardware', 'geoai.scaffold_tabular', 'geoai.scaffold_vision'],
  capability: ['gis_discover_capabilities', 'gis_set_active_tools'],
} as const

type Family = keyof typeof toolsByFamily
type Translate = TranslateNS<typeof GIS_NS>

const familyByTool = new Map<string, Family>()
for (const family of Object.keys(toolsByFamily) as Family[]) {
  for (const tool of toolsByFamily[family]) familyByTool.set(tool, family)
}

function CapabilityGuidance({ result, t }: { result: Record<string, unknown>; t: Translate }) {
  const { admitted, active, candidates, gaps } = capabilityReadback(result)
  return (
    <>
      <dl className={css.facts}>
        {admitted && <div><dt>{t('cap.current')}</dt><dd>{admitted.join(', ') || t('cap.empty')}</dd></div>}
        {active && <div><dt>{t('cap.selected')}</dt><dd>{active.join(', ') || t('cap.empty')}</dd></div>}
        {candidates.length > 0 && <div><dt>{t('cap.candidates')}</dt><dd>{candidates.join(', ')}</dd></div>}
      </dl>
      {gaps.length > 0 && (
        <div>
          <strong>{t('cap.gaps')}</strong>
          <dl className={css.facts}>
            {gaps.map(({ capability, label }) => (
              <div key={capability}><dt><code>{capability}</code></dt><dd>{t(label)}</dd></div>
            ))}
          </dl>
        </div>
      )}
      <p>{t('cap.tools')}</p>
      <p>{t('cap.presets')}</p>
      <p>{t('cap.launcher')}</p>
      <p>{t('cap.dev')}</p>
    </>
  )
}

type VisualQa = NonNullable<ReturnType<typeof visualQaReadback>>

const percent = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 3 })
const decimal = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 })

function VisualQaMetrics({ qa, t, openFile, cwd }: Pick<ToolCallViewProps, 'cwd' | 'openFile'> & { qa: VisualQa; t: Translate }) {
  const { pngPath, lastAttemptedRound, selectedRound } = qa
  return (
    <div className={css.qa}>
      <strong>{t('qa.title')}</strong>
      <dl className={css.facts}>
        <div><dt>{t('qa.lastRound')}</dt><dd>{lastAttemptedRound}</dd></div>
        <div><dt>{t('qa.selectedRound')}</dt><dd>{selectedRound}</dd></div>
        <div><dt>{t('qa.stop')}</dt><dd>{t(`qa.${qa.stopReason}`)}</dd></div>
      </dl>
      <div className={css.table} tabIndex={0} role="region" aria-label={t('qa.title')}>
        <table aria-label={t('qa.title')}>
          <thead>
            <tr>
              <th scope="col">{t('qa.round')}</th>
              <th scope="col">{t('qa.blankRatio')}</th>
              <th scope="col">{t('qa.contrastRatio')}</th>
              <th scope="col">{t('qa.edgeClipRatio')}</th>
              <th scope="col">{t('qa.clippedEdges')}</th>
              <th scope="col">{t('qa.labelOverlapRate')}</th>
            </tr>
          </thead>
          <tbody>
            {qa.rounds.map(round => (
              <tr key={round.round}>
                <th scope="row">
                  {round.round}{round.round === selectedRound && <span className={css.selection}>{t('qa.selected')}</span>}
                </th>
                <td>{percent.format(round.blankRatio)}</td>
                <td>{decimal.format(round.contrastRatio)}</td>
                <td>{percent.format(round.edgeClipRatio)}</td>
                <td>{round.clippedEdges.map(edge => t(`qa.${edge}`)).join(' / ') || t('qa.noEdges')}</td>
                <td>{percent.format(round.labelOverlapRate)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <dl className={css.facts}>
        <div>
          <dt>{t('qa.png')}</dt>
          <dd>{pngPath === undefined
            ? <code>{qa.file}</code>
            : <Button size="sm" className={css.path} onClick={() => { openFile(resolveWorkspacePath(cwd, pngPath)) }}>
              {t('qa.openPng', { path: pngPath })}
            </Button>}
          </dd>
        </div>
      </dl>
    </div>
  )
}

type GisToolViewProps = ToolCallViewProps & PropsLocale<typeof GIS_NS>

/**
 * Keep GIS status and readback visible while deferring raw presentation to a disclosure.
 * @param props - Recorded call, session file opener, and locale from the keyed slot.
 * @returns The GIS card for the registered tool name.
 */
export function GisToolCard({ block, toolName, useDisclosure, openFile, cwd, t }: GisToolViewProps) {
  const rawId = useId()
  const { expanded, toggle } = useDisclosure()
  const row = useMemo(() => toolRowModel(toolName, block), [toolName, block])
  const result = useMemo(() => {
    const parsed = row.state === 'ok' && row.output !== null ? detailJson(row.output) : undefined
    return detailRecord(parsed) ? parsed : {}
  }, [row.state, row.output])
  const summary = useMemo(() => gisReceiptSummary(result), [result])
  const qa = useMemo(() => toolName === 'map.produce_cartography' && result.success !== false
    ? visualQaReadback(result) : undefined, [toolName, result])
  const family = familyByTool.get(toolName)
  if (family === undefined) return null

  const state = summary.status ?? `status.${row.state}`
  return (
    <section className={css.card} aria-label={t(`title.${family}`)} data-gis-tool={toolName}>
      <div className={css.heading}>
        <strong>{t(`title.${family}`)}</strong>
        <span className={css.status} data-state={state}>{t(state)}</span>
        <code>{toolName}</code>
      </div>
      {family === 'capability' ? <CapabilityGuidance result={result} t={t} /> : (
        <>
          {(summary.facts.length > 0 || summary.paths.length > 0) && (
            <dl className={css.facts}>
              {summary.facts.map(({ label, value }) => (
                <div key={label}><dt>{t(label)}</dt><dd>{value}</dd></div>
              ))}
              {summary.paths.length > 0 && (
                <div><dt>{t('field.output')}</dt><dd>{summary.paths.map(path => <code key={path}>{path}</code>)}</dd></div>
              )}
            </dl>
          )}
          {qa && <VisualQaMetrics qa={qa} t={t} openFile={openFile} cwd={cwd} />}
          {row.state !== 'preparing' && row.state !== 'running' && (
            <p>{t(state === 'status.error' || state === 'status.failed' || state === 'status.stopped'
              ? 'next.error' : `next.${family}`)}</p>
          )}
        </>
      )}
      {(row.bodyRaw !== null || row.output !== null) && (
        <>
          <Button size="sm" className={css.toggle} aria-expanded={expanded} aria-controls={rawId} onClick={toggle}>
            {t('raw.toggle')}
          </Button>
          <div id={rawId} hidden={!expanded}>
            {expanded && row.bodyRaw !== null && <><strong>{t('raw.input')}</strong><pre>{row.bodyRaw}</pre></>}
            {expanded && row.output !== null && <><strong>{t('raw.output')}</strong><pre>{row.output}</pre></>}
          </div>
        </>
      )}
    </section>
  )
}

/** Register GIS tools independently of chat event projection and Launcher services. */
export const gisToolview = {
  name: 'gis-toolview',
  inject: ['slots', 'locale'],
  apply(ctx: Context): void {
    ctx.effect(() => ctx.locale.register(GIS_NS, { zh, en }))
    ctx.slots.inject('tool.call.toolview', function* () {
      for (const key of familyByTool.keys()) {
        yield ctx.slots.register({ name: 'tool.call.toolview', key, locale: GIS_NS }, GisToolCard)
      }
    })
  },
}

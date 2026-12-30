/** GIS chat cards registered by wire tool name. */
import { useId, useMemo, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { isAbsoluteWorkspacePath, resolveWorkspacePath } from '@deepseek-ai/dsh-util-workspace-path'
import type { ToolCallViewProps } from '../../contract/slots.ts'
import { detailJson, detailRecord } from '../models/detail-model-shared.ts'
import { capabilityReadback, gisExecutionReadback, gisReceiptSummary, visualQaReadback } from '../models/gis-receipt.ts'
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

type SessionId = ToolCallViewProps['sessionId']
type Navigation = {
  openWorkflow: (workflowRunId: string) => boolean
  inspectPack: (packId: string) => boolean
}

type Sidebar = {
  openTabIn(id: SessionId, kind: 'workflow-canvas', options: { params: { workflowRunId: string } }): void
  openTabIn(id: SessionId, kind: 'gis-content-center', options: { params: { packId: string } }): void
}

function previewPath(path: string): boolean {
  if (isAbsoluteWorkspacePath(path) || /[\\:?#%\p{Cc}\p{Cf}]/u.test(path)
    || path.split('/').some(part => !part || part.startsWith('.') || part.endsWith('.') || part.trim() !== part)) return false
  return /\.(?:qgz|gpkg|geojson|fgb|png|jpe?g|tiff?|svg|pdf)$/iu.test(path)
    || /^runs\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}\/viewer\.html$/u.test(path)
}

function workflowTarget(result: Record<string, unknown>) {
  const readback = detailRecord(result.readback) ? result.readback : result
  const runId = detailRecord(readback.run) ? readback.run.runId : readback.runId
  return typeof runId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(runId)
    ? runId : undefined
}

function CardAction({ label, perform, t, disabled }: {
  label: string
  perform: () => boolean | Promise<boolean>
  t: Translate
  disabled?: boolean
}) {
  const [failed, setFailed] = useState(false)
  const activate = async () => {
    try {
      setFailed(!(await perform()))
    } catch (_navigationError) {
      setFailed(true)
    }
  }
  return <>
    <Button size="sm" className={css.chip} disabled={disabled} onClick={() => void activate()}>{label}</Button>
    {failed && <span role="alert">{t('action.failed')}</span>}
  </>
}

function DraftAction({ useInput, inputActions, label, text, t }: Pick<ToolCallViewProps, 'useInput' | 'inputActions'> & {
  label: string
  text: string
  t: Translate
}) {
  const revision = useInput(input => input.phase === 'plain' && input.draft === '' && input.attachmentIds.length === 0
    ? input.draftRev : undefined)
  const insert = () => {
    const span = inputActions.captureInsertion()
    return revision !== undefined && span.draftRev === revision && span.start === 0 && span.end === 0
      && inputActions.insertText(text, span)
  }
  return <CardAction label={label} perform={insert} disabled={revision === undefined} t={t} />
}

function PreviewAction({ path, openFile, cwd, t, qa }: Pick<ToolCallViewProps, 'openFile' | 'cwd'> & {
  path: string
  t: Translate
  qa?: boolean
}) {
  if (!previewPath(path)) return <code>{path}</code>
  const label = t(qa ? 'qa.openPng' : 'action.preview', { path })
  const open: (file: string) => void | Promise<void> = openFile
  return <CardAction label={label} t={t} perform={async () => {
    await open(resolveWorkspacePath(cwd, path))
    return true
  }} />
}

function CapabilityGuidance({ result, t, inspectPack, useInput, inputActions }: Pick<GisToolViewProps,
  'inspectPack' | 'useInput' | 'inputActions' | 't'> & { result: Record<string, unknown> }) {
  const { admitted, active, candidates, gaps } = capabilityReadback(result)
  return (
    <>
      <dl className={css.facts}>
        {admitted && <div><dt>{t('cap.current')}</dt><dd>{admitted.join(', ') || t('cap.empty')}</dd></div>}
        {active && <div><dt>{t('cap.selected')}</dt><dd>{active.join(', ') || t('cap.empty')}</dd></div>}
        {candidates.length > 0 && <div><dt>{t('cap.candidates')}</dt><dd>{candidates.join(', ')}</dd></div>}
      </dl>
      {gaps.length > 0 && (
        <div className={css.guidance}>
          <strong>{t('cap.gaps')}</strong>
          <ul className={css.gaps} role="list">
            {gaps.map(({ capability, label, nextAction, recommendedPacks, recommendedPresets, blocker }) => (
              <li key={capability}>
                <strong><code>{capability}</code></strong>
                <p>{t(label)}</p>
                {nextAction && nextAction !== 'cap.use' && <p>{t(nextAction)}</p>}
                {blocker && <p className={css.blocker}>{t('field.blocker')}{' · '}{blocker}</p>}
                {recommendedPresets.length > 0 && <p>{t('cap.recommendedPresets', { presets: recommendedPresets.join(', ') })}</p>}
                <div className={css.actions}>
                  {recommendedPacks.map(packId => (
                    <CardAction key={packId} label={t('action.pack', { packId })} perform={() => inspectPack(packId)} t={t} />
                  ))}
                  {nextAction && nextAction !== 'cap.use' && nextAction !== 'cap.policy' &&
                    <DraftAction useInput={useInput} inputActions={inputActions} label={t('action.capabilityDraft', { capability })} t={t}
                      text={[t('cap.draft', { capability }), t(nextAction), ...recommendedPacks, ...recommendedPresets].join('\n')} />}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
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
            : <PreviewAction path={pngPath} t={t} openFile={openFile} cwd={cwd} qa />}
          </dd>
        </div>
      </dl>
    </div>
  )
}

type GisToolViewProps = ToolCallViewProps & PropsLocale<typeof GIS_NS> & InjectFace<Navigation>

/**
 * Keep GIS status and readback visible while deferring raw presentation to a disclosure.
 * @param props - Recorded call, session file opener, and locale from the keyed slot.
 * @returns The GIS card for the registered tool name.
 */
export function GisToolCard({ block, toolName, useDisclosure, openFile, cwd, t, sessionId,
  openWorkflow, inspectPack, useInput, inputActions }: GisToolViewProps) {
  const rawId = useId()
  const { expanded, toggle } = useDisclosure()
  const row = useMemo(() => toolRowModel(toolName, block), [toolName, block])
  const result = useMemo(() => {
    const parsed = row.state === 'ok' && row.output !== null ? detailJson(row.output) : undefined
    return detailRecord(parsed) && (parsed.sessionId === undefined || parsed.sessionId === sessionId) ? parsed : {}
  }, [row.state, row.output, sessionId])
  const summary = useMemo(() => gisReceiptSummary(result), [result])
  const execution = useMemo(() => gisExecutionReadback(result), [result])
  const failed = summary.status === 'status.error'
  const qa = useMemo(() => toolName === 'map.produce_cartography' && !failed
    ? visualQaReadback(result) : undefined, [toolName, result, failed])
  const family = familyByTool.get(toolName)
  if (family === undefined) return null

  const runId = family === 'workflow' ? workflowTarget(result) : undefined
  const paths = failed ? [] : summary.paths.filter(previewPath)
  if (qa?.pngPath && previewPath(qa.pngPath) && !paths.includes(qa.pngPath)) paths.push(qa.pngPath)
  const state = summary.status ?? `status.${row.state}`
  return (
    <section className={css.card} aria-label={t(`title.${family}`)} data-gis-tool={toolName}>
      <div className={css.heading}>
        <strong>{t(`title.${family}`)}</strong>
        <span className={css.status} data-state={state}>{t(state)}</span>
        <code>{toolName}</code>
      </div>
      {family === 'capability' ? <CapabilityGuidance result={result} t={t} inspectPack={inspectPack}
        useInput={useInput} inputActions={inputActions} /> : (
        <>
          {(summary.facts.length > 0 || summary.paths.length > 0
            || execution.stage || execution.elapsedMs !== undefined || execution.blocker) && (
            <dl className={css.facts}>
              {execution.stage && <div><dt>{t('field.stage')}</dt><dd>{execution.stage}</dd></div>}
              {execution.elapsedMs !== undefined && (
                <div><dt>{t('field.elapsed')}</dt><dd>{t('field.milliseconds', { value: execution.elapsedMs })}</dd></div>
              )}
              {summary.facts.map(({ label, value }) => (
                <div key={label}><dt>{t(label)}</dt><dd>{value}</dd></div>
              ))}
              {execution.blocker && <div className={css.blocker}><dt>{t('field.blocker')}</dt><dd>{execution.blocker}</dd></div>}
              {summary.paths.length > 0 && (
                <div><dt>{t('field.output')}</dt><dd className={css.actions}>{summary.paths.map(path =>
                  failed ? <code key={path}>{path}</code>
                    : <PreviewAction key={path} path={path} t={t} openFile={openFile} cwd={cwd} />)}</dd></div>
              )}
            </dl>
          )}
          {family === 'workflow' && execution.fanOut.map(({ nodeId, facts }) => (
            <div key={nodeId ?? 'run'} className={css.guidance}>
              <strong>{nodeId ? t('fanOut.node', { nodeId }) : t('fanOut.title')}</strong>
              <dl className={css.facts}>
                {facts.map(({ label, value }) => <div key={label}><dt>{t(label)}</dt><dd>{value}</dd></div>)}
              </dl>
            </div>
          ))}
          {runId && <div className={css.actions}>
            <CardAction label={t('action.workflow')} perform={() => openWorkflow(runId)} t={t} />
          </div>}
          {qa && <VisualQaMetrics qa={qa} t={t} openFile={openFile} cwd={cwd} />}
          {row.state !== 'preparing' && row.state !== 'running' && (
            state === 'status.error' || state === 'status.failed' || state === 'status.stopped'
              ? <p>{t('next.error')}</p>
              : <>
                <p>{t(`next.${family}`)}</p>
                {(paths.length > 0 || runId) && <div className={css.actions}>
                  <DraftAction useInput={useInput} inputActions={inputActions} t={t} label={t('action.draft')}
                    text={[t(`next.${family}`), toolName, ...paths, runId].filter(Boolean).join('\n')} />
                </div>}
              </>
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
    const sidebar = () => ctx.get('sidebarRight') as Sidebar | undefined
    const inject = (sessionId: SessionId): Navigation => ({
      openWorkflow: (workflowRunId) => {
        const target = sidebar()
        if (!target) return false
        target.openTabIn(sessionId, 'workflow-canvas', { params: { workflowRunId } })
        return true
      },
      inspectPack: (packId) => {
        const target = sidebar()
        if (!target) return false
        target.openTabIn(sessionId, 'gis-content-center', { params: { packId } })
        return true
      },
    })
    ctx.slots.inject('tool.call.toolview', function* () {
      for (const key of familyByTool.keys()) {
        yield ctx.slots.register({ name: 'tool.call.toolview', key, locale: GIS_NS, inject }, GisToolCard)
      }
    })
  },
}

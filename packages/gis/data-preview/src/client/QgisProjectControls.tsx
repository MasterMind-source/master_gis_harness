/** Project selection, save status and crash draft actions in the Studio sidebar. */
import type { QgisExtent } from '../qgis-interaction.ts'
import type { QgisProject, QgisProjectRequest, QgisProjectResult } from '../qgis-project.ts'
import type { GisKey } from './locales.ts'
import css from './GisPreview.module.css'

/** Send a project request within the current sidebar lifetime. */
export type RequestQgisProject = (request: QgisProjectRequest, signal: AbortSignal) => Promise<QgisProjectResult>

/** Run one serialized project or layout mutation from the sidebar. */
export type ChangeQgisProject = (request: QgisProjectRequest) => Promise<QgisProjectResult | undefined>

type ProjectList = Extract<QgisProjectResult, { ok: true; kind: 'projects' }>

interface ProjectControlsProps {
  project: QgisProject | null | undefined
  projects: ProjectList | null | undefined
  listNotice: GisKey | null
  preferredPath: string
  disabled: boolean
  change: ChangeQgisProject
  reload: () => void
  t: (key: GisKey) => string
}

/** @param project - Project metadata held by the current sidebar.
 * @returns The exact lease and revision needed to target the open project.
 */
export function projectGuard({ projectId, leaseGeneration, projectRevision }: QgisProject) {
  return { projectId, leaseGeneration, projectRevision }
}

/** @param props - Studio project, selectable workspace projects and action callback.
 * @returns A compact project selector and any saved draft prompt.
 */
export function QgisProjectControls({ project, projects, listNotice, preferredPath, disabled, change, reload, t }: ProjectControlsProps) {
  const draft = project?.draftRecovery
  const guard = project ? projectGuard(project) : undefined
  const stale = draft?.available && (draft.stale || draft.projectDigest !== project?.sha256)
  const options = projects?.projects ?? []
  const openPreferred = !project && options.includes(preferredPath)
  return <>
    {(project || projects) && <div className={css.card}>
      {project && <div className={css.controlRow}>
        <strong className={css.qgisTableTitle}>{project.title || project.path}</strong>
        <span className={css.badge}>{t('qgisRevision')} {project.projectRevision}</span>
        <span className={`${css.badge} ${project.dirty ? css.badgeUnknown : css.badgeVerified}`}>
          {t(project.dirty ? 'qgisUnsaved' : 'qgisSaved')}
        </span>
        {guard && <button type="button" className={css.btn} disabled={disabled || !project.dirty}
          onClick={() => { void change({ action: 'save', guard }) }}>{t('qgisSave')}</button>}
      </div>}
      {projects && <div className={css.controlRow}>
        <label className={css.fieldLabel}>{t('qgisProject')}
          <select className={css.select} value={project?.path ?? ''} disabled={disabled || !options.length}
            onChange={(event) => {
              const projectPath = event.currentTarget.value
              if (projectPath) void change(guard ? { action: 'switch', projectPath, guard } : { action: 'open', projectPath })
            }}>
            {!project && <option value="">{t('qgisChooseProject')}</option>}
            {project && !options.includes(project.path) && <option value={project.path}>{project.path}</option>}
            {options.map(path => <option key={path} value={path}>{path}</option>)}
          </select>
        </label>
        {openPreferred && <button type="button" className={css.btn} disabled={disabled}
          onClick={() => { void change({ action: 'open', projectPath: preferredPath }) }}>{t('qgisOpenFileProject')}</button>}
      </div>}
      {projects?.truncated && <span className={css.muted}>{t('qgisProjectListLimited')}</span>}
      {project === null && !listNotice && <span className={css.muted} role="status">
        {t(projects && !options.length ? 'qgisNoProjects' : 'qgisNoActiveProject')}
      </span>}
      {projects?.code === 'QGIS_VIEWER_UNAVAILABLE' && <span className={css.muted} role="status">{t('qgisModeAFallback')}</span>}
    </div>}
    {projects === null && project !== undefined && <div className={css.controlRow}>
      <span className={css.muted}>{t(listNotice ?? 'qgisProjectListFailed')}</span>
      <button type="button" className={css.btn} disabled={disabled} onClick={reload}>{t('retry')}</button>
    </div>}
    {guard && draft?.available && <section className={css.notice} aria-label={t('qgisDraftTitle')}>
      <div role="status">
        <strong className={css.qgisTableTitle}>{t('qgisDraftTitle')}</strong>
        <div>{t(stale ? 'qgisDraftStale' : 'qgisDraftAvailable')}</div>
        <div className={css.controlRow}>
          <span>{t('qgisRevision')} {draft.revision}</span>
          <span>{t('qgisDraftOperations')} {draft.operationCount}</span>
          <span>{t('qgisDraftUpdated')} <time dateTime={draft.updatedAt}>
            {new Date(draft.updatedAt).toLocaleString(t('qgisDateLocale'))}
          </time></span>
        </div>
      </div>
      <div className={css.controlRow}>
        {!stale && <button type="button" className={css.btn} disabled={disabled} onClick={() => {
          const { projectDigest, revision, lease } = draft
          void change({ action: 'recover_draft', guard, draft: { projectDigest, revision, lease } })
        }}>{t('qgisRecoverDraft')}</button>}
        <button type="button" className={css.btn} disabled={disabled} onClick={() => {
          const { projectDigest, revision, lease } = draft
          void change({ action: 'discard_draft', guard, draft: { projectDigest, revision, lease } })
        }}>{t('qgisDiscardDraft')}</button>
      </div>
    </section>}
  </>
}

const extentKeys = ['qgisWest', 'qgisSouth', 'qgisEast', 'qgisNorth'] as const

/** @param values - HTML number inputs in the order west, south, east and north.
 * @returns An ordered extent or null for an incomplete or inverted rectangle.
 */
export function readQgisExtent(values: FormData): QgisExtent | null {
  const coordinates = extentKeys.map((key) => {
    const value = values.get(key)
    return typeof value === 'string' && value.trim() ? Number(value) : NaN
  })
  if (coordinates.length !== 4 || !coordinates.every(value => Number.isFinite(value) && Math.abs(value) <= 1e12)) return null
  const [west, south, east, north] = coordinates as QgisExtent
  return west < east && south < north ? [west, south, east, north] : null
}

/** @param props - Extent inputs and their initial values in project coordinates.
 * @returns Four separately labeled coordinate inputs.
 */
export function QgisExtentFields({ extent, t }: { extent?: QgisExtent; t: (key: GisKey) => string }) {
  return <div className={css.qgisFields}>
    {extentKeys.map((key, index) => <label key={key} className={css.fieldLabel}>{t(key)}
      <input type="number" step="any" min={-1e12} max={1e12} required name={key} defaultValue={extent?.[index]}
        className={css.input} />
    </label>)}
  </div>
}

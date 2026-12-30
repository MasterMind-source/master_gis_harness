/** GIS inventory, controlled actions, and a shortcut in the Session header. */
import { useEffect, useId, useRef, useState, type Ref } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ResourceSnapshot } from '@deepseek-ai/dsh-client-resources/client'
import type { InputActions, InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'
import { Button, IconArchiveOutlineRegular, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SidebarRightTabActions, SidebarRightTabNavigation } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { SnapshotSelectorHook, TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import { packCopyEn } from '../catalog.generated.ts'
import type {
  AssetRow, ContentId, ContentItem, DoctorCapability, DoctorTier, ExtensionRow, GisContentInventory, PackContent, SkillRescanResult,
} from '../types.ts'
import { assetsTabKind, extensionActions, extensionDraft, extensionTool, type ContentActions } from './actions.ts'
import { diagnosticCodes, inventoryAddress, tabKind } from './inventory.ts'
import { namespace } from './locales.ts'
import css from './Pane.module.css'

const domains = ['packs', 'assets', 'skills', 'extensions', 'connectors', 'grants'] as const
const states = ['installed', 'ready', 'enabled', 'mounted', 'revoked'] as const
const accessAction = 'gisContentCenter/listContent'
const digest = /^[a-f0-9]{64}$/u
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u

type Translate = TranslateNS<typeof namespace>
type Domain = ContentItem['domain']
type ActionEndpoint = typeof accessAction | 'gisContentCenter/setActiveTools' | 'gisContentCenter/rescanSkills'
  | 'gisContentCenter/setConnectorState' | 'gisAssetRegistry/inspectPack'

interface InventoryProps {
  sessionId: SessionId
  t: Translate
  useAccess: (action: typeof accessAction) => boolean
  useResource: (address: string) => ResourceSnapshot<GisContentInventory>
}

/** Scoped inventory, permissions, navigation and composer actions for the sidebar. */
export interface PaneProps extends Omit<InventoryProps, 'useAccess'> {
  useAccess: (action: ActionEndpoint) => boolean
  refresh: () => Promise<void>
  actions: ContentActions
  useTabInfo: () => { tab: {
    actions: Pick<SidebarRightTabActions, 'openTab'>
    navigation: Pick<SidebarRightTabNavigation, 'params' | 'revision'>
  } }
  useInput: SnapshotSelectorHook<InputState>
  inputActions: Pick<InputActions, 'captureInsertion' | 'insertText'>
}

/** Props for the Session header shortcut. */
export interface StatusPillProps extends InventoryProps {
  openTab: (kind: typeof tabKind) => void
}

function itemTitle(item: ContentItem, t: Translate): string {
  if (item.domain === 'packs' && item.id === 'gis-qgis-studio') return t('qgisStudio')
  if (item.domain === 'grants') return t(item.kind)
  // Catalog labels are compiled display copy. Other owners supply inventory identifiers.
  if ((item.domain === 'packs' && item.source === 'built-in') || identifier.test(item.label)) return item.label
  return t('unnamed')
}

function ContentMetadata({ item, t, showTitle = true }: { item: ContentItem; t: Translate; showTitle?: boolean }) {
  const issue = item.degradedReason
  const timing = item.effectTiming
  return (
    <>
      {showTitle && <div className={css.rowHeading}>
        <h4>{itemTitle(item, t)}</h4>
        {item.domain === 'connectors' && item.kind === 'qgis-desktop-mcp' &&
          <small className={css.muted}>{t('qgisConnector')} <code>{item.kind}</code></small>}
      </div>}
      <dl className={css.metadata}>
        <div><dt>{t('source')}</dt><dd><span className={css.badge}>{t(`source.${item.source}`)}</span></dd></div>
        <div><dt>{t('trustDomain')}</dt><dd><span className={css.badge}>
          {item.trustDomain === null ? t('none') : t(`trust.${item.trustDomain}`)}
        </span></dd></div>
        <div><dt>{t('health')}</dt><dd>
          <span className={css.badge} data-health={item.health}>{t(`health.${item.health}`)}</span>
        </dd></div>
        {(issue !== null || item.health === 'degraded' || item.health === 'blocked') && <div><dt>{t('degradedReason')}</dt><dd>
          {issue !== null && diagnosticCodes.has(issue) ? <code>{issue}</code> : t('notReported')}
        </dd></div>}
        <div><dt>{t('lifecycle')}</dt><dd className={css.badges}>
          {states.map((state) => {
            const unknown = item.domain === 'packs' && (
              (state === 'ready' && item.health === 'unknown') ||
              (state === 'mounted' && item.mountUnknown) ||
              (state === 'installed' && (item.kind === 'pack' || item.kind === 'preset') && !item.states.installed)
            )
            const observed = unknown ? undefined : item.states[state]
            return <span key={state} className={css.badge} data-affirmed={observed}>
              {t(`state.${state}`)} · {t(observed === undefined ? 'health.unknown' : observed ? 'yes' : 'no')}
            </span>
          })}
        </dd></div>
        <div><dt>{t('effectTiming')}</dt><dd>
          <span className={css.badge} data-timing={timing}>{t(`timing.${timing}`)}</span>
        </dd></div>
        {item.domain === 'skills' && <>
          <div><dt>{t('skillStatus')}</dt><dd>{t(`skill.${item.status}`)}</dd></div>
          {item.whitelist && <>
            <div><dt>{t('modelSkillPolicy')}</dt><dd>{t(`policy.${item.whitelist.model}`)}</dd></div>
            <div><dt>{t('userSkillPolicy')}</dt><dd>{t(`policy.${item.whitelist.user}`)}</dd></div>
          </>}
        </>}
        {item.domain === 'connectors' && <div><dt>{t('connectorStatus')}</dt><dd>{t(`connector.${item.status}`)}</dd></div>}
      </dl>
    </>
  )
}

function DoctorCapabilities({ capabilities, t, selected }: {
  capabilities: GisContentInventory['doctor']['capabilities']
  t: Translate
  selected?: readonly DoctorCapability[]
}) {
  const tiers = (Object.entries(capabilities) as [DoctorCapability, DoctorTier][])
    .filter(([id]) => selected === undefined || selected.includes(id))
  if (!tiers.length) return null
  return <dl className={css.metadata} aria-label={t('doctorCapabilities')}>
    {tiers.map(([id, { status, reasonCode }]) => <div key={id}>
      <dt>{t(`doctorTier.${id}`)}</dt>
      <dd><span className={css.badge} data-health={status}>
        {status === 'not-applicable' ? t(reasonCode === 'OCI_NOT_PROBED' ? 'optionalNative' : 'packNotSelected')
          : status === 'degraded' && reasonCode === 'QGIS_VIEWER_UNAVAILABLE' ? t('optionalViewerUnavailable')
            : t(`health.${status}`)}
      </span>
      {(status === 'blocked' || status === 'degraded') && diagnosticCodes.has(reasonCode) && <> <code>{reasonCode}</code></>}
      </dd>
    </div>)}
  </dl>
}

type Feedback = { text: string; code?: string; error?: boolean }

function ActionNotice({ feedback }: { feedback: Feedback }) {
  return <p role={feedback.error ? 'alert' : 'status'} className={css.notice}>
    <span>{feedback.text}{feedback.code && <> <code>{feedback.code}</code></>}</span>
  </p>
}

function AssetInspection({ row, inspectPack, t }: {
  row: AssetRow
  inspectPack: ContentActions['inspectPack']
  t: Translate
}) {
  const [detail, setDetail] = useState<'pending' | Awaited<ReturnType<typeof inspectPack>>>()
  const panelId = useId()
  const inspect = async () => {
    setDetail('pending')
    setDetail(await inspectPack(row))
  }
  return <>
    <div className={css.actions}>
      <Button variant="outline" size="sm" disabled={detail === 'pending'} aria-expanded={detail !== undefined}
        aria-controls={detail === undefined ? undefined : panelId}
        onClick={() => { if (detail === undefined) void inspect(); else setDetail(undefined) }}>
        {t(detail === undefined ? 'inspectPack' : 'closeInspection')}
      </Button>
    </div>
    {detail !== undefined && <section id={panelId} className={css.detail} aria-label={t('assetDetails')}>
      {detail === 'pending' ? <p role="status">{t('inspectingPack')}</p>
        : detail.ok ? <dl className={css.metadata}>
          <div><dt>{t('assetVersion')}</dt><dd><code>{detail.value.version}</code></dd></div>
          <div><dt>{t('assetPackDigest')}</dt><dd><code>{detail.value.packDigest}</code></dd></div>
          <div><dt>{t('assetSnapshotDigest')}</dt><dd><code>{detail.value.assetSnapshotDigest}</code></dd></div>
          <div><dt>{t('assetPinned')}</dt><dd>{t(detail.value.pinned ? 'yes' : 'no')}</dd></div>
          <div><dt>{t('assetFileCount')}</dt><dd>{detail.value.fileCount}</dd></div>
          <div><dt>{t('assetBytes')}</dt><dd>{detail.value.manifest.totalBytes}</dd></div>
          <div><dt>{t('assetFileTypes')}</dt><dd>{detail.value.manifest.fileTypes.join(', ') || t('none')}</dd></div>
        </dl> : <ActionNotice feedback={{ text: t('assetInspectionFailed'), code: detail.code, error: true }} />}
    </section>}
  </>
}

function ExtensionDraftControls({ row, t, inputActions, disabled, conflictId, draftRev }:
  Pick<PaneProps, 't' | 'inputActions'> & {
    row: ExtensionRow
    disabled: boolean
    conflictId: string | undefined
    draftRev: number | undefined
  }) {
  const [action, setAction] = useState<typeof extensionActions[number]>()
  const [feedback, setFeedback] = useState<Feedback>()
  const allowed = (verb: typeof extensionActions[number]) => row.states.installed
    && !(row.states.revoked && (verb === 'enable' || verb === 'revoke'))
  const args = action && allowed(action) ? extensionDraft(row, action) : undefined
  const fields = args && action ? [
    { label: t('draftAction'), value: t(`draftVerb.${action}`), arg: 'action', exact: args.action },
    { label: t('draftTarget'), value: args.extension_id, arg: 'extension_id' },
    { label: t('draftSnapshot'), value: args.expectedSnapshotId, arg: 'expectedSnapshotId' },
    ...(args.action === 'setEnabled'
      ? [{ label: t('draftEnabled'), value: t(args.enabled ? 'yes' : 'no'), arg: 'enabled', exact: String(args.enabled) }]
      : []),
  ] : undefined
  const review = (verb: typeof extensionActions[number]) => {
    setFeedback(undefined)
    if (!extensionDraft(row, verb)) {
      setFeedback({ text: t('extensionReferenceUnavailable'), error: true })
      return
    }
    setAction(verb)
  }
  const compose = () => {
    if (!fields || disabled || conflictId) return
    const instruction = t(action === 'rollback' ? 'rollbackDraftRequest' : 'extensionDraftRequest', { tool: extensionTool })
    const text = [instruction, '', ...fields.map(({ label, value, arg, exact }) =>
      `${label} (${arg}): ${value}${exact === undefined ? '' : ` (${exact})`}`)].join('\n')
    const span = inputActions.captureInsertion()
    if (span.draftRev !== draftRev || span.start !== 0 || span.end !== 0 || !inputActions.insertText(text, span)) {
      setFeedback({ text: t('extensionDraftChanged'), error: true })
      return
    }
    setAction(undefined)
    setFeedback({ text: t('extensionDraftReady') })
  }
  return <>
    <div className={css.actions}>
      {extensionActions.map(verb => <Button key={verb} variant="outline" size="sm" aria-pressed={action === verb}
        disabled={disabled || !allowed(verb)} onClick={() => { review(verb) }}>{t(`extension.${verb}`)}</Button>)}
    </div>
    {fields && <section className={css.detail} aria-label={t('extensionDraftPreview')}>
      <h4>{t('extensionDraftPreview')}</h4>
      <dl className={css.metadata}>
        {fields.map(({ label, value, arg }) => <div key={arg}><dt>{label}</dt><dd>{value}</dd></div>)}
      </dl>
      <div className={css.actions}>
        <Button variant="outline" size="sm" disabled={disabled || conflictId !== undefined}
          aria-describedby={conflictId} onClick={compose}>{t('addExtensionDraft')}</Button>
        <Button variant="ghost" size="sm" onClick={() => { setAction(undefined); setFeedback(undefined) }}>
          {t('cancelExtensionDraft')}
        </Button>
      </div>
    </section>}
    {feedback && <ActionNotice feedback={feedback} />}
  </>
}

const healthFilters = ['ready', 'degraded', 'blocked', 'unknown'] as const
const mountFilters = ['mounted', 'unmounted', 'unknown'] as const
const typeFilters = ['deploymentPacks', 'agentPresets', 'builtInCapabilities'] as const

function mountStatus(item: PackContent) {
  return item.mountUnknown ? 'unknown' : item.states.mounted ? 'mounted' : 'unmounted'
}

function catalogType(item: PackContent) {
  return item.kind === 'pack' ? 'deploymentPacks' : item.kind === 'preset' ? 'agentPresets' : 'builtInCapabilities'
}

function isPackCopy(key: string): key is keyof typeof packCopyEn {
  return Object.hasOwn(packCopyEn, key)
}

function packTitle(id: string, t: Translate): string | undefined {
  const key = `packTitle.${id}`
  return isPackCopy(key) ? t(key) : undefined
}

function taskDescription(item: PackContent, t: Translate): string | undefined {
  const key = `packTask.${item.id}`
  return isPackCopy(key) ? t(key) : item.category
}

function searchText(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[_.-]+/gu, ' ')
}

interface CatalogActions {
  canSelectTools: boolean
  toolSelectionDisabled: boolean
  onToggleTool: (tool: string) => void
}

function EntryDetail({ item, t, inventory, canSelectTools, toolSelectionDisabled, onToggleTool }: CatalogActions & {
  item: PackContent
  t: Translate
  inventory: GisContentInventory
}) {
  const pack = item.deployment
  const members = pack?.members.filter(member => member !== item.id) ?? []
  const needsQgis = item.ownerPack === 'gis-pack-qgis' || item.id === 'gis-pack-qgis' || members.includes('gis-pack-qgis')
  const connectors = pack?.mcpConnectors ?? []
  const switchPack = item.effectTiming === 'launcher-restart' && !item.mountUnknown ? item.ownerPack ?? item.id : undefined
  return <>
    {item.kind === 'preset' && <p>{t('presetSelection', { preset: item.label })}</p>}
    {switchPack !== undefined && switchPack !== 'gis-pack-foundation' && <p>{t('launcherSwitch', { name: packTitle(switchPack, t) ?? switchPack, pack: switchPack })}</p>}
    {pack !== undefined && <p>{t('foundationIncluded')}</p>}
    {(pack?.developerAuthorization || switchPack === 'gis-pack-geoai-dev' || item.id === 'gis-dev-authoring')
      && <p>{t('developerPrerequisite')}</p>}
    {switchPack !== undefined && <p>{t('doctorAfterSwitch')}</p>}
    {item.effectTiming === 'next-turn' && <p>{t('libActivation')}</p>}
    {needsQgis && <p>{t('qgisPrerequisite')}</p>}
    <dl className={css.metadata}>
      {members.length > 0 && <div><dt>{t('memberPacks')}</dt><dd>{members.join(', ')}</dd></div>}
      {connectors.length > 0 && <div><dt>{t('optionalConnectors')}</dt><dd>{connectors.join(', ')}</dd></div>}
      {item.ownerPack && <div><dt>{t('launcherPack')}</dt><dd><code>{item.ownerPack}</code></dd></div>}
      <div><dt>{t('tools')}</dt><dd><code>{item.toolNames.join(', ') || t('none')}</code></dd></div>
    </dl>
    {item.effectTiming === 'next-turn' && canSelectTools && <div className={css.actions}>
      {item.toolNames.map(tool => <Button key={tool} variant="outline" size="sm" disabled={toolSelectionDisabled}
        aria-pressed={inventory.libTools.requested.includes(tool)} onClick={() => { onToggleTool(tool) }}>
        {t('selectLibTool', { tool })}
      </Button>)}
    </div>}
    {item.doctorTiers && <DoctorCapabilities capabilities={inventory.doctor.capabilities} selected={item.doctorTiers} t={t} />}
    <ContentMetadata item={item} t={t} showTitle={false} />
  </>
}

function EntryCard({ item, t, inventory, open, trigger, onToggle, ...actions }: CatalogActions & {
  item: PackContent
  t: Translate
  inventory: GisContentInventory
  open: boolean
  trigger: Ref<HTMLButtonElement> | undefined
  onToggle: () => void
}) {
  const title = itemTitle(item, t)
  const detailId = useId()
  const description = taskDescription(item, t)
  const name = packTitle(item.id, t)
  const mount = mountStatus(item)
  const mountLabel = item.kind !== 'preset' || mount === 'unknown' ? t(`mount.${mount}`)
    : t(mount === 'mounted' ? 'currentPreset' : 'otherPreset')

  return <li className={css.card} data-catalog-id={item.id}>
    <div className={css.cardHeading}>
      <h4>{title}</h4>
      <Button ref={trigger} variant="outline" size="sm" aria-label={t('detailsFor', { name: title })}
        aria-expanded={open} aria-controls={open ? detailId : undefined} onClick={onToggle}>
        {t('details')}
      </Button>
    </div>
    {(name || description) && <p className={css.muted}>{name && <strong className={css.packName}>{name}</strong>}{description}</p>}
    <div className={css.badges}>
      <span className={css.badge}>{t(`kind.${item.kind}`)}</span>
      <span className={css.badge}>{mountLabel}</span>
      <span className={css.badge} data-health={item.health}>{t(`health.${item.health}`)}</span>
      {item.toolNames.length > 0 && <span className={css.muted}>{t('toolCount', { count: item.toolNames.length })}</span>}
    </div>
    {open && <section id={detailId} className={css.detail} aria-label={t('detailsFor', { name: title })}>
      <EntryDetail item={item} t={t} inventory={inventory} {...actions} />
    </section>}
  </li>
}

function CatalogBrowser({ inventory, t, packId, ...actions }: CatalogActions & {
  inventory: GisContentInventory
  t: Translate
  packId: string | undefined
}) {
  const target = inventory.packs.find(item => item.kind === 'pack' && item.id === packId)
  const [query, setQuery] = useState('')
  const [health, setHealth] = useState('')
  const [mount, setMount] = useState('')
  const [kind, setKind] = useState('')
  const [expanded, setExpanded] = useState<string | undefined>(target?.id)
  const trigger = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    trigger.current?.focus()
  }, [packId])
  const words = searchText(query).trim().split(/\s+/u).filter(Boolean)
  const rows = inventory.packs.filter((item) => {
    if ((kind && kind !== catalogType(item)) || (health && health !== item.health) || (mount && mount !== mountStatus(item))) return false
    if (words.length === 0) return true
    const text = searchText([item.id, item.label, itemTitle(item, t), taskDescription(item, t), item.ownerPack, packTitle(item.id, t),
      ...item.deployment?.members ?? [], ...item.toolNames].join(' '))
    return words.every(word => text.includes(word))
  })
  if (target) rows.sort((left, right) => Number(right.id === target.id) - Number(left.id === target.id))

  return <>
    <label className={css.field}>{t('searchCatalog')}
      <input type="search" value={query} onChange={(event) => { setQuery(event.target.value) }} />
    </label>
    <div className={css.filters}>
      <label className={css.field}>{t('catalogType')}
        <select value={kind} onChange={(event) => { setKind(event.target.value) }}>
          <option value="">{t('allEntries')}</option>
          {typeFilters.map(value => <option value={value} key={value}>{t(value)}</option>)}
        </select>
      </label>
      <label className={css.field}>{t('health')}
        <select value={health} onChange={(event) => { setHealth(event.target.value) }}>
          <option value="">{t('allHealth')}</option>
          {healthFilters.map(value => <option value={value} key={value}>{t(`health.${value}`)}</option>)}
        </select>
      </label>
      <label className={css.field}>{t('mountStatus')}
        <select value={mount} onChange={(event) => { setMount(event.target.value) }}>
          <option value="">{t('allMount')}</option>
          {mountFilters.map(value => <option value={value} key={value}>{t(`mount.${value}`)}</option>)}
        </select>
      </label>
    </div>
    {packId !== undefined && !target && <p role="status" className={css.notice}>{t('catalogTargetUnavailable')}</p>}
    {rows.length === 0 ? <p role="status" className={css.muted}>{t('catalogNoMatches')}</p>
      : <ul className={css.rows} role="list">{rows.map(item => <EntryCard key={item.id} item={item} t={t} inventory={inventory}
        open={expanded === item.id} trigger={target?.id === item.id ? trigger : undefined}
        onToggle={() => { setExpanded(expanded === item.id ? undefined : item.id) }} {...actions} />)}</ul>}
  </>
}

type MutationDomain = 'packs' | 'skills' | 'connectors'
const connectorActions = ['reconnect', 'disconnect'] as const
const skillScanCodes = new Set(['WORKSPACE_SKILLS_UNAVAILABLE', 'SKILL_RESCAN_UNAVAILABLE',
  'WORKSPACE_UNAVAILABLE', 'ROOT_UNREADABLE', 'SYMLINK', 'CATALOG_INCOMPLETE'])

function ContentBrowser({ inventory, busyInventory, t, refresh, actions, useTabInfo, useAccess, useInput, inputActions }:
  Omit<PaneProps, 'sessionId' | 'useResource'> & { inventory: GisContentInventory; busyInventory: boolean }) {
  const [domain, setDomain] = useState<Domain>('packs')
  const [busy, setBusy] = useState<MutationDomain>()
  const inFlight = useRef(false)
  const [feedback, setFeedback] = useState<{ domain: Domain; notice: Feedback }>()
  const [scan, setScan] = useState<{ inventory: GisContentInventory; result: SkillRescanResult }>()
  const sectionTitle = useId()
  const draftConflictId = useId()
  const composerConflict = useInput(input => input.draft !== '' || input.attachmentIds.length > 0
    ? 'extensionDraftOccupied' : input.phase !== 'plain' ? 'extensionComposerBusy' : undefined)
  const draftRev = useInput(input => input.draft === '' ? input.draftRev : undefined)
  const canSelectTools = useAccess('gisContentCenter/setActiveTools')
  const canInspectPack = useAccess('gisAssetRegistry/inspectPack')
  const canRescan = useAccess('gisContentCenter/rescanSkills')
  const canControlConnector = useAccess('gisContentCenter/setConnectorState')
  const { tab } = useTabInfo()
  const { revision, params } = tab.navigation
  const packId = params && 'packId' in params ? params.packId : undefined
  const [navigationRevision, setNavigationRevision] = useState(revision)
  if (revision !== navigationRevision) {
    setNavigationRevision(revision)
    if (packId !== undefined) setDomain('packs')
  }
  const unavailable = inventory.unavailable.includes(domain)
  const disabled = busyInventory || busy !== undefined || unavailable
  const lastScan = domain === 'skills' && scan?.inventory === inventory ? scan.result : undefined
  const rows = lastScan?.skills ?? inventory[domain]

  const update = async (target: MutationDomain, work: () => Promise<Feedback>) => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(target)
    setFeedback(undefined)
    try {
      setFeedback({ domain: target, notice: await work() })
      await refresh()
    } finally {
      inFlight.current = false
      setBusy(undefined)
    }
  }

  const openAssets = () => {
    try {
      tab.actions.openTab(assetsTabKind)
      setFeedback(undefined)
    } catch (_assetsTabUnavailable) {
      setFeedback({ domain: 'assets', notice: { text: t('assetsTabUnavailable'), error: true } })
    }
  }

  const rescan = () => update('skills', async () => {
    const reply = await actions.rescanSkills()
    if (!reply.ok) return { text: t('skillRescanFailed'), error: true, code: reply.code }
    setScan({ inventory, result: reply.value })
    if (reply.value.complete) return { text: t('skillsRescanned') }
    const reason = reply.value.degradedReason
    return { text: t('skillRescanIncomplete'), error: true,
      code: reason && skillScanCodes.has(reason) ? reason : 'SKILL_RESCAN_INCOMPLETE' }
  })

  const toggleTool = (tool: string) => update('packs', async () => {
    const reply = await actions.setActiveTools(inventory.libTools.requested, tool)
    return reply.ok ? { text: t('libSelectionStaged') } : { text: t('libSelectionFailed'), error: true, code: reply.code }
  })

  const controlConnector = (id: ContentId, action: typeof connectorActions[number]) => update('connectors', async () => {
    const reply = await actions.setConnectorState(id, action)
    return reply.ok ? { text: t(`connectorDone.${action}`) } : { text: t('connectorChangeFailed'), error: true, code: reply.code }
  })

  return <>
    <div className={css.categories} role="group" aria-label={t('categories')}>
      {domains.map(key => <button type="button" key={key} aria-pressed={domain === key}
        className={css.category} onClick={() => { setDomain(key) }}>{t(`domain.${key}`)}</button>)}
    </div>
    <section className={css.categoryBody} aria-labelledby={sectionTitle} aria-busy={busy === domain}>
      <h3 id={sectionTitle}>{t(`domain.${domain}`)}</h3>
      {domain === 'packs' && <CatalogBrowser key={revision} inventory={inventory} t={t} packId={packId}
        onToggleTool={(tool) => { void toggleTool(tool) }} canSelectTools={canSelectTools} toolSelectionDisabled={disabled} />}
      {domain === 'assets' && <div className={css.actions}>
        <Button variant="outline" size="sm" onClick={openAssets}>{t('openAssets')}</Button>
      </div>}
      {domain === 'skills' && canRescan && <div className={css.actions}>
        <Button variant="outline" size="sm" disabled={busyInventory || busy !== undefined}
          onClick={() => { void rescan() }}>{t('rescanSkills')}</Button>
      </div>}
      {domain === 'extensions' && <p className={css.muted}>{t('extensionApprovalHint')}</p>}
      {domain === 'extensions' && rows.length > 0 && composerConflict && <p id={draftConflictId} role="status"
        className={css.notice}>{t(composerConflict)}</p>}
      {domain === 'grants' && <div className={css.detail}>
        <p>{t('geoaiGrantExpiry')}</p><p>{t('devGrantExpiry')}</p><p>{t('devGrantLauncher')}</p>
      </div>}
      {busy === domain && <p role="status" className={css.muted}>{t(`busy.${busy}`)}</p>}
      {feedback?.domain === domain && <ActionNotice feedback={feedback.notice} />}
      {unavailable && !lastScan ? <p role="status" className={css.notice}>{t('unavailable')}</p>
        : domain !== 'packs' && rows.length === 0 && lastScan?.complete !== false && <p className={css.muted}>{t('empty')}</p>}
      {domain !== 'packs' && rows.length > 0 && <ul className={css.rows}>
        {rows.map(item => <li className={css.card} key={item.id}>
          <ContentMetadata item={item} t={t} />
          {item.domain === 'assets' && canInspectPack && <AssetInspection row={item} inspectPack={actions.inspectPack} t={t} />}
          {item.domain === 'extensions' && <ExtensionDraftControls key={item.snapshotId} row={item} t={t}
            conflictId={composerConflict ? draftConflictId : undefined} draftRev={draftRev}
            inputActions={inputActions} disabled={disabled} />}
          {item.domain === 'connectors' && canControlConnector && <div className={css.actions}>
            {connectorActions.map(action => <Button key={action} variant="outline" size="sm"
              disabled={disabled || item.status === 'draining' || (action === 'disconnect' && item.status === 'disconnected')}
              onClick={() => { void controlConnector(item.id, action) }}>{t(action)}</Button>)}
          </div>}
        </li>)}
      </ul>}
    </section>
  </>
}

function visibleRevision(value: GisContentInventory | undefined): string | undefined {
  const revision = value?.packRevision
  return revision && digest.test(revision) ? revision : undefined
}

/**
 * Show one category at a time in the existing right Sidebar.
 * @param props - Session access, shared inventory, refresh and localized copy.
 * @returns The inventory and its current availability.
 */
export function Pane({ sessionId, t, useAccess, useResource, refresh, ...controls }: PaneProps) {
  const allowed = useAccess(accessAction)
  const { status, value } = useResource(allowed ? inventoryAddress(sessionId) : '')
  const revision = visibleRevision(value)
  const failed = status === 'failed' || status === 'none'
  const requestRefresh = () => { void refresh() }

  return (
    <section className={css.pane} aria-label={t('title')}>
      <header className={css.toolbar}>
        <h2>{t('title')}</h2>
        {allowed && value && status === 'live' && <Button variant="ghost" onClick={requestRefresh}>{t('refresh')}</Button>}
      </header>
      {allowed && value && <details className={css.deploymentInfo}>
        <summary>{t('deploymentInfo')}</summary>
        <p className={css.revision}>{t('revision')} <code>{revision ?? t('notReported')}</code></p>
        <DoctorCapabilities capabilities={value.doctor.capabilities} t={t} />
      </details>}
      {!allowed ? <p role="status" className={css.notice}>{t('denied')}</p>
        : failed ? <div role="alert" className={css.notice}>
          <p>{t('failed')}</p>
          <Button variant="ghost" onClick={requestRefresh}>{t('retry')}</Button>
        </div>
          : status === 'loading' && <div role="status" aria-label={t('loading')} className={css.loading}>
            <StateDot state="ongoing" size={20} />
          </div>}
      {allowed && value && <ContentBrowser key={sessionId} inventory={value} busyInventory={status !== 'live'}
        t={t} useAccess={useAccess} refresh={refresh} {...controls} />}
    </section>
  )
}

/**
 * Open the content center and report observed Doctor issues.
 * @param props - Session access, shared inventory, Sidebar navigation and localized copy.
 * @returns The header action for an authorized Session.
 */
export function StatusPill({ sessionId, t, useAccess, useResource, openTab }: StatusPillProps) {
  const allowed = useAccess(accessAction)
  const { status, value } = useResource(allowed ? inventoryAddress(sessionId) : '')
  if (!allowed) return null

  const capabilities = Object.values(value?.doctor.capabilities ?? {})
  const count = capabilities.filter(capability => capability.status === 'degraded' || capability.status === 'blocked').length
  const backendBlocked = value?.doctor.ready === false
  const blocked = backendBlocked || capabilities.some(capability => capability.status === 'blocked')
  const countLabel = count === 0 && backendBlocked ? t('backendBlocked') : t('issues', { count })
  const showHealth = status === 'live' && (capabilities.length > 0 || backendBlocked)
  const healthLabel = showHealth ? countLabel : t('capabilitiesUnknown')
  return (
    <button type="button" className={css.pill} aria-label={`${t('open')}. ${healthLabel}`}
      onClick={() => { openTab(tabKind) }}>
      <IconArchiveOutlineRegular size={14} aria-hidden="true" />
      {status === 'loading' && <StateDot state="ongoing" />}
      {showHealth && <span className={`${css.badge} ${css.count}`} data-health={blocked ? 'blocked' : count > 0 ? 'degraded' : undefined}>
        {count === 0 && backendBlocked ? t('backendBlocked') : t('issueBadge', { count })}
      </span>}
    </button>
  )
}

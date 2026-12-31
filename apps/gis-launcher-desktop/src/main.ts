/** Single-window instance editor. Live snapshots refresh runtime state without overwriting drafts. */
import { authorize, automaticPolicy, credentialCard, firstRun, doctorBlocker, doctorCard, formatUsd, groups, initialPolicy, installStatus,
  invalid, launcherLocale, launcherMessage, nextWorkspaceId, shortcuts, operationCard, packDetails, parseUsd, policyCard, policyFields,
  policyUpdate, pollOperation, pollSnapshot, previewCard, rateDefaults, refreshSnapshot, releaseOption, samePacks,
  scenarioCard, send, startPlan, statusPollMs, usageCard,
  type Credential, type Doctor, type Instance, type LauncherLocale, type Mode, type PackOption, type SavedPolicy, type InitialPolicy,
  type Snapshot, type SwitchOperation, type SwitchPreview } from './model.ts'

const languagePreference = 'gis-launcher-language'
let locale: LauncherLocale = launcherLocale(navigator.language || document.documentElement.lang)
try {
  locale = launcherLocale(localStorage.getItem(languagePreference) ?? locale)
} catch (_error) {
  // Use the system language when this WebView cannot read preferences.
}
const copy = (en: string, zh: string) => locale === 'en' ? en : zh
const message = (error: unknown) => launcherMessage(error, locale)

const englishShell: Readonly<Record<string, string>> = {
  '正在检查 API 密钥…': 'Checking API key…',
  桌面空间计算工作台: 'Spatial Computing Workbench',
  工作区: 'Workspaces',
  '＋ 新建': '+ New',
  '工作区 ID（可选）': 'Workspace ID (optional)',
  工作区目录: 'Workspace directory',
  快速切换: 'Quick switch',
  更多: 'More',
  整合包选择器: 'Pack selector',
  自定义组合: 'Custom',
  '启动 master_gis': 'Launch master_gis',
  '停止 master_gis': 'Stop master_gis',
  设置: 'Settings',
  整合包管理: 'Packs',
  环境诊断: 'Diagnostics',
  模型与策略: 'Models & Policy',
  '设置 API 密钥': 'Configure API Key',
  检查密钥与费率: 'Check key and rates',
  '测试连接（计费）': 'Test connection (billable)',
  工作区设置: 'Workspace settings',
  运行模式: 'Runtime mode',
  'Linux 原生': 'Native Linux',
  容器引擎: 'Container engine',
  自定义整合包组合: 'Custom pack selection',
  删除工作区: 'Delete workspace',
  保存工作区: 'Save workspace',
  整合包切换: 'Pack switch',
  预览切换: 'Preview pack switch',
  整合包切换预览: 'Pack switch preview',
  确认切换: 'Confirm switch',
  环境体检: 'Environment check',
  重新检查: 'Check again',
  '重新授权并启动 GeoAI': 'Authorize and restart GeoAI',
  模型费率与代理用量: 'Model rates and proxy usage',
  全部工作区: 'All workspaces',
  启动器策略: 'Launcher policy',
  重启启动器后生效: 'Restart launcher to apply',
  '保存后须退出并重新打开启动器。现有模型费率和共享预算随策略保留。':
    'Quit and reopen the launcher after saving. Existing model rates and the shared budget stay in the policy.',
  已保存的模型费率: 'Saved model rates',
  重新载入策略: 'Reload policy',
  保存策略: 'Save policy',
  取消: 'Cancel',
  确认: 'Confirm',
}

const shellText = new Map<Node, readonly [en: string, zh: string]>()
const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
for (let node = walker.nextNode(); node; node = walker.nextNode()) {
  const original = node.textContent ?? ''
  const key = original.trim()
  if (Object.hasOwn(englishShell, key)) shellText.set(node, [original.replace(key, englishShell[key]), original])
}

function el(id: string) {
  const element = document.getElementById(id)
  if (!element) throw new Error('Missing launcher element ' + id)
  return element
}
const button = (id: string) => el(id) as HTMLButtonElement
const input = el('id') as HTMLInputElement
const packSelect = el('pack-select') as HTMLSelectElement
const probeModel = el('probe-model') as HTMLSelectElement
const language = button('language')
const mode = el('mode') as HTMLSelectElement
const engine = el('engine') as HTMLSelectElement
const settings = el('settings') as HTMLFieldSetElement
const settingsToggle = button('settings-toggle')
const settingsDrawer = el('advanced-settings') as HTMLDialogElement
const setupSettings = el('setup-settings-fields') as HTMLFieldSetElement
const editor = el('packs') as HTMLFieldSetElement
const policyForm = el('policy-form') as HTMLFormElement
const policyInputs = el('policy-fields') as HTMLFieldSetElement

function localizeShell() {
  language.setAttribute('aria-label', copy('Switch to Chinese', '切换至英文'))
  button('refresh').title = copy('Refresh', '刷新')
  button('settings-close').title = copy('Close settings', '关闭设置')
  button('settings-close').setAttribute('aria-label', button('settings-close').title)
  probeModel.setAttribute('aria-label', copy('Model', '模型'))
  document.documentElement.lang = locale === 'en' ? 'en' : 'zh-CN'
  for (const [node, translations] of shellText) node.textContent = copy(...translations)
}
localizeShell()

const tabs = [...document.querySelectorAll<HTMLButtonElement>('#tabs button')]
function activateTab(selected: HTMLButtonElement) {
  for (const tab of tabs) {
    tab.setAttribute('aria-selected', String(tab === selected))
    tab.tabIndex = tab === selected ? 0 : -1
    el(String(tab.getAttribute('aria-controls'))).hidden = tab !== selected
  }
  el('panels').scrollTop = 0
}

function openSettings(target = el('settings-title')) {
  const panel = target.closest('[role="tabpanel"]')
  const tab = panel ? button(String(panel.getAttribute('aria-labelledby')))
    : state?.packOptions.length ? button('packs-tab') : button('models-tab')
  activateTab(tab)
  const details = target.closest('details')
  if (details) details.open = true
  if (!settingsDrawer.open) {
    el('drawer-notices').append(el('error'))
    settingsDrawer.showModal()
    settingsToggle.setAttribute('aria-expanded', 'true')
  }
  target.focus()
}

for (const [index, tab] of tabs.entries()) {
  tab.onclick = () => { activateTab(tab) }
  tab.onkeydown = (event) => {
    const step = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0
    if (!step) return
    event.preventDefault()
    const next = tabs[(index + step + tabs.length) % tabs.length]
    activateTab(next)
    next.focus()
  }
}
settingsToggle.onclick = () => { openSettings() }
button('custom').onclick = button('more-packs').onclick = () => { openSettings(el('custom-packs-title')) }
button('settings-close').onclick = () => { settingsDrawer.close() }
settingsDrawer.onclick = (event) => {
  if (event.target !== settingsDrawer) return
  const rect = settingsDrawer.getBoundingClientRect()
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
    settingsDrawer.close()
  }
}
settingsDrawer.onclose = () => {
  settingsToggle.setAttribute('aria-expanded', 'false')
  el('notices').append(el('error'))
}

const boxes = new Map<string, HTMLInputElement>()
const cards = new Map<string, HTMLButtonElement>()
let state: Snapshot | undefined
let setupFailure: { error: unknown } | undefined
let pendingProbe: string | undefined
let setupEdited = false
let shownLocale = locale
let readPolicyForm: (() => PolicyFormValues) | undefined
let updateReleaseOptions: (() => void) | undefined
let current: string | null = null
let diagnosis: { selection: Instance; report: Doctor } | undefined
let diagnosisFailure: { error: unknown } | undefined
let credential: Credential | undefined
let credentialFeedback: { error: unknown } | undefined
let savedPolicy: SavedPolicy | undefined
let policyConflict = false
let policySaveFailure: { error: unknown } | undefined
let preview: SwitchPreview | undefined
type TrackedSwitch = { operation: SwitchOperation; feedback: string; windowWarning?: string }
const switches = new Map<string, TrackedSwitch>()
const uncertainSwitches = new Set<string>()
let busy = false
let stale = false
let generation = 0

function defaultMode(): Mode {
  return /Linux/.test(navigator.platform) ? 'native' : 'oci'
}

function part(tag: string, text: string, className = '') {
  const node = document.createElement(tag)
  node.textContent = text
  node.className = className
  return node
}

function confirmOnce(title: string, detail: string) {
  const dialog = el('confirmation') as HTMLDialogElement
  el('question').textContent = title
  el('warning').textContent = detail
  dialog.returnValue = 'cancel'
  return new Promise<boolean>((resolve) => {
    dialog.onclose = () => { resolve(dialog.returnValue === 'yes') }
    dialog.showModal()
  })
}

function draft(): Instance {
  const packs = [...boxes].filter(([, box]) => box.checked).map(([id]) => id)
  return {
    id: current ?? (input.value.trim() || nextWorkspaceId(packs, state?.instances ?? [])),
    mode: mode.value as Mode, engine: engine.value as Instance['engine'], packs,
  }
}

function load(id: string | null) {
  const row = state?.instances.find(item => item.id === id)
  current = row?.id ?? null
  input.value = ''
  mode.value = row?.mode ?? defaultMode()
  engine.value = row?.engine ?? 'docker'
  const options = state?.packOptions ?? []
  const first = options.find(pack => pack.id === 'gis-pack-scenario-parcel-map')
    ?? options.find(pack => pack.id === 'gis-pack-vector-data')
    ?? options.find(pack => pack.kind === 'core') ?? options.at(0)
  const choices = row?.packs ?? (first ? [first.id] : [])
  for (const [key, box] of boxes) box.checked = choices.includes(key)
  preview = undefined
}

function selectedStart() {
  return startPlan(state?.instances.find(item => item.id === current), draft(), current ? switches.get(current)?.operation : undefined)
}

function diagnosisFor(row: Instance) {
  if (!diagnosis || diagnosis.selection.mode !== row.mode || diagnosis.selection.engine !== row.engine
    || !samePacks(diagnosis.selection.packs, row.packs)) return
  return doctorCard(diagnosis.report, row.engine, locale)
}

type Blocker = { text: string; target?: string; action?: string } | { text: string; action: string; retry: () => void | Promise<void> }
type Environment = ReturnType<typeof diagnosisFor>

function launchBlockers(failed: boolean, restart: boolean, row: Instance, check: Environment) {
  const blockers: Blocker[] = []
  if (failed) blockers.push({ text: message('CHECK_CLEANUP_LOG'), target: 'refresh', action: copy('Refresh status', '刷新状态') })
  if (restart) blockers.push({ text: copy('Quit and reopen master_gis to apply the new policy.', '请退出并重新打开 master_gis，使新策略生效'),
    target: state?.packOptions.length ? 'policy-title' : 'setup-title', action: copy('View launcher policy', '查看启动器策略') })
  if (credentialFailure()) blockers.push({ text: credentialFailureText(), retry: configureCredential,
    action: copy('Configure API Key', '设置 API 密钥') })
  if (policySaveFailure && !restart) blockers.push({
    text: message(policySaveFailure.error), target: 'policy-title', action: copy('Review policy', '检查策略'),
  })
  if (setupFailure) {
    blockers.push({ text: copy('Policy setup failed. ', '策略设置失败。') + message(setupFailure.error),
      action: copy('Refresh and retry', '刷新并重试'), retry: refreshLauncher })
  } else if (state && !state.packOptions.length && !restart) {
    if (!state.releaseCandidates.length) {
      blockers.push({ text: installStatus('missing', locale), action: copy('Refresh', '刷新'), retry: refreshLauncher })
    } else if (!credentialFailure() && !busy) {
      blockers.push({ text: copy('Review the release and model rates.', '请核对发行版与模型费率'),
        target: 'setup-title', action: copy('Models & Policy', '模型与策略') })
    }
  }
  const usage = state?.usage
  if (usage && usage.budgetCap !== null && usage.committed >= usage.budgetCap) {
    const amount = formatUsd(usage.budgetCap, 9)
    blockers.push({
      text: copy(`The shared budget of $${amount} USD is exhausted. Review usage, update the budget in the launcher configuration and reopen the launcher.`,
        `共享预算 ${amount} 美元已用完。请核对用量，在启动器配置中调整预算后重新打开启动器`),
      target: 'usage-title', action: copy('View usage', '查看用量'),
    })
  }
  const environment = doctorBlocker(check, row, diagnosisFailure, locale)
  if (environment && state?.packOptions.length && (check || !busy)) {
    const { text, action, kind } = environment
    blockers.push(kind === 'retry' ? { text, action, retry: checkEnvironment } : { text, action, target: 'health-title' })
  }
  return blockers
}

function linkTo(target: string, label: string) {
  const link = document.createElement('a')
  link.href = '#' + target
  link.textContent = label
  link.onclick = (event) => {
    event.preventDefault()
    const destination = el(target)
    if (settingsDrawer.contains(destination)) openSettings(destination)
    else if (target === 'refresh') void refreshLauncher()
    else destination.focus()
  }
  return link
}

function renderBlockers(blockers: Blocker[]) {
  const list = el('blockers')
  const entries = blockers.map((blocker) => {
    const item = part('li', '')
    item.append(part('span', blocker.text))
    if ('retry' in blocker) {
      const retry = document.createElement('button')
      retry.type = 'button'
      retry.textContent = blocker.action
      retry.disabled = busy
      retry.onclick = blocker.retry
      item.append(retry)
    } else if (blocker.target && blocker.action) {
      item.append(linkTo(blocker.target, blocker.action))
    }
    return item
  })
  if (list.children.length !== entries.length || entries.some((item, i) => !item.isEqualNode(list.children[i]))) {
    list.replaceChildren(...entries)
  }
  list.hidden = !blockers.length
}

function renderLaunchNote(running: boolean, changedPacks: boolean, tracked: TrackedSwitch | undefined) {
  const note = el('launch-note')
  const operation = tracked && operationCard(tracked.operation, locale)
  if (operation && !operation.recovery && tracked.operation.state !== 'completed') {
    note.replaceChildren(operation.message, ' ', linkTo('switch-operation', copy('Switch details', '查看切换详情')))
  } else if (running && changedPacks) {
    note.replaceChildren(linkTo('switch-title', copy('Preview pack changes', '预览整合包变更')))
  } else {
    note.textContent = running ? copy('Running', '运行中') : ''
  }
}

function renderWorkspaceChoices(locked: boolean, draftRow: Instance) {
  if (!state) return
  const { instances, running, cleanupFailed } = state
  const rows = current ? instances : [draftRow, ...instances]
  const list = el('instances')
  const entries = rows.map((row) => {
    const active = row === draftRow || current === row.id
    const entry = document.createElement('button')
    entry.disabled = locked || row === draftRow
    entry.setAttribute('aria-current', String(active))
    entry.title = row.id
    const mode = row.mode === 'native' ? copy('Native', '原生') : 'OCI · ' + row.engine
    const failed = cleanupFailed.includes(row.id)
    const live = running.includes(row.id)
    const status = failed ? copy('Cleanup unconfirmed', '清理待核对') : live ? copy('Running', '运行中')
      : row === draftRow ? copy('Draft', '草稿') : copy('Stopped', '已停止')
    const info = part('span', '')
    info.append(part('strong', row.id), part('small', mode + ' · ' + status, failed ? 'warn' : live ? 'ok' : ''))
    entry.append(part('span', '', 'tile'), info)
    entry.onclick = () => selectWorkspace(row.id)
    return entry
  })
  if (list.children.length !== entries.length || entries.some((entry, i) => !entry.isEqualNode(list.children[i]))) {
    list.replaceChildren(...entries)
  }
}

function renderCards(row: Instance, frozen: boolean) {
  const options = state?.packOptions ?? []
  const single = row.packs.length === 1 && options.find(option => option.id === row.packs[0])
  const active = single ? scenarioCard(single, locale) : undefined
  const custom = row.packs.length > 1
  const title = active?.title ?? (custom ? copy('Custom', '自定义组合') : 'master_gis')
  for (const [id, control] of cards) {
    control.disabled = frozen
    control.setAttribute('aria-pressed', String(Boolean(single && single.id === id)))
  }
  const summary = custom ? copy(`${row.packs.length} packs selected`, `已选择 ${row.packs.length} 个整合包`)
    : copy('Choose a pack', '请选择整合包')
  el('custom-selection').textContent = active?.title ?? summary
  const starter = !options.length
  el('switcher').hidden = starter
  el('hero').dataset.theme = active?.theme ?? 'parcel'
  el('scenario-kind').textContent = single && single.kind === 'scenario' ? copy('Scenario', '应用场景')
    : starter ? copy('Spatial Computing Workbench', '桌面空间计算工作台') : copy('Pack', '整合包')
  if (el('scenario-title').textContent !== title) el('scenario-title').textContent = title
  el('scenario-task').textContent = active?.task ?? (starter ? copy('Set up your signed release to explore scenarios.', '配置已验签的发行版，解锁工作场景。') : summary)
  const tags = active?.tags ?? options.filter(option => row.packs.includes(option.id)).slice(0, 3)
    .map(option => scenarioCard(option, locale).title)
  el('tags').replaceChildren(...tags.map(tag => part('li', tag, 'chip')))
  packSelect.options[0].text = starter ? copy('Waiting for setup', '等待配置') : summary
  packSelect.options[0].hidden = Boolean(active)
  packSelect.value = single ? single.id : ''
  packSelect.disabled = frozen
  button('more-packs').disabled = button('custom').disabled = !options.length
}

function controls() {
  const restart = Boolean(state?.usage.fullLauncherRestartRequired)
  showSetup()
  const switching = [...switches.values()].some(({ operation }) => operationCard(operation, locale).active)
  const locked = busy || stale || switching || !state?.packOptions.length
  setupSettings.disabled = busy || stale || restart || Boolean(pendingProbe)
  const saveSetup = setupSettings.querySelector('button')
  if (saveSetup) saveSetup.disabled = !state?.releaseCandidates.length || credential?.status !== 'configured'
  const running = current !== null && Boolean(state?.running.includes(current))
  const failed = current !== null && Boolean(state?.cleanupFailed.includes(current))
  const saved = state?.instances.find(item => item.id === current)
  const unknown = saved?.packs.filter(id => !boxes.has(id)) ?? []
  const tracked = current ? switches.get(current) : undefined
  const operation = tracked && operationCard(tracked.operation, locale)
  const recovery = Boolean(operation?.recovery)
  const uncertain = current !== null && uncertainSwitches.has(current)
  const blocked = locked || failed || uncertain || unknown.length > 0
  const frozen = blocked || recovery
  const row = draft()
  const start = startPlan(saved, row, tracked?.operation)
  const launchRow = start?.row ?? row
  const check = diagnosisFor(launchRow)
  const blockers = launchBlockers(failed, restart, launchRow, check)
  const options = state?.packOptions ?? []
  const problem = invalid(row.packs, options)
  const changedPacks = Boolean(saved && !samePacks(row.packs, saved.packs))
  const startDisabled = !check || !savedPolicy || Boolean(pendingProbe) || credential?.status !== 'configured'
    || blocked || blockers.length > 0 || running || !start || Boolean(invalid(launchRow.packs, options))
  if (uncertain) {
    blockers.push({ text: message('OPERATION_NOT_FOUND'), target: 'switch-operation', action: copy('View switch details', '查看切换详情') })
  } else if (operation?.recovery) {
    blockers.push({ text: operation.reason || operation.message,
      target: 'switch-operation', action: start?.recovery
        ? copy('Open GeoAI recovery', '打开 GeoAI 恢复') : copy('View switch details', '查看切换详情') })
  }
  if (unknown.length || (options.length && problem)) {
    blockers.push({
      text: unknown.length ? copy('Some saved packs are unavailable.', '部分已保存的整合包不可用') : message(problem === 'INVALID_SETTINGS' ? problem : 'PACKS_MUTUALLY_EXCLUSIVE'),
      target: 'custom-packs-title', action: copy('Review pack selection', '核对整合包组合'),
    })
  }
  settingsToggle.disabled = !state
  renderWorkspacePath(row.id)
  el('idField').hidden = current !== null
  input.disabled = frozen
  input.placeholder = nextWorkspaceId(row.packs, state?.instances ?? [])
  el('engineField').hidden = mode.value !== 'oci'
  settings.disabled = frozen || running
  editor.disabled = frozen
  renderWorkspaceChoices(locked, row)
  renderCards(row, frozen)
  renderBlockers(blockers)
  el('verification').textContent = unknown.length
    ? copy('Some saved packs are unavailable. Review the installed packs · ', '部分已保存的整合包不可用，请核对已安装的整合包 · ') + unknown.join(copy(', ', '、'))
    : problem === 'DEVELOPER_GRANT_REQUIRED' ? message('PACKS_MUTUALLY_EXCLUSIVE') : ''
  button('new').disabled = button('create').disabled = locked
  button('refresh').disabled = busy
  button('doctor').disabled = busy || !state
  button('save').hidden = running
  button('save').disabled = frozen || Boolean(problem)
  button('delete').hidden = !current || running
  button('delete').disabled = locked || failed || recovery || uncertain
  button('start').hidden = running
  button('stop').hidden = !running
  el('launch').setAttribute('aria-busy', String(busy || switching))
  button('start').disabled = startDisabled || start.recovery
  button('stop').disabled = !running || locked || recovery || uncertain
  el('pack-switch').hidden = !running && !tracked && !uncertain
  el('switch-actions').hidden = !running || recovery || uncertain
  button('preview-switch').disabled = frozen || !changedPacks || problem === 'INVALID_SETTINGS' || restart
  el('switch-preview').hidden = !preview || !running
  button('confirm-switch').disabled = button('preview-switch').disabled || !preview?.allowed || Boolean(problem)
  el('recovery-actions').hidden = !start?.recovery
  button('recover-geoai').disabled = startDisabled
  button('policy-reload').disabled = busy
  policyInputs.disabled = busy || switching || !savedPolicy
  button('policy-save').disabled = stale || policyInputs.disabled || policyConflict
  el('policy-editor').hidden = !options.length
  el('model-probe').hidden = !probeModel.options.length
  el('policy-badge').hidden = !restart
  renderCredential()
  el('drawer-feedback').textContent = setupFailure ? message(setupFailure.error) : credentialFailure() ? credentialFailureText() : ''
  renderOperation(tracked, uncertain)
  renderLaunchNote(running, changedPacks, tracked)
}

function renderBroker(broker: NonNullable<ReturnType<typeof doctorCard>['broker']>) {
  const panel = part('div', '', 'health-broker')
  const heading = part('div', '', 'health-row')
  heading.append(part('h4', copy('Resource Broker', '资源代理')), part('span', broker.statusLabel, 'badge ' + broker.tone))
  const metrics = part('dl', '', 'metrics')
  for (const [label, value] of broker.metrics) {
    const metric = part('div', '')
    metric.append(part('dt', label), part('dd', value))
    metrics.append(metric)
  }
  const guide = part('p', broker.recovery.instruction + ' ')
  guide.append(part('code', broker.recovery.guide))
  const command = part('pre', '')
  command.append(part('code', broker.recovery.command))
  panel.append(heading, metrics, guide, command)
  return panel
}

function renderHealth() {
  if (diagnosis) {
    const card = doctorCard(diagnosis.report, diagnosis.selection.engine, locale)
    const summary = part('div', '', 'health-summary')
    summary.append(part('strong', card.statusLabel, 'badge ' + card.tone), part('p', card.detail))
    const capabilities = part('ul', '', 'capabilities')
    for (const tier of card.capabilities) {
      const item = part('li', '')
      const heading = part('div', '', 'health-row')
      heading.append(part('strong', tier.label), part('span', tier.statusLabel, 'badge ' + tier.tone))
      item.append(heading)
      if (tier.remediation) item.append(part('p', tier.remediation))
      capabilities.append(item)
    }
    const checks = document.createElement('details')
    const results = part('ul', '', 'capabilities')
    for (const check of card.checks) {
      const item = part('li', '', 'health-row')
      item.append(part('span', check.name), part('span', check.label, 'badge ' + check.tone))
      results.append(item)
    }
    checks.append(part('summary', copy('All checks', '全部检查项')), results)
    checks.hidden = !results.childElementCount
    capabilities.hidden = !capabilities.childElementCount
    const issues = card.issues.map((issue) => {
      const entry = part('div', '', 'health-issue')
      entry.append(part('span', issue.required ? copy('Required', '必需') : copy('Optional', '可选'),
        issue.required ? 'badge danger' : 'badge warn'), part('p', issue.hint))
      for (const { label, command } of issue.remediation) {
        const line = part('div', '', 'row')
        const code = part('code', command)
        const copyButton = document.createElement('button')
        copyButton.textContent = copy('Copy', '复制')
        copyButton.setAttribute('aria-label', copy('Copy command · ', '复制命令 · ') + label)
        copyButton.onclick = async () => {
          try {
            await navigator.clipboard.writeText(command)
            copyButton.textContent = copy('Copied', '已复制')
          } catch (_error) {
            const selection = window.getSelection()
            const range = document.createRange()
            range.selectNodeContents(code)
            selection?.removeAllRanges()
            selection?.addRange(range)
            copyButton.textContent = copy('Copy manually', '请手动复制')
          }
        }
        line.append(part('small', label), code, copyButton)
        entry.append(line)
      }
      return entry
    })
    const broker = card.broker ? [renderBroker(card.broker)] : []
    el('health').replaceChildren(summary, ...broker, ...issues, capabilities, checks)
  } else {
    el('health').textContent = diagnosisFailure ? message(diagnosisFailure.error)
      : copy('Waiting for the environment check', '等待体检结果')
  }
}

function renderUsage() {
  if (!state) return
  const card = usageCard(state.usage, locale)
  const metrics = part('div', '', 'metrics')
  for (const [label, value] of Object.entries(card.metrics)) {
    const item = part('div', '')
    item.append(part('strong', value), part('small', label))
    metrics.append(item)
  }
  const { committed, budgetCap } = state.usage
  const amount = formatUsd(committed, 9)
  const budget = budgetCap === null
    ? copy(`$${amount} USD committed · No limit`, `已占用 ${amount} 美元 · 未设上限`)
    : copy(`$${amount} of $${formatUsd(budgetCap, 9)} USD committed`, `已占用 ${amount}／${formatUsd(budgetCap, 9)} 美元`)
  el('usage').replaceChildren(metrics, part('p', budget), ...card.warnings.map(text => part('div', text, 'warn')))
}

function render(next: Snapshot) {
  if (stale) el('error').textContent = ''
  stale = false
  const previous = state
  const before = previous?.instances.find(row => row.id === current)
  const after = next.instances.find(row => row.id === current)
  if (before && (!after || !samePacks(before.packs, after.packs) || before.mode !== after.mode || before.engine !== after.engine
    || previous?.running.includes(before.id) !== next.running.includes(before.id))) {
    preview = undefined
  }
  state = next
  if (next.packOptions !== previous?.packOptions) {
    renderPackOptions(next.packOptions)
    if (!previous?.packOptions.length) load(next.selected)
    preview = undefined
  }
  if (current && !next.instances.some(row => row.id === current)) load(null)
  renderUsage()
  controls()
}

function setupForm(title: string, submit: string, onSubmit: () => void) {
  const form = document.createElement('form')
  const heading = part('h2', title)
  heading.tabIndex = -1
  heading.id = 'setup-title'
  setupSettings.replaceChildren(heading, form)
  form.oninput = () => { setupEdited = true }
  const fields = part('div', '', 'field-grid')
  const actions = part('div', '', 'row actions')
  const next = document.createElement('button')
  next.type = 'submit'
  next.className = 'primary'
  next.textContent = submit
  actions.append(next)
  form.append(fields, actions)
  form.onsubmit = (event) => { event.preventDefault(); onSubmit() }
  return { element: form, fields }
}

function setupInput(fields: HTMLElement, title: string, value = '', type = 'text') {
  const label = part('label', title)
  const field = document.createElement('input')
  field.type = type
  field.value = value
  field.autocomplete = 'off'
  field.spellcheck = false
  field.required = true
  label.append(field)
  fields.append(label)
  return field
}

function setupRelease(fields: HTMLElement, notice: HTMLElement, previous: string) {
  const label = part('label', copy('Verified release', '已验签的发行版'), 'wide-field')
  const select = document.createElement('select')
  select.required = true
  label.append(select)
  fields.append(label)
  let lastOptions: Snapshot['releaseCandidates'] | undefined
  updateReleaseOptions = () => {
    const candidates = state?.releaseCandidates ?? []
    if (lastOptions === candidates) return
    const selected = lastOptions ? select.value : previous
    lastOptions = candidates
    const options = candidates.map((candidate) => {
      const { value, label } = releaseOption(candidate, locale)
      return new Option(label, value)
    })
    select.replaceChildren(new Option(copy('Select a release', '请选择发行版'), ''), ...options)
    select.value = candidates.length === 1 ? candidates[0].candidateId
      : options.some(option => option.value === selected) ? selected : ''
    label.hidden = !candidates.length
    notice.textContent = installStatus(candidates.length ? 'ready' : 'missing', locale)
  }
  updateReleaseOptions()
  return select
}

type PolicyFormValues = {
  release: string
  model: string
  context: string
  input: string
  output: string
  budget: string
  confirmed: boolean
  ratesOpen: boolean
}

function setupBudget(snapshot: Snapshot, draftValues: PolicyFormValues | undefined) {
  const feedback = part('p', '')
  feedback.id = 'setup-feedback'
  feedback.setAttribute('role', 'alert')
  feedback.tabIndex = -1
  const form = setupForm(copy('Release and budget', '发行版与预算'), copy('Save policy', '保存策略'), () => {
    if (!state) return
    try {
      const fields = initialPolicy(state, {
        release: release.value, model: model.value,
        rate: { context: context.valueAsNumber, input: parseUsd(rateIn.value, 3), output: parseUsd(rateOut.value, 3) },
        budgetCap: budget.value.trim() ? parseUsd(budget.value, 9) : null, confirmed: confirm.checked,
      })
      feedback.textContent = ''
      void run(copy('Save policy', '保存策略'), () => prepareLaunch(fields), false)
    } catch (error) {
      feedback.textContent = message(error)
      openSettings(feedback)
    }
  })
  const installation = part('p', '')
  form.fields.append(installation)
  const release = setupRelease(form.fields, installation, draftValues?.release ?? '')
  const budget = setupInput(form.fields, copy('Shared budget limit (USD)', '共享预算上限（美元）'),
    draftValues?.budget ?? firstRun.budgetUsd)
  budget.inputMode = 'decimal'
  budget.required = false
  form.fields.append(part('p', copy('This limit covers API usage across all workspaces. Leave the amount blank for no limit.',
    '此上限适用于所有工作区的 API 用量。留空表示不设上限')))
  const modelSettings = document.createElement('details')
  modelSettings.id = 'setup-rates'
  modelSettings.append(part('summary', copy('Model and rates', '模型与费率')))
  form.fields.append(modelSettings, feedback)
  const fields = part('div', '', 'field-grid')
  modelSettings.append(fields)
  const table = snapshot.usage.offlinePricing
  const model = setupInput(fields, copy('DeepSeek model ID', 'DeepSeek 模型 ID'), draftValues?.model ?? firstRun.model)
  model.pattern = '[a-z0-9.\\-]{1,80}'
  const rate = rateDefaults(table, model.value)
  const context = setupInput(fields, copy('Context limit (tokens)', '上下文上限（Token）'), draftValues?.context ?? String(rate?.context ?? ''), 'number')
  context.min = '1'
  context.max = String(Number.MAX_SAFE_INTEGER)
  const rateIn = setupInput(fields, copy('Input (USD per million tokens)', '输入（美元／百万 Token）'),
    draftValues?.input ?? (rate ? formatUsd(rate.input, 3) : ''))
  const rateOut = setupInput(fields, copy('Output (USD per million tokens)', '输出（美元／百万 Token）'),
    draftValues?.output ?? (rate ? formatUsd(rate.output, 3) : ''))
  rateIn.inputMode = rateOut.inputMode = 'decimal'
  const rateHint = part('p', '')
  const confirmation = part('label', copy('I confirm the USD rates and context limit for this model.',
    '我已核对并确认此模型的美元费率和上下文上限'), 'wide-field rate-confirmation')
  const confirm = document.createElement('input')
  confirm.type = 'checkbox'
  confirmation.prepend(confirm)
  fields.append(rateHint, confirmation)

  function showRateHint(known: boolean) {
    rateHint.textContent = known ? copy('Pre-filled from the offline rate table. You can edit these values.',
      '已按离线费率表填写，可按实际费率调整')
      : copy('Enter and confirm the USD rates and context limit for this unlisted model.',
        '离线表没有此模型的费率，请填写并确认美元费率和上下文上限')
    confirmation.hidden = known
    confirm.required = !known
  }
  const known = Boolean(rateDefaults(table, model.value))
  showRateHint(known)
  confirm.checked = !known && Boolean(draftValues?.confirmed)
  modelSettings.open = !known || Boolean(draftValues?.ratesOpen)
  form.element.addEventListener('invalid', (event) => {
    if (event.target instanceof Node && modelSettings.contains(event.target)) modelSettings.open = true
  }, true)
  model.oninput = () => {
    const defaults = rateDefaults(table, model.value)
    context.value = String(defaults?.context ?? '')
    rateIn.value = defaults ? formatUsd(defaults.input, 3) : ''
    rateOut.value = defaults ? formatUsd(defaults.output, 3) : ''
    confirm.checked = false
    showRateHint(Boolean(defaults))
  }
  for (const field of [context, rateIn, rateOut]) field.oninput = () => { confirm.checked = false }
  readPolicyForm = () => ({ release: release.value, model: model.value, context: context.value,
    input: rateIn.value, output: rateOut.value, budget: budget.value, confirmed: confirm.checked, ratesOpen: modelSettings.open })
}

function showSetup() {
  setupSettings.hidden = !state || Boolean(state.packOptions.length)
  if (!state || setupSettings.hidden) return
  if (!readPolicyForm || shownLocale !== locale) {
    shownLocale = locale
    setupBudget(state, readPolicyForm?.())
  }
  updateReleaseOptions?.()
}

async function probe(model: string, live: boolean) {
  el('probe-result').textContent = ''
  const result = await send({ action: 'probe', model, live })
  if (!result.credential) throw new Error('CREDENTIAL_UNAVAILABLE')
  if (!result.rate) throw new Error('CONFIGURE_TARIFF')
  el('probe-result').textContent = result.connected
    ? copy('Connected. The charge appears in usage.', '连接成功，费用已计入用量')
    : copy('The key and rates passed the offline check.', '密钥与费率已通过离线检查')
}

button('check-model').onclick = () => run(copy('Check model', '核对模型'), () => probe(probeModel.value, false))
button('test-model').onclick = () => run(copy('Test connection', '测试连接'), () => probe(probeModel.value, true))
probeModel.onchange = () => { el('probe-result').textContent = '' }

function credentialFailure() {
  return credential ? credential.status !== 'configured' : Boolean(credentialFeedback)
}

function credentialFailureText() {
  const detail = credential?.status === 'missing'
    ? copy('Set your DeepSeek API key in the system password dialog to continue.', '请通过系统密码弹窗设置 DeepSeek API 密钥后继续')
    : credentialCard(credential, locale).remediation
  return [detail, credentialFeedback && message(credentialFeedback.error)].filter(Boolean).join(' ')
}

function renderCredential() {
  const configured = credential?.status === 'configured'
  const pill = button('credential-init')
  pill.classList.toggle('ok', configured)
  pill.classList.toggle('warn', credentialFailure())
  pill.textContent = configured ? copy('API Ready', 'API 已就绪')
    : credentialFailure() ? copy('Configure API Key', '待配置密钥') : copy('Checking API key…', '正在检查 API 密钥…')
  pill.title = configured ? copy('Update API key', '更新 API 密钥') : pill.textContent
  pill.disabled = button('credential-settings').disabled = busy
  button('check-model').disabled = button('test-model').disabled = busy || !configured || !probeModel.value
}

async function readCredential() {
  credentialFeedback = undefined
  try { credential = await send({ action: 'credential-status' }) }
  catch (error) {
    credential = undefined
    credentialFeedback = { error }
  }
}

async function diagnose() {
  diagnosis = undefined
  renderHealth()
  const selection = selectedStart()?.row ?? draft()
  try {
    const report = await send({ action: 'gis-doctor', mode: selection.mode, engine: selection.engine, packs: selection.packs })
    diagnosis = { selection, report }
    diagnosisFailure = undefined
  } catch (error) {
    diagnosisFailure = { error }
  }
  renderHealth()
}

function report(action: string, error: unknown) {
  const alert = el('error')
  alert.textContent = action + copy(' failed · ', '失败 · ') + message(error)
  if (state && (error === 'BUDGET' || error === 'CONFIGURE_TARIFF')) {
    alert.append(' ', linkTo('usage-title', copy('View rates and usage', '查看费率与用量')))
  }
}

function refreshFailed(error: unknown) {
  stale = true
  report(copy('Refresh status', '刷新状态'), error)
  controls()
}

async function run(action: string, task: () => Promise<void>, refreshStatus = true) {
  if (busy) return
  busy = true
  generation++
  el('error').textContent = ''
  el('progress').textContent = action + '…'
  controls()
  try {
    await task()
  } catch (error) {
    report(action, error)
  } finally {
    try { if (refreshStatus && state) render(await pollSnapshot(state)) }
    catch (error) { refreshFailed(error) }
    busy = false
    el('progress').textContent = ''
    controls()
  }
}

async function save(row: Instance) {
  const reason = invalid(row.packs, state?.packOptions ?? [])
  if (reason) throw new Error(reason)
  if (!current && state?.instances.some(item => item.id === row.id)) throw new Error('DUPLICATE_ID')
  await send({ ...row, action: current ? 'update' : 'create' })
  if (!current) {
    current = row.id
    await send({ action: 'select', id: row.id })
  }
}

function packLabel(option: PackOption & { label: string }) {
  const { task, tags, dependencies, authorization } = packDetails(option, locale)
  const description = part('span', '', 'pack-card-content')
  const capabilities = part('span', '', 'chips')
  capabilities.append(...tags.map(tag => part('span', tag, 'chip')))
  description.append(part('strong', option.label), part('small', task), capabilities)
  if (dependencies) {
    const detail = part('span', '', 'pack-dependencies')
    const packs = part('span', '', 'chips')
    packs.append(...dependencies.packs.map(pack => part('span', pack.label, 'chip dependency')))
    detail.append(part('small', dependencies.label), packs,
      part('small', dependencies.examples + ' · ' + dependencies.domains.join(copy(', ', '、'))))
    description.append(detail)
  }
  if (authorization) description.append(part('small', authorization, 'pack-authorization'))
  return description
}

function selectPack(id: string) {
  if (!samePacks(draft().packs, [id])) {
    for (const [key, box] of boxes) box.checked = key === id
    changePacks()
  }
  const saved = state?.instances.find(row => row.id === current)
  if (saved && state?.running.includes(saved.id) && !samePacks(saved.packs, [id])) openSettings(el('switch-title'))
}
packSelect.onchange = () => { selectPack(packSelect.value) }

const icons: Record<string, string> = {
  parcel: 'M2 5l7-3 7 3 6-3v17l-6 3-7-3-7 3zM9 2v17m7-14v17M2 13l7-3 7 3 6-3',
  water: 'M1 13l6-10 4 7 4-6 8 9M2 16q3-2 6 0t6 0 7 0M2 21q3-2 6 0t6 0 7 0',
  satellite: 'M2 7l5-5 4 4-5 5zM13 18l5-5 4 4-5 5zM8 12l6-6 4 4-6 6zM16 8l5-5M2 14a8 8 0 0 0 8 8M6 14a4 4 0 0 0 4 4',
  network: 'M6 7l11 10M6 17l11-10M6 19h12M3 3h4v4H3zM17 3h4v4h-4zM3 17h4v4H3zM17 17h4v4h-4z',
  aerial: 'M12 2l10 5v10l-10 5-10-5V7zM2 7l10 5 10-5m-10 5v10',
  survey: 'M2 21l10-18 10 18zM12 10v11',
}

function renderPackOptions(options: readonly PackOption[], selected: readonly string[] = draft().packs) {
  cards.clear()
  for (const option of shortcuts(options)) {
    const { title, theme, tags } = scenarioCard(option, locale)
    const control = document.createElement('button')
    control.setAttribute('aria-label', title)
    const icon = document.createElementNS(el('terrain').namespaceURI, 'svg')
    const path = document.createElementNS(icon.namespaceURI, 'path')
    icon.setAttribute('viewBox', '0 0 24 24')
    icon.setAttribute('class', 'icon')
    icon.setAttribute('aria-hidden', 'true')
    path.setAttribute('d', icons[theme])
    icon.append(path)
    const caption = part('span', '', 'shortcut-caption')
    caption.append(part('strong', title), part('small', tags[0]))
    control.append(icon, caption)
    control.onclick = () => { selectPack(option.id) }
    cards.set(option.id, control)
  }
  el('scenario-cards').replaceChildren(...cards.values())
  packSelect.replaceChildren(new Option('', ''), ...options.map(option => new Option(scenarioCard(option, locale).title, option.id)))
  packSelect.options[0].disabled = true
  boxes.clear()
  editor.replaceChildren()
  for (const { title, packs } of groups(options, locale)) {
    const group = part('div', '', 'pack-options')
    group.append(part('h3', title))
    for (const option of packs) {
      const { id } = option
      const choice = document.createElement('label')
      const box = document.createElement('input')
      box.type = 'checkbox'
      box.value = id
      box.checked = selected.includes(id)
      boxes.set(id, box)
      box.onchange = changePacks
      choice.append(box, packLabel(option))
      group.append(choice)
    }
    if (packs[0].kind === 'scenario') editor.prepend(group)
    else editor.append(group)
  }
}

function changePacks() {
  preview = undefined
  controls()
  checkEnvironment()
}

function checkEnvironment() {
  void run(copy('Check environment', '检查环境'), diagnose, false)
}

function policyEditor(key: keyof typeof policyFields) {
  const { label: [en, zh], default: fallback, min, max } = policyFields[key]
  const field = setupInput(policyInputs, copy(en, zh), '', 'number')
  const label = field.parentNode?.firstChild
  if (label) shellText.set(label, [en, zh])
  field.placeholder = String(fallback)
  field.min = String(min)
  field.max = String(max)
  field.step = '1'
  return field
}

const policyEditors = {
  probeTimeoutMs: policyEditor('probeTimeoutMs'),
  startupTimeoutMs: policyEditor('startupTimeoutMs'),
  concurrency: policyEditor('concurrency'),
  minBytes: policyEditor('minBytes'),
} satisfies Record<keyof typeof policyFields, HTMLInputElement>
const policyKeys = Object.keys(policyEditors) as (keyof typeof policyEditors)[]

function showPolicy(report: SavedPolicy) {
  savedPolicy = report
  const previous = probeModel.value
  probeModel.replaceChildren(...Object.keys(report.policy.rates).map(id => new Option(id, id)))
  if (Object.hasOwn(report.policy.rates, previous)) probeModel.value = previous
  policyConflict = false
  policySaveFailure = undefined
  for (const key of policyKeys) policyEditors[key].value = String(report.policy[key])
  renderPolicyRates(report)
}

function renderPolicyRates(report: SavedPolicy) {
  const card = policyCard(report, locale)
  el('saved-rates').hidden = !card.models.length
  el('policy-models').replaceChildren(...card.models.map(model => part('li', model)))
}

async function readPolicy() {
  try {
    showPolicy(await send({ action: 'get-policy' }))
    el('policy-feedback').textContent = copy('Current policy loaded.', '已载入当前保存的策略。')
  } catch (error) {
    el('policy-feedback').textContent = message(error)
    if (!savedPolicy) setupFailure = { error }
  }
}

button('policy-reload').onclick = () => run(copy('Reload policy', '载入策略'), readPolicy, false)
policyForm.onsubmit = (event) => {
  event.preventDefault()
  const policy = savedPolicy
  if (!policy || policyConflict || button('policy-save').disabled) return
  void run(copy('Save policy', '保存策略'), async () => {
    const values = {
      probeTimeoutMs: policyEditors.probeTimeoutMs.valueAsNumber,
      startupTimeoutMs: policyEditors.startupTimeoutMs.valueAsNumber,
      concurrency: policyEditors.concurrency.valueAsNumber,
      minBytes: policyEditors.minBytes.valueAsNumber,
    }
    try {
      const result = await send(policyUpdate(policy, values))
      showPolicy(result)
      el('policy-feedback').textContent = result.revision === policy.revision
        ? copy('The saved policy already matches these settings.', '已保存的策略与当前设置一致')
        : copy('Policy saved. Quit and reopen the launcher to apply the changes.', '策略已保存。请退出并重新打开启动器以应用更改')
    } catch (error) {
      policySaveFailure = { error }
      policyConflict = error === 'POLICY_REVISION_MISMATCH' || error === 'POLICY_WRITE_STATE_UNKNOWN'
      el('policy-feedback').textContent = message(error)
    }
  })
}

function showPreview(result: SwitchPreview) {
  preview = result
  const card = previewCard(result, locale)
  const parts: HTMLElement[] = []
  for (const pair of card.exclusions) parts.push(part('p', copy('Incompatible packs · ', '互斥组合 · ') + pair))
  for (const warning of card.warnings) parts.push(part('p', warning, 'warn'))
  if (card.runtime) parts.push(part('p', copy('Runtime requirements · ', '运行要求 · ') + card.runtime.join(' · ')))
  if (card.allowed) {
    const grid = part('div', '', 'preview-grid')
    for (const { kind, label, added, removed } of card.differences) {
      for (const [direction, values] of [[copy('Added ', '新增'), added], [copy('Removed ', '移除'), removed]] as const) {
        const group = document.createElement('details')
        group.open = values.length > 0 && kind === 'packs'
        group.append(part('summary', direction + copy(label.toLowerCase(), label) + copy(' (', '（')
          + String(values.length) + copy(')', '）')))
        if (values.length) {
          const list = document.createElement('ul')
          list.append(...values.map(id => part('li', id)))
          group.append(list)
        }
        grid.append(group)
      }
    }
    parts.push(grid)
  }
  el('preview-details').replaceChildren(...parts)
}

function renderOperation(tracked: TrackedSwitch | undefined, uncertain: boolean) {
  const panel = el('switch-operation')
  panel.hidden = !tracked && !uncertain
  if (panel.hidden) return
  const content = part('div', '')
  if (uncertain) {
    content.append(part('p', message('OPERATION_NOT_FOUND'), 'warn'))
  } else if (tracked) {
    const card = operationCard(tracked.operation, locale)
    content.append(part('strong', card.message, tracked.operation.state === 'completed' ? 'ok' : ''))
    if (tracked.windowWarning) content.append(part('p', tracked.windowWarning, 'warn'))
    if (tracked.feedback) content.append(part('p', tracked.feedback, 'warn'))
    if (card.recovery) {
      content.append(part('p', copy('Operation ID · ', '操作 ID · ') + tracked.operation.operationId))
      if (card.reason) content.append(part('p', card.reason, 'warn'))
      const list = document.createElement('ol')
      list.append(...card.checklist.map(step => part('li', step)))
      content.append(list)
    }
  }
  if (!content.isEqualNode(panel.firstChild)) panel.replaceChildren(content)
}

async function watchSwitch(id: string, tracked: TrackedSwitch) {
  if (!busy && operationCard(tracked.operation, locale).active) {
    try {
      tracked.operation = await pollOperation(tracked.operation)
      tracked.feedback = ''
    } catch (error) {
      if (error === 'OPERATION_NOT_FOUND') {
        switches.delete(id)
        uncertainSwitches.add(id)
        controls()
        return
      }
      if (error === 'WORKBENCH_RELOAD_FAILED') tracked.windowWarning = message(error)
      else tracked.feedback = copy('Could not read pack switch progress. The launcher will keep checking. ', '暂时无法读取切换进度，将继续查询。')
        + message(error)
    }
    controls()
  }
  if (busy || operationCard(tracked.operation, locale).active) {
    setTimeout(() => void watchSwitch(id, tracked), 1_000)
  } else {
    await run(copy('Refresh instance', '刷新实例'), async () => {
      if (!state) return
      try { render(await pollSnapshot(state)) }
      catch (error) { refreshFailed(error); return }
      if (current === id && (tracked.operation.state === 'completed' || tracked.operation.state === 'rolled-back'
        || tracked.operation.reason === 'DEVELOPER_GRANT_REQUIRED')) {
        load(id)
        await diagnose()
      }
    }, false)
  }
}

button('preview-switch').onclick = async () => {
  await run(copy('Preview pack switch', '预览切换'), async () => {
    preview = undefined
    const { id, packs } = draft()
    const dev = packs.includes('gis-pack-geoai-dev') && !packs.includes('gis-pack-workbench-all')
    if (dev && !await confirmOnce(copy('Authorize this preview?', '授权本次预览？'), copy('This verifies and previews the GeoAI development pack. Confirming the switch requires a new authorization.', '只校验并预览 GeoAI 开发包。确认切换时需再次授权。'))) return
    showPreview(await send({ action: 'preview-pack-switch', id, packs, authorizeGeoaiDev: dev }))
  }, false)
  if (settingsDrawer.open && !el('switch-preview').hidden) el('preview-title').focus()
}

button('confirm-switch').onclick = async () => {
  await run(copy('Confirm pack switch', '提交切换'), async () => {
    if (!preview?.allowed) return
    const { id, packs } = draft()
    const dev = packs.includes('gis-pack-geoai-dev')
    if (dev && !await confirmOnce(copy('Authorize this GeoAI deployment?', '授权本次 GeoAI 部署？'), copy('This authorization applies only to the target deployment of this switch.', '此授权仅用于本次切换中的目标部署。'))) return
    preview = undefined
    try {
      const operation = await send({ action: 'switch-packs', id, packs, authorizeGeoaiDev: dev })
      const tracked = { operation, feedback: '' }
      switches.set(id, tracked)
      setTimeout(() => void watchSwitch(id, tracked), 0)
    } catch (error) {
      if (error === 'IPC_UNAVAILABLE' || typeof error !== 'string') uncertainSwitches.add(id)
      throw error
    }
  }, false)
  if (!settingsDrawer.open) return
  if (!el('switch-preview').hidden) button('confirm-switch').focus()
  else if (!el('switch-operation').hidden) el('switch-operation').focus()
}

function newWorkspace() {
  return run(copy('New workspace', '新建工作区'), async () => { load(null); await diagnose() }, false)
}

button('new').onclick = button('create').onclick = async () => {
  await newWorkspace()
  openSettings(input)
}
function renderWorkspacePath(id: string) {
  el('workspace-path').textContent = 'GIS_LAUNCHER_ROOT/instances/' + id + '/workspace'
}
input.oninput = () => { renderWorkspacePath(draft().id) }

function selectWorkspace(id: string) {
  return run(copy('Select workspace', '切换工作区'), async () => {
    await send({ action: 'select', id })
    load(id)
    await diagnose()
  })
}
button('save').onclick = () => run(copy('Save workspace', '保存工作区'), () => save(draft()))
button('delete').onclick = () => run(copy('Delete workspace', '删除工作区'), async () => {
  if (current && await confirmOnce(copy(`Delete ${current}?`, `删除 ${current}？`),
    copy('This permanently deletes the workspace, home directory and logs.', '将永久删除工作区、主目录和日志'))) {
    await send({ action: 'delete', id: current })
    load(null)
    await diagnose()
  }
})
function launchWorkbench(recover: boolean) {
  const action = recover ? copy('Restore GeoAI workspace', '恢复 GeoAI 工作区') : copy('Launch master_gis', '启动 master_gis')
  return run(action, async () => {
    const plan = selectedStart()
    if (!plan || plan.recovery !== recover) return
    const { row } = plan
    const title = recover ? copy('Authorize restoring GeoAI?', '授权恢复 GeoAI？')
      : copy('Authorize this launch?', '授权本次启动？')
    const detail = recover ? copy(`This starts ${row.id} with its original saved settings. Authorization applies only to this launch.`,
      `将使用原保存配置启动 ${row.id}。授权只对本次启动有效`)
      : copy(`${row.id} will use the GeoAI development pack. This authorization applies only to this launch.`,
        `${row.id} 将使用 GeoAI 开发包。授权只对本次启动有效`)
    const request = await authorize('start', row, state?.packOptions ?? [], () => confirmOnce(title, detail))
    if (!request) return
    if (plan.save) await save(row)
    await send(request)
    if (plan.recovery) switches.delete(row.id)
  })
}
button('start').onclick = () => launchWorkbench(false)
button('recover-geoai').onclick = () => launchWorkbench(true)
button('stop').onclick = () => run(copy('Stop master_gis', '停止 master_gis'), async () => {
  if (current) await send({ action: 'stop', id: current })
})
mode.onchange = engine.onchange = changePacks
button('doctor').onclick = checkEnvironment
function configureCredential() {
  return run(copy('Set API key', '设置 API 密钥'), async () => {
    credentialFeedback = undefined
    try {
      credential = await send({ action: 'init-credential' })
    } catch (error) {
      if (error === 'CREDENTIAL_PROMPT_CANCELLED' || credential?.status === 'configured') throw error
      credentialFeedback = { error }
      return
    }
    if (credential.status === 'configured') await prepareLaunch()
  }, false)
}
button('credential-init').onclick = button('credential-settings').onclick = configureCredential

language.onclick = () => {
  locale = locale === 'en' ? 'zh' : 'en'
  try {
    localStorage.setItem(languagePreference, locale)
  } catch (_error) {
    // The current window can switch languages without persisting the preference.
  }
  localizeShell()
  if (state) renderPackOptions(state.packOptions)
  if (savedPolicy) renderPolicyRates(savedPolicy)
  if (preview) showPreview(preview)
  renderHealth()
  renderUsage()
  controls()
}

// Only configure can create a policy. The host rejects existing policies and requires a native credential.
async function prepareLaunch(manual?: InitialPolicy) {
  if (!state || stale) return
  if (state.usage.fullLauncherRestartRequired) {
    if (state.packOptions.length && !savedPolicy) await readPolicy()
    await diagnose()
    return
  }
  setupFailure = undefined
  try {
    if (!state.packOptions.length && credential?.status === 'configured') {
      const policy = manual ?? (setupEdited ? undefined : automaticPolicy(state))
      if (policy && !pendingProbe) {
        await send({ action: 'configure', policy })
        pendingProbe = Object.keys(policy.rates)[0]
        render(await refreshSnapshot())
      }
    }
    if (state.packOptions.length && !savedPolicy) await readPolicy()
    if (pendingProbe && !state.packOptions.length) throw new Error('CHECK_RELEASE_PATHS')
    if (pendingProbe && credential?.status === 'configured') {
      await probe(pendingProbe, false)
      pendingProbe = undefined
    }
  } catch (error) {
    setupFailure = { error }
  }
  if (state.packOptions.length) await diagnose()
}

async function refresh() {
  try { render(await refreshSnapshot()) }
  catch (error) { refreshFailed(error); return }
  await readCredential()
  await prepareLaunch()
}

function refreshLauncher() {
  return run(copy('Refresh launcher', '刷新启动器'), refresh, false)
}
button('refresh').onclick = refreshLauncher

// Nested elevation bands share a warped coordinate grid so adjacent contours stay continuous.
function drawTerrain() {
  const layer = el('contours')
  const { sin, cos, PI } = Math
  const ridges = [
    [60, 160, 380, 300, 26], [160, 620, 450, 260, 27], [409, 90, 230, 310, 24],
    [1000, 694, 500, 250, 32], [839, 446, 226, 172, 19], [877, 119, 307, 264, 32],
  ]
  for (const [cx, cy, width, height, levels] of ridges) {
    for (let level = 0; level < levels; level++) {
      const r = 1 - level / levels
      const points = []
      const count = Math.ceil(180 * r + 24)
      for (let i = 0; i < count; i++) {
        const a = i * 2 * PI / count
        const f = r * (1 + .12 * sin(3 * a + cx) + .055 * cos(7 * a + cy) + .03 * sin(11 * a + cx))
        const x = cx + width * f * cos(a)
        const y = cy + height * f * sin(a) - width * f * cos(a) * .34
        const u = x + 21 * sin(y / 41) + 5 * cos(y / 11) + 1.6 * sin(y / 4)
        const v = y + 14 * sin(u / 31) + 5 * sin(u / 13) + 1.5 * cos(u / 4)
        points.push(`${Math.round(u * 10) / 10},${Math.round(v * 10) / 10}`)
      }
      const band = document.createElementNS(layer.namespaceURI, 'path')
      band.setAttribute('d', 'M' + points.join(' ') + 'Z')
      band.setAttribute('class', level === 0 ? 'base' : level % 5 ? 'minor' : 'major')
      if (level > 0) band.setAttribute('fill-opacity', String(.018 + .048 * (1 - r)))
      layer.append(band)
    }
  }
}

drawTerrain()
mode.value = defaultMode()
void run(copy('Initialize launcher', '初始化'), refresh, false)

async function poll() {
  const epoch = generation
  try {
    if (!busy && state) {
      const next = await pollSnapshot(state)
      if (epoch === generation) render(next)
    }
  } catch (error) {
    if (epoch === generation) refreshFailed(error)
  } finally {
    setTimeout(poll, statusPollMs)
  }
}

setTimeout(poll, statusPollMs)

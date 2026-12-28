/** Single-window instance editor. Live snapshots refresh runtime state without overwriting drafts. */
import { authorize, credentialCard, doctorBlocker, doctorCard, formatUsd, groups, initialPolicy, installStatus, invalid, launcherLocale,
  launcherMessage, nextWorkspaceId, onboardingStep, operationCard, packDetails, parseUsd, policyCard, policyFields,
  policyUpdate, pollOperation, pollSnapshot, previewCard, rateDefaults, refreshSnapshot, releaseOption, samePacks,
  scenarioCard, send, startPlan, statusPollMs, usageCard,
  type Credential, type Doctor, type Instance, type LauncherLocale, type Mode, type PackOption, type SavedPolicy, type Setup, type Snapshot,
  type SwitchOperation, type SwitchPreview } from './model.ts'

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
  刷新: 'Refresh',
  我的工作区: 'My Workspaces',
  '＋ 新建': '+ New',
  '工作区 ID（可选）': 'Workspace ID (optional)',
  场景与整合包: 'Scenarios and packs',
  更多整合包: 'More packs',
  启动工作台: 'Start Workbench',
  停止: 'Stop',
  设置与诊断: 'Settings & Diagnostics',
  收起设置: 'Close settings',
  发行版与预算: 'Release and budget',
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
const workspaceSelect = el('instances') as HTMLSelectElement
const language = el('language') as HTMLSelectElement
const mode = el('mode') as HTMLSelectElement
const engine = el('engine') as HTMLSelectElement
const settings = el('settings') as HTMLFieldSetElement
const settingsToggle = button('settings-toggle')
const settingsDrawer = el('advanced-settings')
const setupSettings = el('setup-settings-fields') as HTMLFieldSetElement
const editor = el('packs') as HTMLFieldSetElement
const advanced = el('advanced-packs') as HTMLDetailsElement
const morePacks = el('more-packs') as HTMLDetailsElement
const policyForm = el('policy-form') as HTMLFormElement
const policyInputs = el('policy-fields') as HTMLFieldSetElement
const wizard = el('onboarding')
const wizardFields = el('wizard-fields') as HTMLFieldSetElement
const defaultBudgetUsd = '3.00'

function localizeShell() {
  language.value = locale
  language.setAttribute('aria-label', copy('Interface language', '界面语言'))
  document.documentElement.lang = locale === 'en' ? 'en' : 'zh-CN'
  for (const [node, translations] of shellText) node.textContent = copy(...translations)
}
localizeShell()

function setSettingsOpen(open: boolean) {
  settingsDrawer.hidden = !open
  settingsToggle.setAttribute('aria-expanded', String(open))
}

function openSettings(target = el('settings-title')) {
  setSettingsOpen(true)
  const details = target.closest('details')
  if (details) details.open = true
  target.focus()
}

function closeSettings() {
  setSettingsOpen(false)
  settingsToggle.focus()
}

settingsToggle.onclick = () => {
  if (settingsDrawer.hidden) openSettings()
  else closeSettings()
}
button('settings-close').onclick = closeSettings
settingsDrawer.onkeydown = (event) => {
  if (event.key !== 'Escape' || event.defaultPrevented) return
  event.preventDefault()
  closeSettings()
}

const boxes = new Map<string, HTMLInputElement>()
const cards = new Map<string, { button: HTMLButtonElement; status: HTMLElement; needsAuthorization: boolean }>()
let state: Snapshot | undefined
let setup: Setup | undefined
let policyDraft: Setup['policy']
let shownStep: ReturnType<typeof onboardingStep> = null
let shownSetup: Setup | undefined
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
let preview: SwitchPreview | undefined
type TrackedSwitch = { operation: SwitchOperation; feedback: string; windowWarning?: string }
const switches = new Map<string, TrackedSwitch>()
const uncertainSwitches = new Set<string>()
let busy = false
let stale = false
let lastStarted: string | undefined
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
  const dialog = document.querySelector('dialog')
  if (!dialog) throw new Error('Missing confirmation dialog')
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
  advanced.open = false
  const otherCards = el('pack-cards')
  morePacks.open = choices.some(key => otherCards.contains(cards.get(key)?.button ?? null))
  lastStarted = undefined
}

function selectedStart() {
  return startPlan(state?.instances.find(item => item.id === current), draft(), current ? switches.get(current)?.operation : undefined)
}

function diagnosisFor(row: Instance) {
  if (!diagnosis || diagnosis.selection.mode !== row.mode || diagnosis.selection.engine !== row.engine
    || !samePacks(diagnosis.selection.packs, row.packs)) return
  return doctorCard(diagnosis.report, row.engine, locale)
}

type Blocker = { text: string; target?: string; action?: string } | { text: string; action: string; retry: () => void }
type Environment = ReturnType<typeof diagnosisFor>

function launchBlockers(failed: boolean, restart: boolean, row: Instance, check: Environment) {
  const blockers: Blocker[] = []
  if (failed) blockers.push({ text: message('CHECK_CLEANUP_LOG'), target: 'refresh', action: copy('Refresh status', '刷新状态') })
  if (restart) blockers.push({ text: copy('Quit and reopen GIS Launcher to apply the updated settings.', '请退出并重新打开 GIS Launcher，使新设置生效'),
    target: wizard.hidden ? 'policy-title' : undefined, action: copy('View launcher policy', '查看启动器策略') })
  if (credentialFailure()) blockers.push({ text: credentialFailureText(), target: 'credential-init',
    action: copy('Go to API key setup', '前往密钥设置') })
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
  if (environment) {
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

function renderLaunchNote(check: Environment, running: boolean, changedPacks: boolean,
  tracked: TrackedSwitch | undefined) {
  const note = el('launch-note')
  const content = part('span', '')
  const operation = tracked && operationCard(tracked.operation, locale)
  if (operation && !operation.recovery && tracked.operation.state !== 'completed') {
    content.append(operation.message, ' ',
      linkTo('switch-operation', copy('Switch details', '查看切换详情')))
  }
  if (running && changedPacks) {
    if (content.childNodes.length) content.append(document.createElement('br'))
    content.append(copy('Pack changes require a switch preview. ', '更换整合包前请先预览。'))
    if (!el('switch-actions').hidden) {
      content.append(linkTo('switch-title', copy('Open pack switch', '打开切换设置')))
    }
  } else if (!content.hasChildNodes() && running && lastStarted === current) {
    content.append(copy('Workbench started with verified packs.', '工作台已使用验签通过的整合包启动'))
  }
  if (check && (check.issues.some(issue => !issue.required) || check.capabilities.some(tier => tier.status === 'degraded'))) {
    if (content.childNodes.length) content.append(document.createElement('br'))
    const viewerUnavailable = diagnosis?.report.checks.some(check => !check.ok && ['xpra', 'xpra-html5'].includes(check.name))
    content.append(viewerUnavailable
      ? copy('Interactive QGIS windows are unavailable in this environment.', '当前环境暂不支持 QGIS 交互窗口')
      : copy('Some optional tools are unavailable.', '部分可选工具暂不可用'))
  }
  if (!content.hasChildNodes()) note.replaceChildren()
  else if (!content.isEqualNode(note.firstChild)) note.replaceChildren(content)
}

function renderWorkspaceChoices() {
  if (!state) return
  const { instances, running, cleanupFailed } = state
  const options = [new Option(copy('New workspace', '新建工作区'), ''), ...instances.map(({ id }) =>
    new Option(id + (cleanupFailed.includes(id) ? copy(' · Cleanup unconfirmed', ' · 清理待核对')
      : running.includes(id) ? copy(' · Running', ' · 运行中') : ''), id))]
  if (workspaceSelect.options.length !== options.length
    || options.some((option, i) => !option.isEqualNode(workspaceSelect.options[i]))) {
    workspaceSelect.replaceChildren(...options)
  }
  workspaceSelect.value = current ?? ''
}

function renderCards(row: Instance, activePacks: readonly string[], frozen: boolean, hasBlockers: boolean) {
  for (const [id, { button, status, needsAuthorization }] of cards) {
    const selected = row.packs.includes(id)
    const active = activePacks.includes(id)
    const needsSetup = needsAuthorization || (selected && hasBlockers)
    button.disabled = frozen
    button.setAttribute('aria-pressed', String(selected))
    status.textContent = active ? copy('Active', '运行中') : needsSetup ? copy('Requires setup', '需设置')
      : selected ? copy('Selected', '已选择') : copy('Available', '可选择')
    status.className = 'badge' + (active || (selected && !needsSetup) ? ' ok' : '')
  }
  const custom = el('custom-selection')
  custom.hidden = row.packs.length === 1
  custom.textContent = row.packs.length > 1
    ? copy(`Custom selection · ${row.packs.length} packs`, `自定义组合 · ${row.packs.length} 个整合包`)
    : copy('Choose a scenario or pack to continue.', '请选择一个场景或整合包')
}

function controls() {
  const restart = Boolean(state?.usage.fullLauncherRestartRequired)
  showSetup()
  const switching = [...switches.values()].some(({ operation }) => operationCard(operation, locale).active)
  const locked = busy || stale || switching || !state || !wizard.hidden
  setupSettings.disabled = wizardFields.disabled = busy || stale || restart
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
  const startDisabled = blocked || blockers.length > 0 || running || !start || Boolean(invalid(launchRow.packs, options))
  if (uncertain) {
    blockers.push({ text: message('OPERATION_NOT_FOUND'), target: 'switch-operation', action: copy('View switch details', '查看切换详情') })
  } else if (operation?.recovery) {
    blockers.push({ text: operation.reason || operation.message,
      target: 'switch-operation', action: start?.recovery
        ? copy('Open GeoAI recovery', '打开 GeoAI 恢复') : copy('View switch details', '查看切换详情') })
  }
  if (unknown.length || problem === 'DEVELOPER_GRANT_REQUIRED') {
    blockers.push({
      text: unknown.length ? copy('Some saved packs are unavailable.', '部分已保存的整合包不可用') : message('PACKS_MUTUALLY_EXCLUSIVE'),
      target: 'custom-packs-title', action: copy('Review pack selection', '核对整合包组合'),
    })
  }
  el('workspace-view').hidden = !state || !wizard.hidden
  settingsToggle.disabled = !state
  el('workspace-settings').hidden = !wizard.hidden
  el('idField').hidden = current !== null
  input.disabled = frozen
  input.placeholder = nextWorkspaceId(row.packs, state?.instances ?? [])
  el('engineField').hidden = mode.value !== 'oci'
  settings.disabled = frozen || running
  editor.disabled = frozen
  renderWorkspaceChoices()
  workspaceSelect.disabled = locked
  renderCards(row, running ? saved?.packs ?? [] : [], frozen, blockers.length > 0)
  renderBlockers(blockers)
  el('verification').textContent = unknown.length
    ? copy('Some saved packs are unavailable. Review the installed packs · ', '部分已保存的整合包不可用，请核对已安装的整合包 · ') + unknown.join(copy(', ', '、'))
    : problem === 'DEVELOPER_GRANT_REQUIRED' ? message('PACKS_MUTUALLY_EXCLUSIVE') : ''
  button('new').disabled = locked
  button('refresh').disabled = busy
  button('doctor').disabled = busy
  button('save').hidden = running || !wizard.hidden
  button('save').disabled = frozen || Boolean(problem)
  button('delete').hidden = !current || running
  button('delete').disabled = locked || failed || recovery || uncertain
  button('start').disabled = startDisabled || start.recovery
  button('stop').disabled = !running || locked || recovery || uncertain
  el('pack-switch').hidden = !wizard.hidden || (!running && !tracked && !uncertain)
  el('switch-actions').hidden = !running || recovery || uncertain
  button('preview-switch').disabled = frozen || !changedPacks || problem === 'INVALID_SETTINGS' || restart
  el('switch-preview').hidden = !preview || !running
  button('confirm-switch').disabled = button('preview-switch').disabled || !preview?.allowed || Boolean(problem)
  el('recovery-actions').hidden = !start?.recovery
  button('recover-geoai').disabled = startDisabled
  button('policy-reload').disabled = busy
  policyInputs.disabled = busy || switching || !savedPolicy
  button('policy-save').disabled = stale || policyInputs.disabled || policyConflict
  el('policy-editor').hidden = !options.length || !wizard.hidden
  el('policy-badge').hidden = !restart
  renderCredential()
  renderOperation(tracked, uncertain)
  renderLaunchNote(check, running, changedPacks, tracked)
}

function renderHealth() {
  if (diagnosis) {
    const card = doctorCard(diagnosis.report, diagnosis.selection.engine, locale)
    const capabilities = part('ul', '', 'capabilities')
    for (const tier of card.capabilities) {
      const item = part('li', '')
      item.append(part('span', tier.label), part('span', tier.statusLabel,
        'badge ' + (tier.status === 'ready' ? 'ok' : '')))
      if (tier.remediation) item.append(part('p', tier.remediation))
      capabilities.append(item)
    }
    el('health').replaceChildren(part('strong', card.statusLabel, card.ready ? card.degraded ? '' : 'ok' : 'warn'),
      part('p', card.detail), ...card.issues.map((issue) => {
        const entry = part('div', '', issue.required ? 'hint' : '')
        entry.append(part('p', (issue.required ? copy('Required', '必需') : copy('Optional', '可选')) + ' · ' + issue.hint))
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
      }), capabilities)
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
  } else if (!setup && !wizard.hidden) load(next.selected)
  if (current && !next.instances.some(row => row.id === current)) load(null)
  renderUsage()
  controls()
}

function setupForm(title: string, submit: string, onSubmit: () => void) {
  const form = document.createElement('form')
  const heading = part('h2', title)
  heading.tabIndex = -1
  wizardFields.replaceChildren(heading, form)
  const fields = part('div', '', 'field-grid')
  const actions = part('div', '', 'row actions')
  const next = document.createElement('button')
  next.type = 'submit'
  next.className = 'primary'
  next.textContent = submit
  actions.append(next)
  form.append(fields, actions)
  form.onsubmit = (event) => { event.preventDefault(); onSubmit() }
  return { element: form, fields, actions, heading, next }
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

function setupButton(actions: HTMLElement, title: string, click: () => void) {
  const control = document.createElement('button')
  control.type = 'button'
  control.textContent = title
  control.onclick = click
  actions.prepend(control)
}

function setupRelease(fields: HTMLElement, submit: HTMLButtonElement, notice: HTMLElement, previous: string) {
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
    submit.disabled = candidates.length === 0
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
  const form = setupForm(copy('Confirm your API budget', '确认 API 使用预算'), copy('Confirm budget and continue', '确认预算并继续'), () => {
    if (!state) return
    try {
      const fields = initialPolicy(state, {
        release: release.value, model: model.value,
        rate: { context: context.valueAsNumber, input: parseUsd(rateIn.value, 3), output: parseUsd(rateOut.value, 3) },
        budgetCap: budget.value.trim() ? parseUsd(budget.value, 9) : null, confirmed: confirm.checked,
      })
      policyDraft = { model: model.value, fields }
      setup = { policy: policyDraft }
      el('error').textContent = ''
      setSettingsOpen(false)
      controls()
    } catch (error) {
      feedback.textContent = message(error)
      openSettings(feedback)
    }
  })
  const installation = part('p', '')
  const summary = part('p', '')
  form.element.id = 'setup-budget'
  setupSettings.replaceChildren(form.element)
  form.next.setAttribute('form', form.element.id)
  wizardFields.append(summary, installation, form.actions)
  setupButton(form.actions, copy('Review release, budget and rates', '查看发行版、预算与费率'), () => {
    openSettings(el('setup-settings-title'))
  })
  const release = setupRelease(form.fields, form.next, installation, draftValues?.release ?? policyDraft?.fields.candidateId ?? '')
  const previousCap = policyDraft?.fields.budgetCap
  const budget = setupInput(form.fields, copy('Shared budget limit (USD)', '共享预算上限（美元）'),
    draftValues?.budget ?? (previousCap === null ? '' : previousCap === undefined ? defaultBudgetUsd : formatUsd(previousCap, 9)))
  budget.inputMode = 'decimal'
  budget.required = false
  function showBudget() {
    const amount = budget.value.trim()
    summary.textContent = amount
      ? copy(`Shared budget limit · $${amount} USD`, `共享预算上限 · ${amount} 美元`)
      : copy('Shared budget · No limit', '共享预算 · 未设上限')
  }
  budget.oninput = showBudget
  showBudget()
  form.fields.append(part('p', copy('This limit covers API usage across all workspaces. Leave the amount blank for no limit.',
    '此上限适用于所有工作区的 API 用量。留空表示不设上限')))
  const modelSettings = document.createElement('details')
  modelSettings.id = 'setup-rates'
  modelSettings.append(part('summary', copy('Model and rates', '模型与费率')))
  form.fields.append(modelSettings, feedback)
  const reviewActions = part('div', '', 'row actions')
  setupButton(reviewActions, copy('Return to budget confirmation', '返回预算确认'), () => {
    setSettingsOpen(false)
    if (form.next.disabled) form.heading.focus()
    else form.next.focus()
  })
  form.element.append(reviewActions)
  const fields = part('div', '', 'field-grid')
  modelSettings.append(fields)
  const table = snapshot.usage.offlinePricing
  const model = setupInput(fields, copy('DeepSeek model ID', 'DeepSeek 模型 ID'), draftValues?.model ?? policyDraft?.model ?? 'deepseek-flash')
  model.pattern = '[a-z0-9.\\-]{1,80}'
  const rate = policyDraft?.fields.rates[model.value] ?? rateDefaults(table, model.value)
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
    setSettingsOpen(true)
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
  return form.heading
}

function setupModel(progress: Setup & { policy: NonNullable<Setup['policy']> }) {
  const { model, fields: policy } = progress.policy
  const checked = progress.probe?.credential && progress.probe.rate
  const form = setupForm(copy('Set up your API key', '设置 API 密钥'),
    checked ? copy('Choose a pack', '选择整合包') : copy('Check API key and rates', '检查密钥与费率'), () => {
      if (credential?.status !== 'configured') return
      if (checked) {
        void run(copy('Open workspaces', '打开工作区'), async () => {
          setup = undefined
          await diagnose()
        }, false).then(() => { el('workspaces-title').focus() })
        return
      }
      void run(copy('Check model', '核对模型'), async () => {
        if (!progress.configured) {
          await send({ action: 'configure', policy })
          setup = { ...progress, configured: true }
        }
        if (!state?.packOptions.length) {
          await loadInventory()
          if (!state?.packOptions.length) return
          await readPolicy()
        }
        const probe = await send({ action: 'probe', model, live: false })
        setup = { ...progress, configured: true, probe }
      }, false)
    })
  form.next.id = 'check-model'
  if (checked) {
    form.fields.append(part('p', progress.probe?.connected
      ? copy('The connection check passed. Its charge appears in proxy usage.', '连接检查通过，费用已计入代理用量')
      : copy('The API key and rates passed the offline check. Testing the connection makes a billable request.',
        '密钥和费率已通过离线检查。测试连接会发出一笔计费请求'), 'ok'))
    if (!progress.probe?.connected) setupButton(form.actions, copy('Test connection (billable)', '测试连接（计费）'), () =>
      void run(copy('Test connection', '测试连接'), async () => {
        setup = { ...progress, probe: await send({ action: 'probe', model, live: true }) }
      }))
  } else {
    form.fields.append(part('p', copy('Use the API key button above to open the system password dialog. The check below uses no API requests.',
      '请通过上方的 API 密钥按钮打开系统密码弹窗。下方的检查不会发出 API 请求')))
    if (!progress.configured) setupButton(form.actions, copy('Back to budget', '返回预算'), () => { setup = {}; controls() })
  }
  return form.heading
}

function showSetup() {
  if (!state) return
  const step = onboardingStep(state, setup)
  const wasHidden = wizard.hidden
  wizard.hidden = !step
  el('setup-settings').hidden = step !== 'policy'
  if (!step) return
  if (step === shownStep && setup === shownSetup && !wasHidden && shownLocale === locale) {
    updateReleaseOptions?.()
    return
  }
  const changedStep = shownStep !== step || wasHidden
  const draftValues = !changedStep && step === 'policy' ? readPolicyForm?.() : undefined
  shownStep = step
  shownSetup = setup
  shownLocale = locale
  updateReleaseOptions = undefined
  readPolicyForm = undefined
  const heading = setup?.policy ? setupModel({ ...setup, policy: setup.policy }) : setupBudget(state, draftValues)
  if (changedStep) heading.focus()
}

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
  pill.textContent = configured ? copy('API key configured', 'API 密钥已配置')
    : credentialFailure() ? copy('API key · Setup required', 'API 密钥 · 待设置') : copy('Checking API key…', '正在检查 API 密钥…')
  pill.setAttribute('aria-label', configured ? copy('API key configured. Update API key', 'API 密钥已配置。更新密钥') : pill.textContent)
  pill.disabled = busy
  const modelCheck = document.querySelector<HTMLButtonElement>('#check-model')
  if (modelCheck) modelCheck.disabled = !configured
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

async function loadInventory() {
  try { render(await refreshSnapshot()) }
  catch (error) { refreshFailed(error) }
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
  const details = packDetails(option, locale)
  const description = document.createElement('span')
  description.append(part('span', option.label))
  for (const detail of [details.task, details.library, details.authorization]) {
    if (detail) description.append(document.createElement('br'), part('small', detail, detail === details.authorization ? 'warn' : ''))
  }
  return description
}

function renderPackOptions(options: readonly PackOption[], selected: readonly string[] = draft().packs) {
  const scenarios = options.filter(option => option.kind === 'scenario')
  const featured = new Set(scenarios.length ? scenarios : options.slice(0, 6))
  cards.clear()
  const featuredCards: HTMLButtonElement[] = []
  const otherCards: HTMLButtonElement[] = []
  for (const option of options) {
    const { id, requiresSeparateAuthorization } = option
    const { title, task } = scenarioCard(option, locale)
    const control = document.createElement('button')
    control.className = 'pack-card'
    control.type = 'button'
    const status = part('span', '', 'badge')
    control.append(part('strong', title), part('small', task), status)
    control.onclick = () => {
      if (!samePacks(draft().packs, [id])) {
        for (const [key, box] of boxes) box.checked = key === id
        changePacks()
      }
      const saved = state?.instances.find(row => row.id === current)
      if (saved && state?.running.includes(saved.id) && !samePacks(saved.packs, [id])) {
        openSettings(el('switch-title'))
      }
    }
    cards.set(id, { button: control, status, needsAuthorization: requiresSeparateAuthorization })
    if (featured.has(option)) featuredCards.push(control)
    else otherCards.push(control)
  }
  el('scenario-cards').replaceChildren(...featuredCards)
  el('pack-cards').replaceChildren(...otherCards)
  morePacks.hidden = !otherCards.length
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
    editor.append(group)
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
  policyConflict = false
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
  if (!busy) {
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
  if (operationCard(tracked.operation, locale).active) {
    setTimeout(() => void watchSwitch(id, tracked), 1_000)
  } else if (!busy) {
    await run(copy('Refresh instance', '刷新实例'), async () => {
      if (!state) return
      try { render(await pollSnapshot(state)) }
      catch (error) { refreshFailed(error); return }
      if (current === id && (tracked.operation.state === 'completed'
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
  if (!settingsDrawer.hidden && !el('switch-preview').hidden) el('preview-title').focus()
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
  if (settingsDrawer.hidden) return
  if (!el('switch-preview').hidden) button('confirm-switch').focus()
  else if (!el('switch-operation').hidden) el('switch-operation').focus()
}

function newWorkspace() {
  return run(copy('New workspace', '新建工作区'), async () => { load(null); await diagnose() }, false)
}

button('new').onclick = newWorkspace
workspaceSelect.onchange = () => {
  const id = workspaceSelect.value
  if (!id) return newWorkspace()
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
  const action = recover ? copy('Restore GeoAI workspace', '恢复 GeoAI 工作区') : copy('Start workbench', '启动工作台')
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
    lastStarted = row.id
  })
}
button('start').onclick = () => launchWorkbench(false)
button('recover-geoai').onclick = () => launchWorkbench(true)
button('stop').onclick = () => run(copy('Stop workbench', '停止工作台'), async () => {
  if (current) await send({ action: 'stop', id: current })
})
mode.onchange = engine.onchange = changePacks
button('doctor').onclick = checkEnvironment
button('credential-init').onclick = () => run(copy('Set API key', '设置 API 密钥'), async () => {
  credentialFeedback = undefined
  try {
    credential = await send({ action: 'init-credential' })
    if (credential.status === 'configured') await diagnose()
  } catch (error) {
    if (error === 'CREDENTIAL_PROMPT_CANCELLED' || credential?.status === 'configured') throw error
    credentialFeedback = { error }
  }
}, false)

language.onchange = () => {
  locale = launcherLocale(language.value)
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

async function refresh() {
  await loadInventory()
  await readCredential()
  if (!savedPolicy && state?.packOptions.length) await readPolicy()
  await diagnose()
}

button('refresh').onclick = () => run(copy('Refresh launcher', '刷新启动器'), refresh, false)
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

/** Single-window instance editor. Live snapshots refresh runtime state without overwriting drafts. */
import { authorize, credentialCard, developerNotice, doctorCard, groups, initialPolicy, installStatus, invalid, launcherLocale,
  launcherMessage, onboardingStep,
  operationCard, packDetails, policyCard, policyFields, policyUpdate, pollOperation, pollSnapshot, previewCard, rateDefaults,
  refreshSnapshot, releaseOption, restartNotice, samePacks, send, startPlan, statusPollMs, usageCard,
  type Credential, type Doctor, type Instance, type Mode, type PackOption, type SavedPolicy, type Setup, type Snapshot,
  type SwitchOperation, type SwitchPreview } from './model.ts'

const locale = launcherLocale(navigator.language || document.documentElement.lang)
const copy = (en: string, zh: string) => locale === 'en' ? en : zh
const message = (error: unknown) => launcherMessage(error, locale)

// The HTML shell supplies Chinese copy before the renderer starts.
const englishShell: Readonly<Record<string, string>> = {
  本地实例: 'Local instances',
  '＋ 新建': '+ New instance',
  刷新安装与整合包: 'Refresh installation and packs',
  '每个实例使用独立的工作区和主目录。退出启动器会停止全部实例。':
    'Each instance has its own workspace and home directory. Quitting the launcher stops all instances.',
  'GIS 工作台': 'GIS workbench',
  新建实例: 'New instance',
  删除: 'Delete',
  创建实例: 'Create instance',
  启动工作台: 'Start workbench',
  停止工作台: 'Stop workbench',
  首次运行检查: 'First-run check',
  私有安装: 'Private installation',
  运行环境: 'Runtime environment',
  查看环境体检: 'View environment check',
  系统凭据: 'System credential',
  设置系统凭据: 'Set system credential',
  '实例 ID': 'Instance ID',
  运行模式: 'Runtime mode',
  容器引擎: 'Container engine',
  '环境体检 · Doctor v2': 'Environment check',
  重新检查: 'Check again',
  代理用量: 'Proxy usage',
  '全部实例 · WAL': 'All instances',
  启动器策略: 'Launcher policy',
  '保存后须退出并重新打开启动器。现有模型费率和共享预算随策略保留。':
    'Quit and reopen the launcher after saving. Existing model rates and the shared budget stay in the policy.',
  已保存的模型费率: 'Saved model rates',
  重新载入策略: 'Reload policy',
  保存策略: 'Save policy',
  场景与整合包: 'Scenarios and packs',
  保存并验签: 'Save and verify',
  场景预设: 'Scenario preset',
  高级整合包组合: 'Advanced pack selection',
  预览切换: 'Preview pack switch',
  整合包切换预览: 'Pack switch preview',
  确认切换: 'Confirm switch',
  取消: 'Cancel',
  确认: 'Confirm',
}

document.documentElement.lang = locale === 'en' ? 'en' : 'zh-CN'
if (locale === 'en') {
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const original = node.textContent ?? ''
    const key = original.trim()
    const translation = Object.hasOwn(englishShell, key) ? englishShell[key] : undefined
    if (translation) node.textContent = original.replace(key, translation)
  }
}

function el(id: string) {
  const element = document.getElementById(id)
  if (!element) throw new Error('Missing launcher element ' + id)
  return element
}
const button = (id: string) => el(id) as HTMLButtonElement
const input = el('id') as HTMLInputElement
const mode = el('mode') as HTMLSelectElement
el('instances').setAttribute('aria-label', copy('Local instances', '本地实例'))
input.placeholder = copy('For example, city-map', '例如 city-map')
const nativeOption = mode.querySelector('option[value="native"]')
if (nativeOption) nativeOption.textContent = copy('Native Linux', 'Linux 原生')
el('policy-badge').textContent = copy('Restart launcher to apply', '重启启动器后生效')
const engine = el('engine') as HTMLSelectElement
const settings = el('settings') as HTMLFieldSetElement
const editor = el('packs') as HTMLFieldSetElement
const scenario = el('scenario') as HTMLSelectElement
const advanced = el('advanced-packs') as HTMLDetailsElement
const policyForm = el('policy-form') as HTMLFormElement
const policyInputs = el('policy-fields') as HTMLFieldSetElement
const wizard = document.createElement('section')
const wizardFields = document.createElement('fieldset')
const restart = document.createElement('section')
wizard.hidden = restart.hidden = true
restart.className = 'warn'
restart.setAttribute('role', 'alert')
wizard.append(wizardFields)
el('error').before(restart)
el('onboarding').after(wizard)
const boxes = new Map<string, HTMLInputElement>()
let state: Snapshot | undefined
let setup: Setup | undefined
let policyDraft: Setup['policy']
let shownStep: ReturnType<typeof onboardingStep> = null
let shownSetup: Setup | undefined
let updateReleaseOptions: (() => void) | undefined
let current: string | null = null
let diagnosis: Doctor | undefined
let diagnosisError = ''
let credential: Credential | undefined
let credentialFeedback = ''
let savedPolicy: SavedPolicy | undefined
let policyConflict = false
let preview: SwitchPreview | undefined
type TrackedSwitch = { operation: SwitchOperation; feedback: string; windowWarning?: string }
const switches = new Map<string, TrackedSwitch>()
const uncertainSwitches = new Set<string>()
let busy = false
let stale = false
let verified = ''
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
  return {
    id: current ?? input.value.trim(), mode: mode.value as Mode, engine: engine.value as Instance['engine'],
    packs: [...boxes].filter(([, box]) => box.checked).map(([id]) => id),
  }
}

function load(id: string | null) {
  const row = state?.instances.find(item => item.id === id)
  current = row?.id ?? null
  input.value = ''
  mode.value = row?.mode ?? defaultMode()
  engine.value = row?.engine ?? 'docker'
  const options = state?.packOptions ?? []
  const first = options.find(pack => pack.id === 'gis-pack-vector-data') ?? options.find(pack => pack.kind === 'core') ?? options.at(0)
  const choices = row?.packs ?? (first ? [first.id] : [])
  for (const [key, box] of boxes) box.checked = choices.includes(key)
  preview = undefined
  advanced.open = !options.some(option => option.kind === 'scenario')
  verified = ''
}

function controls() {
  const notice = state ? restartNotice(state.usage, locale) : ''
  if (restart.textContent !== notice) restart.textContent = notice
  restart.hidden = !notice
  showSetup()
  const switching = [...switches.values()].some(({ operation }) => operationCard(operation, locale).active)
  const locked = busy || stale || switching || !state || !wizard.hidden
  wizardFields.disabled = busy || stale || Boolean(notice)
  const running = current !== null && state?.running.includes(current)
  const failed = current !== null && state?.cleanupFailed.includes(current)
  const saved = state?.instances.find(item => item.id === current)
  const unknown = saved?.packs.filter(id => !boxes.has(id)) ?? []
  const tracked = current ? switches.get(current) : undefined
  const recovery = Boolean(tracked && operationCard(tracked.operation, locale).recovery)
  const uncertain = current !== null && uncertainSwitches.has(current)
  const blocked = Boolean(locked || failed || uncertain || unknown.length)
  const frozen = blocked || recovery
  const row = draft()
  const { packs } = row
  const changedPacks = Boolean(saved && !samePacks(packs, saved.packs))
  const start = startPlan(saved, row, tracked?.operation)
  el('name').textContent = current ?? copy('New instance', '新建实例')
  el('idField').hidden = current !== null
  el('engineField').hidden = mode.value !== 'oci'
  settings.disabled = frozen || Boolean(running)
  editor.disabled = frozen
  scenario.disabled = frozen || scenario.options.length < 2
  const options = state?.packOptions ?? []
  const selectedScenario = packs.length === 1 ? options.find(pack => pack.kind === 'scenario' && pack.id === packs[0]) : undefined
  scenario.value = selectedScenario?.id ?? ''
  const details = selectedScenario && packDetails(selectedScenario, locale)
  el('scenario-detail').textContent = [details?.task, details?.library].filter(Boolean).join(' ')
  const problem = invalid(packs, options)
  el('count').textContent = copy('Selected ', '已选 ') + String(packs.length)
  el('verification').textContent = failed ? message('CHECK_CLEANUP_LOG')
    : unknown.length ? copy('Some packs cannot be edited. Review the installed packs · ', '存在无法编辑的整合包，请核对已安装的整合包 · ')
      + unknown.join(copy(', ', '、'))
      : problem === 'DEVELOPER_GRANT_REQUIRED' ? message('PACKS_MUTUALLY_EXCLUSIVE')
        : verified || copy('Shared foundations are included automatically. Launch verifies the packs again and requires fresh development authorization.', '共享底层自动包含。启动时重新验签，开发权限仅当次有效。')
  button('new').disabled = locked
  button('refresh').disabled = busy
  button('doctor').disabled = busy
  button('save').textContent = current ? copy('Save', '保存') : copy('Create instance', '创建实例')
  button('save').hidden = Boolean(running)
  button('save').disabled = frozen || Boolean(problem)
  button('delete').hidden = !current || Boolean(running)
  button('delete').disabled = locked || Boolean(failed) || recovery || uncertain
  button('verify').hidden = !current || Boolean(running)
  button('start').hidden = !current || Boolean(running)
  button('start').textContent = start?.recovery ? copy('Authorize again and start previous development pack', '重新授权并启动原开发包')
    : start?.save ? copy('Save and start', '保存并启动') : copy('Start workbench', '启动工作台')
  button('verify').disabled = frozen || Boolean(problem)
  button('start').disabled = blocked || Boolean(notice) || !start || Boolean(invalid(start.row.packs, options))
  button('stop').hidden = !running
  button('stop').disabled = locked || recovery || uncertain
  el('switch-actions').hidden = !running || recovery || uncertain
  button('preview-switch').disabled = frozen || !changedPacks || problem === 'INVALID_SETTINGS' || Boolean(notice)
  el('switch-preview').hidden = !preview || !running
  button('confirm-switch').disabled = button('preview-switch').disabled || !preview?.allowed || Boolean(problem)
  button('policy-reload').disabled = busy
  policyInputs.disabled = busy || switching || !savedPolicy
  button('policy-save').disabled = stale || policyInputs.disabled || policyConflict
  el('policy-editor').hidden = !state?.packOptions.length || !wizard.hidden
  el('policy-badge').hidden = savedPolicy?.effectScope !== 'launcher-restart' && !notice
  renderOnboarding()
  renderOperation(tracked, uncertain)
  for (const item of el('instances').querySelectorAll('button')) item.disabled = locked
}

function renderHealth() {
  if (diagnosis) {
    const card = doctorCard(diagnosis, draft().engine, locale)
    el('doctor-status').textContent = card.statusLabel + ' · ' + copy('View environment check', '查看环境体检')
    const capabilities = part('ul', '', 'capabilities')
    for (const tier of card.capabilities) {
      const item = part('li', '')
      item.append(part('span', tier.label), part('span', tier.statusLabel,
        'badge ' + (tier.status === 'ready' ? 'ok' : 'warn')))
      if (tier.remediation) item.append(part('p', tier.remediation))
      capabilities.append(item)
    }
    el('health').replaceChildren(part('strong', card.statusLabel, card.ready && !card.degraded ? 'ok' : 'warn'),
      part('p', card.detail), ...card.issues.map((issue) => {
        const entry = part('div', '', 'hint')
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
    el('doctor-status').textContent = diagnosisError ? copy('Environment check failed · View recovery steps', '体检失败 · 查看处理方法') : copy('View environment check', '查看环境体检')
    el('health').textContent = diagnosisError || copy('Waiting for the environment check', '等待体检结果')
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
  el('usage').replaceChildren(metrics, part('p', card.budget), ...card.warnings.map(text => part('div', text, 'warn')))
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
    const choices = draft().packs
    renderPackOptions(next.packOptions)
    if (!previous?.packOptions.length) load(next.selected)
    else for (const [id, box] of boxes) box.checked = choices.includes(id)
    preview = undefined
  } else if (!setup && !wizard.hidden) load(next.selected)
  if (current && !next.instances.some(row => row.id === current)) load(null)
  const nav = el('instances')
  const items = next.instances.map(({ id }) => {
    const item = document.createElement('button')
    item.setAttribute('aria-current', String(id === current))
    item.append(part('span', id))
    if (next.running.includes(id)) item.append(part('small', copy('Running', '运行中'), 'ok'))
    if (next.cleanupFailed.includes(id)) item.append(part('small', copy('Cleanup unconfirmed', '清理失败'), 'warn'))
    item.onclick = () => run(copy('Select instance', '切换实例'), async () => {
      await send({ action: 'select', id })
      load(id)
      await diagnose()
    })
    return item
  })
  if (!items.length) nav.replaceChildren(part('p', copy('No instances', '暂无实例')))
  else if (nav.children.length !== items.length || items.some((item, i) => !item.isEqualNode(nav.children[i]))) {
    nav.replaceChildren(...items)
  }
  renderUsage()
  controls()
}

function setupForm(title: string, submit: string, onSubmit: () => void) {
  const form = document.createElement('form')
  const heading = part('h2', title)
  heading.tabIndex = -1
  wizardFields.replaceChildren(heading, form)
  const fields = part('div', '', 'group')
  const actions = part('div', '', 'row')
  const next = document.createElement('button')
  next.type = 'submit'
  next.className = 'primary'
  next.textContent = submit
  actions.append(next)
  form.append(fields, actions)
  form.onsubmit = (event) => { event.preventDefault(); onSubmit() }
  return { fields, actions, heading, next }
}

function setupInput(fields: HTMLElement, title: string, value = '', type = 'text') {
  const label = part('label', title)
  const field = document.createElement('input')
  label.style.flexWrap = 'wrap'
  field.style.width = '100%'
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

function setupRelease(fields: HTMLElement, submit: HTMLButtonElement) {
  const label = part('label', copy('Verified release', '已验签的发行版'))
  const select = document.createElement('select')
  label.style.gridColumn = '1 / -1'
  label.style.flexWrap = 'wrap'
  select.style.width = '100%'
  select.required = true
  label.append(select)
  fields.append(label)
  let lastOptions: Snapshot['releaseCandidates'] | undefined
  updateReleaseOptions = () => {
    const candidates = state?.releaseCandidates ?? []
    if (lastOptions === candidates) return
    lastOptions = candidates
    const selected = select.value || policyDraft?.fields.candidateId || ''
    const options = candidates.map((candidate) => {
      const { value, label } = releaseOption(candidate, locale)
      return new Option(label, value)
    })
    select.replaceChildren(new Option(candidates.length ? copy('Select a release', '请选择发行版') : copy('No verified release found', '未找到已验签的发行版'), ''), ...options)
    select.value = options.some(option => option.value === selected) ? selected : ''
    submit.disabled = candidates.length === 0
  }
  updateReleaseOptions()
  return select
}

function showSetup() {
  if (!state) return
  const step = onboardingStep(state, setup)
  const wasHidden = wizard.hidden
  wizard.hidden = !step
  for (const element of [document.querySelector('main > header'), settings, editor.closest('section')]) {
    if (element instanceof HTMLElement) element.hidden = Boolean(step)
  }
  if (!step) return
  if (step === shownStep && setup === shownSetup && !wasHidden) {
    updateReleaseOptions?.()
    return
  }
  const changedStep = shownStep !== step || wasHidden
  shownStep = step
  shownSetup = setup
  updateReleaseOptions = undefined
  const { fields, actions, heading } = (() => {
    if (step === 'policy') {
      const form = setupForm(copy('First-run setup · Policy and budget', '首次设置 · 策略与预算'), copy('Continue to credential check', '继续到凭据检查'), () => {
        if (!state) return
        try {
          const fields = initialPolicy(state, { release: release.value, model: model.value,
            rate: { context: context.valueAsNumber, input: rateIn.valueAsNumber, output: rateOut.valueAsNumber },
            budgetCap: budget.value ? budget.valueAsNumber : null, confirmed: confirm.checked })
          policyDraft = { model: model.value, fields }
          setup = { policy: policyDraft }
          el('error').textContent = ''
          controls()
        } catch (error) {
          report(copy('Review policy', '核对策略'), error)
        }
      })
      const release = setupRelease(form.fields, form.next)
      const table = state.usage.offlinePricing
      const model = setupInput(form.fields, copy('DeepSeek model ID', 'DeepSeek 模型 ID'), policyDraft?.model ?? 'deepseek-flash')
      model.pattern = '[a-z0-9.\\-]{1,80}'
      const rateHint = part('p', '', 'hint')
      form.fields.append(rateHint)
      const rate = policyDraft?.fields.rates[policyDraft.model] ?? rateDefaults(table, model.value)
      const context = setupInput(form.fields, copy('Context limit (tokens)', '上下文上限（Token）'), String(rate?.context ?? ''), 'number')
      const rateIn = setupInput(form.fields, copy('Input rate (billionths of a currency unit per token)', '输入费率（十亿分之一货币单位 / Token）'), String(rate?.input ?? ''), 'number')
      const rateOut = setupInput(form.fields, copy('Output rate (billionths of a currency unit per token)', '输出费率（十亿分之一货币单位 / Token）'), String(rate?.output ?? ''), 'number')
      const budget = setupInput(form.fields, copy('Shared budget cap (blank for no cap)', '共享预算上限（留空表示不限额）'), String(policyDraft?.fields.budgetCap ?? ''), 'number')
      for (const field of [context, rateIn, rateOut, budget]) {
        field.min = field === budget ? '0' : '1'
        field.max = String(Number.MAX_SAFE_INTEGER)
      }
      budget.required = false
      const confirmation = part('label', copy('I have reviewed and confirm the context limit and rates for this model', '我已核对并确认此模型的上下文上限和费率'))
      confirmation.style.gridColumn = '1 / -1'
      const confirm = document.createElement('input')
      confirm.type = 'checkbox'
      confirmation.prepend(confirm)
      form.fields.append(confirmation)
      function showRateHint(known: boolean) {
        rateHint.textContent = known ? copy('Offline rate table v', '离线费率表 v') + String(table?.version) + copy(' · USD. Adjust these to match your rates.', ' · USD，可按实际费率修改')
          : copy('Enter and confirm the context limit and rates for this unlisted model.', '离线表没有此模型的费率，请填写并确认上下文上限和费率')
        confirmation.hidden = known
        confirm.required = !known
        confirm.checked = false
      }
      showRateHint(Boolean(rateDefaults(table, model.value)))
      model.oninput = () => {
        const defaults = rateDefaults(table, model.value)
        context.value = String(defaults?.context ?? '')
        rateIn.value = String(defaults?.input ?? '')
        rateOut.value = String(defaults?.output ?? '')
        showRateHint(Boolean(defaults))
      }
      for (const field of [context, rateIn, rateOut]) field.oninput = () => { confirm.checked = false }
      return form
    }
    if (step === 'model' && setup?.policy) {
      const progress = setup
      const { model, fields: policy } = setup.policy
      const checked = progress.probe?.credential && progress.probe.rate
      const form = setupForm(copy('First-run setup · Model credential', '首次设置 · 模型凭据'), checked ? copy('Continue to workspace', '继续到工作区') : copy('Save policy and check offline', '保存策略并离线检查'), () => {
        if (checked) {
          setup = { ...progress, modelComplete: true }
          controls()
          return
        }
        if (credential?.status !== 'configured') return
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
      form.fields.append(part('p', copy('Set the system credential above, then check the credential and model rates offline.', '请通过上方的系统弹窗设置凭据，再离线检查凭据与模型费率。')))
      form.next.id = 'check-model'
      if (checked) {
        form.fields.append(part('p', progress.probe?.connected ? copy('The model connection check passed. The charge appears in proxy usage.', '模型连通检查通过，费用已计入代理用量。')
          : copy('The credential and rates passed the offline check. The optional connection check makes a billable request and uses the shared budget.', '凭据和费率已通过离线检查。可选的连通探测会发出一笔计费请求，并占用预算。'), 'ok'))
        if (!progress.probe?.connected) setupButton(form.actions, copy('Test connection (billable)', '探测连接（计费）'), () => void run(copy('Test connection', '探测连接'), async () => {
          setup = { ...progress, probe: await send({ action: 'probe', model, live: true }) }
        }))
      } else if (!progress.configured) setupButton(form.actions, copy('Back to policy', '返回策略'), () => { setup = {}; controls() })
      return form
    }
    if (step === 'workspace') {
      const form = setupForm(copy('First-run setup · Workspace', '首次设置 · 工作区'), copy('Continue to scenarios', '继续到场景预设'), () => {
        if (state?.instances.some(row => row.id === id.value)) {
          report(copy('Select workspace', '选择工作区'), 'DUPLICATE_ID')
          return
        }
        setup = { ...setup, workspace: { id: id.value, mode: platform.value as Mode,
          engine: runtime.value as Instance['engine'] } }
        controls()
      })
      form.fields.append(part('p', copy('Enter an instance ID. The launcher creates a separate workspace for it.', '输入实例 ID，启动器会为此实例创建独立工作区。')))
      const id = setupInput(form.fields, copy('Instance ID', '实例 ID'), 'first-map')
      id.pattern = '(?!(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$)[a-z0-9][a-z0-9_\\-]{0,62}'
      const platform = mode.cloneNode(true) as HTMLSelectElement
      platform.removeAttribute('id')
      platform.value = mode.value
      const runtime = engine.cloneNode(true) as HTMLSelectElement
      runtime.removeAttribute('id')
      runtime.value = engine.value
      const platformLabel = part('label', copy('Runtime mode', '运行模式'))
      const runtimeLabel = part('label', copy('Container engine', '容器引擎'))
      platformLabel.append(platform)
      runtimeLabel.append(runtime)
      runtimeLabel.hidden = platform.value !== 'oci'
      const checkWorkspace = () => {
        mode.value = platform.value
        engine.value = runtime.value
        runtimeLabel.hidden = platform.value !== 'oci'
        void run(copy('Check environment', '体检'), diagnose, false)
      }
      platform.onchange = checkWorkspace
      runtime.onchange = checkWorkspace
      form.fields.append(platformLabel, runtimeLabel)
      return form
    }
    const workspace = setup?.workspace
    const choices = state.packOptions.filter(pack => pack.kind === 'scenario')
    const form = setupForm(copy('First-run setup · Scenario preset', '首次设置 · 场景预设'), choices.length ? copy('Create workspace', '创建工作区') : copy('Open instance editor', '打开实例编辑器'), () => {
      if (!choices.length) { setup = undefined; controls(); return }
      const selected = form.fields.querySelector<HTMLInputElement>('input:checked')
      if (!workspace || !selected) return
      void run(copy('Create workspace', '创建工作区'), async () => {
        await send({ action: 'create', ...workspace, packs: [selected.value] })
        setup = undefined
        await send({ action: 'select', id: workspace.id })
      }).then(() => { if (current === workspace.id) void run(copy('Check environment', '体检'), diagnose) })
    })
    form.fields.append(part('p', developerNotice(locale), 'warn'))
    if (!choices.length) form.fields.append(part('p', copy('This release has no scenario presets. Choose from installed packs in the instance editor.', '此发行版没有可用的场景预设。可在实例编辑器中选择已安装的整合包。')))
    for (const [index, option] of choices.entries()) {
      const choice = document.createElement('input')
      choice.type = 'radio'
      choice.name = 'scenario'
      choice.value = option.id
      choice.checked = index === 0
      const label = document.createElement('label')
      const display = groups([option], locale)[0].packs[0]
      label.append(choice, packLabel(display))
      form.fields.append(label)
    }
    return form
  })()
  fields.style.marginBlock = '12px'
  for (const note of fields.querySelectorAll('p')) note.style.gridColumn = '1 / -1'
  actions.style.justifyContent = 'flex-end'
  if (changedStep) heading.focus()
}

function renderOnboarding() {
  const configured = Boolean(state?.packOptions.length)
  el('onboarding').hidden = configured && wizard.hidden && credential?.status === 'configured' && !credentialFeedback
  el('onboarding-title').textContent = wizard.hidden && configured ? copy('Startup check', '启动检查') : copy('First-run check', '首次运行检查')
  const installed = Boolean(configured || state?.releaseCandidates.length)
  const install = el('install-status')
  install.className = installed ? 'ok' : 'warn'
  install.textContent = installStatus(stale && !state ? 'failed' : installed ? 'ready' : state ? 'missing' : 'pending', locale)
  const status = el('credential-status')
  const card = credentialCard(credential, locale)
  status.className = card.configured && !credentialFeedback ? 'ok' : 'warn'
  status.textContent = [credential && card.store + ' · ' + card.status, card.remediation, credentialFeedback]
    .filter(Boolean).join(' ') || copy('Waiting for the system credential check.', '等待系统凭据检查。')
  button('credential-init').textContent = card.button
  button('credential-init').disabled = busy
  const modelCheck = document.querySelector<HTMLButtonElement>('#check-model')
  if (modelCheck) modelCheck.disabled = !card.configured
}

async function readCredential() {
  credentialFeedback = ''
  try { credential = await send({ action: 'credential-status' }) }
  catch (error) {
    credential = undefined
    credentialFeedback = message(error)
  }
}

async function diagnose() {
  diagnosis = undefined
  diagnosisError = ''
  renderHealth()
  const selection = draft()
  try {
    diagnosis = await send({ action: 'gis-doctor', mode: selection.mode, engine: selection.engine, packs: selection.packs })
  } catch (error) {
    diagnosisError = message(error)
  }
  renderHealth()
}

function report(action: string, error: unknown) {
  el('error').textContent = action + copy(' failed · ', '失败 · ') + message(error)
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
    await send({ action: 'select', id: row.id })
    current = row.id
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

function renderPackOptions(options: readonly PackOption[]) {
  const custom = new Option(copy('Custom selection', '自定义组合'), '')
  custom.disabled = true
  scenario.replaceChildren(custom, ...groups(options, locale).flatMap(({ packs }) =>
    packs.filter(option => option.kind === 'scenario').map(option => new Option(option.label, option.id))))
  boxes.clear()
  editor.replaceChildren()
  for (const { title, packs } of groups(options, locale)) {
    const group = part('div', '', 'group')
    group.append(part('h3', title))
    for (const option of packs) {
      const { id } = option
      const choice = document.createElement('label')
      const box = document.createElement('input')
      box.type = 'checkbox'
      box.value = id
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
  verified = ''
  controls()
}

scenario.onchange = () => {
  for (const [id, box] of boxes) box.checked = id === scenario.value
  changePacks()
}

function policyEditor(key: keyof typeof policyFields) {
  const { label: [en, zh], default: fallback, min, max } = policyFields[key]
  const field = setupInput(policyInputs, copy(en, zh), '', 'number')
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
      showPolicy(await send(policyUpdate(policy, values)))
      el('policy-feedback').textContent = copy('Policy saved. Quit and reopen the launcher to apply the changes.', '策略已保存。请退出并重新打开启动器以应用更改。')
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
        || tracked.operation.reason === 'DEVELOPER_GRANT_REQUIRED')) load(id)
    }, false)
  }
}

button('preview-switch').onclick = () => run(copy('Preview pack switch', '预览切换'), async () => {
  preview = undefined
  const { id, packs } = draft()
  const dev = packs.includes('gis-pack-geoai-dev') && !packs.includes('gis-pack-workbench-all')
  if (dev && !await confirmOnce(copy('Authorize this preview?', '授权本次预览？'), copy('This verifies and previews the GeoAI development pack. Confirming the switch requires a new authorization.', '只校验并预览 GeoAI 开发包。确认切换时需再次授权。'))) return
  showPreview(await send({ action: 'preview-pack-switch', id, packs, authorizeGeoaiDev: dev }))
}, false)

button('confirm-switch').onclick = () => run(copy('Confirm pack switch', '提交切换'), async () => {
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

button('new').onclick = () => run(copy('New instance', '新建实例'), async () => { load(null); await diagnose() })
button('save').onclick = () => run(copy('Save instance', '保存实例'), () => save(draft()))
button('delete').onclick = () => run(copy('Delete instance', '删除实例'), async () => {
  if (current && await confirmOnce(copy(`Delete ${current}?`, `删除 ${current}？`),
    copy('This permanently deletes the instance workspace, home directory and logs.', '将永久删除此实例的工作区、主目录和日志。'))) {
    await send({ action: 'delete', id: current })
    load(null)
    await diagnose()
  }
})
for (const action of ['verify', 'start'] as const) {
  const verb = action === 'verify' ? copy('Verify signature', '验签') : copy('Start workbench', '启动')
  button(action).onclick = () => run(verb, async () => {
    const plan = action === 'start'
      ? startPlan(state?.instances.find(item => item.id === current), draft(), current ? switches.get(current)?.operation : undefined)
      : { row: draft(), save: true, recovery: false }
    if (!plan) return
    const { row } = plan
    const request = await authorize(action, row, state?.packOptions ?? [], () => confirmOnce(
      action === 'verify' ? copy('Authorize this verification?', '授权本次验签？') : copy('Authorize this launch?', '授权本次启动？'),
      copy(`${row.id} will use the GeoAI development pack. This authorization applies only to this operation.`,
        `${row.id} 将使用 GeoAI 开发包。授权只对本次操作有效，不随实例保存。`)))
    if (!request) return
    verified = ''
    if (plan.save) await save(row)
    const result = await send(request)
    if (plan.recovery) switches.delete(row.id)
    verified = result.digest ? copy('Signature verified · SHA-256 ', '已验签 · SHA-256 ') + result.digest
      : copy('The workbench started from verified packs.', '本次启动已通过验签')
  })
}
button('stop').onclick = () => run(copy('Stop workbench', '停止'), async () => {
  if (current) await send({ action: 'stop', id: current })
})
mode.onchange = engine.onchange = () => { changePacks(); void run(copy('Check environment', '体检'), diagnose, false) }
button('doctor').onclick = () => run(copy('Check environment', '体检'), diagnose, false)
button('credential-init').onclick = () => run(copy('Set system credential', '系统凭据设置'), async () => {
  credentialFeedback = ''
  try {
    credential = await send({ action: 'init-credential' })
    if (credential.status === 'configured') await diagnose()
  } catch (error) {
    credentialFeedback = message(error)
  }
}, false)

async function refresh() {
  await loadInventory()
  await readCredential()
  if (!savedPolicy && state?.packOptions.length) await readPolicy()
  await diagnose()
}

button('refresh').onclick = () => run(copy('Refresh installation and packs', '刷新安装与整合包'), refresh, false)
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

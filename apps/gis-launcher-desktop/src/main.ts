/** Single-window instance editor. Live snapshots refresh runtime state without overwriting drafts. */
import { authorize, developerNotice, doctorCard, groups, initialPolicy, invalid, launcherMessage, onboardingStep, packDetails,
  pollDelay, rateDefaults, releaseValue, restartNotice, send, usageCard,
  type Doctor, type Instance, type Mode, type PackOption, type ReleaseCandidate, type Setup, type Snapshot } from './model.ts'

function el(id: string) {
  const element = document.getElementById(id)
  if (!element) throw new Error('Missing launcher element ' + id)
  return element
}
const button = (id: string) => el(id) as HTMLButtonElement
const input = el('id') as HTMLInputElement
const mode = el('mode') as HTMLSelectElement
const engine = el('engine') as HTMLSelectElement
const settings = el('settings') as HTMLFieldSetElement
const editor = el('packs') as HTMLFieldSetElement
const wizard = document.createElement('section')
const wizardFields = document.createElement('fieldset')
const restart = document.createElement('section')
wizard.hidden = restart.hidden = true
restart.className = 'warn'
restart.setAttribute('role', 'alert')
wizard.append(wizardFields)
el('error').before(restart)
el('progress').after(wizard)
const boxes = new Map<string, HTMLInputElement>()
let state: Snapshot | undefined
let setup: Setup | undefined
let policyDraft: Setup['policy']
let shownStep: ReturnType<typeof onboardingStep> = null
let shownSetup: Setup | undefined
let updateReleaseOptions: (() => void) | undefined
let current: string | null = null
let diagnosis: Doctor | undefined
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
  verified = ''
}

function controls() {
  const notice = state ? restartNotice(state.usage) : ''
  if (restart.textContent !== notice) restart.textContent = notice
  restart.hidden = !notice
  showSetup()
  const locked = busy || stale || !state || !wizard.hidden
  wizardFields.disabled = busy || stale || Boolean(notice)
  const running = current !== null && state?.running.includes(current)
  const failed = current !== null && state?.cleanupFailed.includes(current)
  const saved = state?.instances.find(item => item.id === current)
  const unknown = saved?.packs.filter(id => !boxes.has(id)) ?? []
  const frozen = Boolean(locked || running || failed || unknown.length)
  const row = draft()
  const { packs } = row
  const dirty = saved && (row.mode !== saved.mode || row.engine !== saved.engine
    || packs.length !== saved.packs.length || packs.some(id => !saved.packs.includes(id)))
  el('name').textContent = current ?? '新建实例'
  el('idField').hidden = current !== null
  el('engineField').hidden = mode.value !== 'oci'
  settings.disabled = frozen
  editor.disabled = frozen
  const options = state?.packOptions ?? []
  const selectedOptions = options.filter(pack => packs.includes(pack.id))
  for (const pack of options) {
    const box = boxes.get(pack.id)
    if (!box) continue
    box.disabled = !box.checked && selectedOptions.some(other => (pack.kind === 'flagship' && other.requiresSeparateAuthorization)
      || (pack.requiresSeparateAuthorization && other.kind === 'flagship'))
  }
  el('count').textContent = '已选 ' + String(packs.length)
  el('verification').textContent = failed ? launcherMessage('CHECK_CLEANUP_LOG')
    : unknown.length ? '存在无法编辑的整合包，请在核心中核对 · ' + unknown.join('、')
      : verified || '共享底层自动包含。启动时重新验签，开发权限仅当次有效。'
  button('new').disabled = locked
  button('doctor').disabled = busy
  button('save').textContent = current ? '保存' : '创建实例'
  button('save').hidden = Boolean(running)
  button('save').disabled = frozen || !packs.length
  button('delete').hidden = !current || Boolean(running)
  button('delete').disabled = locked || Boolean(failed)
  button('verify').hidden = !current || Boolean(running)
  button('start').hidden = !current || Boolean(running)
  button('start').textContent = dirty ? '保存并启动' : '启动工作台'
  button('verify').disabled = frozen || Boolean(invalid(packs, options))
  button('start').disabled = button('verify').disabled || Boolean(notice)
  button('stop').hidden = !running
  button('stop').disabled = locked
  for (const item of el('instances').querySelectorAll('button')) item.disabled = locked
}

function cards() {
  if (diagnosis && diagnosis.mode === mode.value) {
    const card = doctorCard(diagnosis, draft().engine)
    const health = card.ready ? card.degraded ? '环境就绪 · 可选功能受限' : '环境就绪' : '必需依赖未就绪'
    el('health').replaceChildren(part('strong', health, card.ready && !card.degraded ? 'ok' : 'warn'),
      part('p', card.detail), ...card.issues.map((issue) => {
        const entry = part('div', '', 'hint')
        entry.append(part('p', (issue.required ? '必需' : '可选') + ' · ' + issue.name + ' · ' + issue.hint))
        for (const { label, command } of issue.remediation) {
          const line = part('div', '', 'row')
          const code = part('code', command)
          const copy = document.createElement('button')
          copy.textContent = '复制'
          copy.setAttribute('aria-label', '复制命令 · ' + label)
          copy.onclick = async () => {
            try {
              await navigator.clipboard.writeText(command)
              copy.textContent = '已复制'
            } catch (_error) {
              const selection = window.getSelection()
              const range = document.createRange()
              range.selectNodeContents(code)
              selection?.removeAllRanges()
              selection?.addRange(range)
              copy.textContent = '请手动复制'
            }
          }
          line.append(part('small', label), code, copy)
          entry.append(line)
        }
        return entry
      }))
  } else el('health').textContent = '等待体检结果'
  if (!state) return
  const card = usageCard(state.usage)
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
  state = next
  if (!previous || !previous.packOptions.length && next.packOptions.length) {
    renderPackOptions(next.packOptions)
    load(next.selected)
  } else if (!setup && !wizard.hidden) load(next.selected)
  if (current && !next.instances.some(row => row.id === current)) load(null)
  const nav = el('instances')
  const items = next.instances.map(({ id }) => {
    const item = document.createElement('button')
    item.setAttribute('aria-current', String(id === current))
    item.append(part('span', id))
    if (next.running.includes(id)) item.append(part('small', '运行中', 'ok'))
    if (next.cleanupFailed.includes(id)) item.append(part('small', '清理失败', 'warn'))
    item.onclick = () => run('切换实例', async () => {
      await send({ action: 'select', id })
      load(id)
      await diagnose()
    })
    return item
  })
  if (!items.length) nav.replaceChildren(part('p', '暂无实例'))
  else if (nav.children.length !== items.length || items.some((item, i) => !item.isEqualNode(nav.children[i]))) {
    nav.replaceChildren(...items)
  }
  cards()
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

const releaseSources: Record<ReleaseCandidate['source'], string> = {
  directory: '指定目录', environment: '环境配置', resources: '应用资源', sibling: '应用同级目录', systemData: '系统数据目录',
}

function setupRelease(fields: HTMLElement, submit: HTMLButtonElement) {
  const label = part('label', '已验签的发行版')
  const select = document.createElement('select')
  const empty = part('p', '请先安装签名发行版。若安装在自定义目录，请设置 GIS_LAUNCHER_RELEASE_DIR 后重启启动器', 'warn')
  label.style.gridColumn = '1 / -1'
  label.style.flexWrap = 'wrap'
  empty.style.gridColumn = '1 / -1'
  select.style.width = '100%'
  select.required = true
  label.append(select)
  fields.append(label, empty)
  let lastOptions = ''
  updateReleaseOptions = () => {
    const candidates = state?.releaseCandidates ?? []
    const nextOptions = JSON.stringify(candidates)
    if (lastOptions === nextOptions) return
    lastOptions = nextOptions
    const selected = select.value || (select.options.length === 0 && policyDraft ? releaseValue(policyDraft.fields) : '')
    const options = candidates.map(candidate => new Option(
      (candidate.version ?? '版本未标注') + ' · ' + releaseSources[candidate.source] + ' · ' + candidate.directory,
      releaseValue(candidate),
    ))
    select.replaceChildren(new Option(candidates.length ? '请选择发行版' : '未找到已验签的发行版', ''), ...options)
    select.value = options.some(option => option.value === selected) ? selected : ''
    empty.hidden = candidates.length > 0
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
  for (const element of [document.querySelector('main > header'), settings, editor.parentElement]) {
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
      const form = setupForm('首次设置 · 策略与预算', '继续到模型凭据', () => {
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
          report('核对策略', error)
        }
      })
      const release = setupRelease(form.fields, form.next)
      const table = state.usage.offlinePricing
      const model = setupInput(form.fields, 'DeepSeek 模型 ID', policyDraft?.model ?? 'deepseek-flash')
      model.pattern = '[a-z0-9.\\-]{1,80}'
      const rateHint = part('p', '', 'hint')
      form.fields.append(rateHint)
      const rate = policyDraft?.fields.rates[policyDraft.model] ?? rateDefaults(table, model.value)
      const context = setupInput(form.fields, '上下文上限（Token）', String(rate?.context ?? ''), 'number')
      const rateIn = setupInput(form.fields, '输入费率（十亿分之一货币单位 / Token）', String(rate?.input ?? ''), 'number')
      const rateOut = setupInput(form.fields, '输出费率（十亿分之一货币单位 / Token）', String(rate?.output ?? ''), 'number')
      const budget = setupInput(form.fields, '共享预算上限（留空表示不限额）', String(policyDraft?.fields.budgetCap ?? ''), 'number')
      for (const field of [context, rateIn, rateOut, budget]) {
        field.min = field === budget ? '0' : '1'
        field.max = String(Number.MAX_SAFE_INTEGER)
      }
      budget.required = false
      const confirmation = part('label', '我已核对并确认此模型的上下文上限和费率')
      confirmation.style.gridColumn = '1 / -1'
      const confirm = document.createElement('input')
      confirm.type = 'checkbox'
      confirmation.prepend(confirm)
      form.fields.append(confirmation)
      function showRateHint(known: boolean) {
        rateHint.textContent = known ? '离线费率表 v' + String(table?.version) + ' · USD，可按实际费率修改'
          : '离线表没有此模型的费率，请填写并确认上下文上限和费率'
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
      const form = setupForm('首次设置 · 模型凭据', progress.probe ? '继续到工作区' : '保存策略并离线检查', () => {
        if (progress.probe) {
          setup = { ...progress, modelComplete: true }
          controls()
          return
        }
        void run('核对模型', async () => {
          if (!progress.configured) {
            await send({ action: 'configure', policy })
            setup = { ...progress, configured: true }
          }
          const probe = await send({ action: 'probe', model, live: false })
          setup = { ...progress, configured: true, probe }
        })
      })
      const provision = /Win/.test(navigator.platform) ? '打开 Windows 凭据管理器。'
        : /Mac/.test(navigator.platform) ? '打开 macOS 钥匙串访问。' : '打开系统密钥环管理器（libsecret）。'
      const target = /Win/.test(navigator.platform) ? '添加名为 gis-launcher-core/deepseek 的通用凭据。'
        : '保存服务 gis-launcher-core、账户 deepseek 的凭据。'
      const keyring = part('p', provision + target + ' 启动器从系统密钥库读取凭据，离线检查同时核对模型费率。')
      if (/Linux/.test(navigator.platform)) {
        keyring.append(document.createElement('br'), part('code',
          "secret-tool store --label='DeepSeek for GIS Launcher' service gis-launcher-core account deepseek"))
      }
      form.fields.append(keyring)
      if (progress.probe) {
        form.fields.append(part('p', progress.probe.connected ? '模型连通检查通过，费用已计入代理用量。'
          : '凭据和费率已通过离线检查。可选的连通探测会发出一笔计费请求，并占用预算。', 'ok'))
        if (!progress.probe.connected) setupButton(form.actions, '探测连接（计费）', () => void run('探测连接', async () => {
          setup = { ...progress, probe: await send({ action: 'probe', model, live: true }) }
        }))
      } else if (!progress.configured) setupButton(form.actions, '返回策略', () => { setup = {}; controls() })
      return form
    }
    if (step === 'workspace') {
      const form = setupForm('首次设置 · 工作区', '继续到场景预设', () => {
        if (state?.instances.some(row => row.id === id.value)) {
          report('选择工作区', 'DUPLICATE_ID')
          return
        }
        setup = { ...setup, workspace: { id: id.value, mode: platform.value as Mode,
          engine: runtime.value as Instance['engine'] } }
        controls()
      })
      form.fields.append(part('p', '输入实例 ID 来选择新工作区。启动器会使用 instances/<ID>/workspace 作为此实例的隔离数据目录。'))
      const id = setupInput(form.fields, '实例 ID', 'first-map')
      id.pattern = '(?!(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$)[a-z0-9][a-z0-9_\\-]{0,62}'
      const platform = mode.cloneNode(true) as HTMLSelectElement
      platform.removeAttribute('id')
      platform.value = defaultMode()
      const runtime = engine.cloneNode(true) as HTMLSelectElement
      runtime.removeAttribute('id')
      const platformLabel = part('label', '运行模式')
      const runtimeLabel = part('label', '容器引擎')
      platformLabel.append(platform)
      runtimeLabel.append(runtime)
      runtimeLabel.hidden = platform.value !== 'oci'
      platform.onchange = () => { runtimeLabel.hidden = platform.value !== 'oci' }
      form.fields.append(platformLabel, runtimeLabel)
      return form
    }
    const workspace = setup?.workspace
    const choices = state.packOptions.filter(pack => pack.kind === 'scenario')
    const form = setupForm('首次设置 · 场景预设', choices.length ? '创建工作区' : '打开实例编辑器', () => {
      if (!choices.length) { setup = undefined; controls(); return }
      const selected = form.fields.querySelector<HTMLInputElement>('input:checked')
      if (!workspace || !selected) return
      void run('创建工作区', async () => {
        await send({ action: 'create', ...workspace, packs: [selected.value] })
        setup = undefined
        await send({ action: 'select', id: workspace.id })
      }).then(() => { if (current === workspace.id) void run('体检', diagnose) })
    })
    form.fields.append(part('p', developerNotice, 'warn'))
    if (!choices.length) form.fields.append(part('p', '此发行版没有可用的场景预设。可在实例编辑器中选择已安装的整合包。'))
    for (const [index, option] of choices.entries()) {
      const choice = document.createElement('input')
      choice.type = 'radio'
      choice.name = 'scenario'
      choice.value = option.id
      choice.checked = index === 0
      const label = document.createElement('label')
      const display = groups([option])[0].packs[0]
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

async function diagnose() {
  diagnosis = undefined
  cards()
  const selection = draft()
  diagnosis = await send({ action: 'gis-doctor', mode: selection.mode, engine: selection.engine, packs: selection.packs })
  cards()
}

function report(action: string, error: unknown) {
  el('error').textContent = action + '失败 · ' + launcherMessage(error)
}

function refreshFailed(error: unknown) {
  stale = true
  report('刷新状态', error)
  controls()
}

async function run(action: string, task: () => Promise<void>) {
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
    try { render(await send({ action: 'list' })) }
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
    await send({ action: 'select', id: row.id })
    current = row.id
  }
}

function packLabel(option: PackOption & { label: string }) {
  const details = packDetails(option)
  const description = document.createElement('span')
  description.append(part('span', option.label))
  for (const detail of [details.task, details.library, details.authorization]) {
    if (detail) description.append(document.createElement('br'), part('small', detail, detail === details.authorization ? 'warn' : ''))
  }
  return description
}

function renderPackOptions(options: readonly PackOption[]) {
  boxes.clear()
  editor.replaceChildren()
  for (const { title, packs } of groups(options)) {
    const group = part('div', '', 'group')
    group.append(part('h3', title))
    for (const option of packs) {
      const { id, label, requiresSeparateAuthorization } = option
      const choice = document.createElement('label')
      const box = document.createElement('input')
      box.type = 'checkbox'
      box.value = id
      boxes.set(id, box)
      box.onchange = async () => {
        if (requiresSeparateAuthorization && box.checked) {
          box.checked = await confirmOnce('选择 ' + label + '？', '此包允许开发功能。验签和启动时需分别确认，勾选不会授予执行权。')
        }
        verified = ''
        controls()
      }
      choice.append(box, packLabel(option))
      group.append(choice)
    }
    editor.append(group)
  }
}

button('new').onclick = () => run('新建实例', async () => { load(null); await diagnose() })
button('save').onclick = () => run('保存实例', () => save(draft()))
button('delete').onclick = () => run('删除实例', async () => {
  if (current && await confirmOnce('删除 ' + current + '？', '将永久删除此实例的工作区、主目录和日志。此操作无法撤销。')) {
    await send({ action: 'delete', id: current })
    load(null)
    await diagnose()
  }
})
for (const action of ['verify', 'start'] as const) {
  const verb = action === 'verify' ? '验签' : '启动'
  button(action).onclick = () => run(verb, async () => {
    const row = draft()
    const request = await authorize(action, row, state?.packOptions ?? [], () => confirmOnce('授权本次' + verb + '？',
      row.id + ' 将使用 GeoAI 开发包。授权只对本次操作有效，不随实例保存。'))
    if (!request) return
    verified = ''
    await save(row)
    const result = await send(request)
    verified = result.digest ? '已验签 · SHA-256 ' + result.digest : '本次启动已通过验签'
  })
}
button('stop').onclick = () => run('停止', async () => {
  if (current) await send({ action: 'stop', id: current })
})
mode.onchange = () => { verified = ''; void run('体检', diagnose) }
engine.onchange = () => { verified = ''; cards(); controls() }
button('doctor').onclick = () => run('体检', diagnose)

void run('初始化', async () => {
  render(await send({ action: 'list' }))
  if (wizard.hidden) await diagnose()
})

async function poll() {
  const epoch = generation
  try {
    if (!busy) {
      const next = await send({ action: 'list' })
      if (epoch === generation) render(next)
    }
  } catch (error) {
    if (epoch === generation) refreshFailed(error)
  } finally {
    setTimeout(poll, pollMs)
  }
}

function pollPreference() {
  try { return window.localStorage.getItem('gis-launcher.poll-ms') }
  catch (_error) { return null /* The WebView may disable local preferences. */ }
}

const pollMs = pollDelay(pollPreference())
setTimeout(poll, pollMs)
